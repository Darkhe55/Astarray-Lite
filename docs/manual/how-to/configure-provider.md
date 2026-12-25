# 操作指南：配置模型与供应商

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

核实来源：`src/runtime/openai-provider.ts`、`src/runtime/image-provider.ts`、`src/product/credential-store.ts`、`src/product/config.ts`、`src/product/provider-presets.ts`、`src/cli/lite-command.ts`。

## 1. 先弄清：Lite 实际支持哪些 API 格式

| 模型接口格式 | Lite 内置支持情况 | 代码依据与接法 |
|---|---|---|
| **OpenAI Chat Completions 兼容格式**（`POST <baseUrl>/chat/completions`） | **完整内置支持**（唯一内置的文本对话 HTTP 协议） | `OpenAiCompatibleProvider` 固定请求 `${baseUrl}/chat/completions`，Header 为 `content-type: application/json` 和 `authorization: Bearer <apiKey>`（apiKey 非 undefined 时），JSON body 含 `model`、`messages`、`max_tokens`（字段名是 `max_tokens`）以及非空时的 `tools`（OpenAI function calling 格式 `{ type: "function", function: { name, description, parameters } }`） |
| **Google Gemini 原生格式**（`:generateContent`，`contents`/`parts` 结构） | **不原生支持**；但支持 **Gemini 官方 OpenAI 兼容端点** | 预设 `gemini` 明确命名为 `Google Gemini (OpenAI 兼容)`，`baseUrl` 是 `https://generativelanguage.googleapis.com/v1beta/openai`，最终请求 `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`。不要把 `baseUrl` 写成 Gemini 原生 `:generateContent` 地址 |
| **Anthropic Messages 原生格式**（`POST /v1/messages`，`x-api-key`、`anthropic-version` header） | **不原生支持** | 代码全文没有 `anthropic` 字符串、没有 `/messages` 端点、不会发送 `x-api-key` 或 `anthropic-version`；`LITE_PROVIDER_PRESETS`（22 项）里也**没有 Anthropic 预设**。接入方式二选一：① 用一个能把 OpenAI `/chat/completions` 请求翻译成 Anthropic Messages 的兼容网关/代理作为 `baseUrl`；② 嵌入宿主自行实现 `LiteProvider` 接口（见第 5 节）并在代码中 `new` 出来后传给 `createProductKernel({ provider })`（CLI 不支持注入自定义 JS 类） |

**OpenAI 兼容能力的必要条件与已知边界**：

- 网关/服务商必须支持 **非流式** `chat/completions`（请求体不带 `stream`），返回 `choices[0].message` JSON（含 `content` 和/或 `tool_calls`）。
- **工具调用依赖 function calling（`tools` + `tool_calls`）**：如果供应商/模型不支持 OpenAI `tools` 参数，模型只能返回纯文本，内置的文件/shell/任务工具不会被调用。
- 消息字段转换已适配常见变体：读 `reasoning_content` 或 `reasoning` 字段作为 reasoning 摘要；图片输入转 `image_url` data URI（`data:image/png;base64,...`）；工具结果用 `role: "tool"` + `tool_call_id`。
- HTTP 状态码映射：401/403 → `LITE_PROVIDER_AUTH_FAILED`（CLI 退出码 4）；429 → `LITE_PROVIDER_RATE_LIMITED`（`isRetryable: true`）；>=500 → `LITE_PROVIDER_REQUEST_FAILED`（`isRetryable: true`）；其他非 2xx → `LITE_PROVIDER_REQUEST_FAILED`（不可重试标记）。**默认运行链路和单次 CLI `run` 都不会自动重试**，`ProviderRetryPolicy` 是需宿主自行调用的独立工具类。
- 默认单次 HTTP 超时 `120_000` ms（120 秒），`OpenAiCompatibleProvider` 内部不跟随外部 `request.signal` 取消，只受自己的超时控制器管理。

## 2. 方式一：用 `ASTRARRAY_LITE_*` 环境变量直连（最简单，适合 CLI）

不设置 `--config` 时，CLI 按下列规则构造两个 provider：

- 文本模型：`ASTRARRAY_LITE_API_KEY` 非空（`trim()` 后非空）才创建 `OpenAiCompatibleProvider`，`baseUrl` 取 `ASTRARRAY_LITE_BASE_URL`（默认 `https://api.openai.com/v1`），模型取 `ASTRARRAY_LITE_MODEL`（默认 `gpt-4.1-mini`）。
- 图像编辑模型：**只要 `ASTRARRAY_LITE_API_KEY` 非空就会自动创建** `OpenAiImageProvider`（共享同一个 baseUrl，模型取 `ASTRARRAY_LITE_IMAGE_MODEL` 默认 `gpt-image-1`），因此 `ProductKernel` 会注册 `image_edit` 工具。即使你的文本服务商不支持 `/images/edits`，`image_edit` 工具也会出现在模型工具列表里——模型只有主动调用它时才会因接口不支持报错（`LITE_IMAGE_PROVIDER_FAILED`，作为工具结果反馈给模型，不会让文本对话崩溃）。嵌入宿主可通过不传 `imageProvider` 精确控制是否提供图片编辑。

### 常见配置片段（PowerShell 与 bash）

**OpenAI（官方默认）**：

```powershell
# Windows PowerShell（只对当前终端窗口生效）
$env:ASTRARRAY_LITE_API_KEY = "sk-你的OpenAI密钥"
$env:ASTRARRAY_LITE_BASE_URL = "https://api.openai.com/v1"
$env:ASTRARRAY_LITE_MODEL = "gpt-4.1-mini"
node dist/cli/main.js --kernel lite run "你好，请自我介绍"
```

```bash
# bash / Linux / macOS
export ASTRARRAY_LITE_API_KEY="sk-你的OpenAI密钥"
export ASTRARRAY_LITE_BASE_URL="https://api.openai.com/v1"
export ASTRARRAY_LITE_MODEL="gpt-4.1-mini"
node dist/cli/main.js --kernel lite run "你好，请自我介绍"
```

> 注意变量名拼写是 `ASTRARRAY`（三个 R 前的字母排列为 A-S-T-R-R-A-Y，源码里就是 `ASTRARRAY_LITE_*`，双 R），不是 `ASTRRAY` 或 `OPENAI_API_KEY`。

**Google Gemini（走官方 OpenAI 兼容端点）**：

```powershell
$env:ASTRARRAY_LITE_API_KEY = "你的Gemini API Key"
$env:ASTRARRAY_LITE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
$env:ASTRARRAY_LITE_MODEL = "gemini-2.0-flash"
node dist/cli/main.js --kernel lite run "你好"
```

（`gemini-2.0-flash` 是 `LITE_PROVIDER_PRESETS` 中预设的默认模型字符串；若服务端返回模型不存在/不支持，请改成 Google AI Studio 当前对你的 Key 开放的模型 ID，例如你账户可用的 Gemini 模型标识。）

**DeepSeek 或其他预设厂商**：从 [reference/tools-and-modules.md](../reference/tools-and-modules.md) 第 10 节的 22 个预设表抄 `baseUrl` 与预设 `model`，配上你的 Key 到 `ASTRARRAY_LITE_API_KEY` 即可。CLI 本身**没有** `--preset` 参数，预设列表是给桌面 UI 下拉框使用的数据。

**本机 Ollama / LM Studio（无鉴权，需要占位 Key）**：

预设里 `ollama.requiresKey` 虽是 `false`，但 CLI 的 `providerFromEnvironment` 硬性要求 `ASTRARRAY_LITE_API_KEY` 非空。填一个非空占位值即可（Ollama 本地接口默认忽略 Bearer token）：

```powershell
$env:ASTRARRAY_LITE_API_KEY = "ollama"
$env:ASTRARRAY_LITE_BASE_URL = "http://127.0.0.1:11434/v1"
$env:ASTRARRAY_LITE_MODEL = "qwen2.5:7b"
node dist/cli/main.js --kernel lite run --profile safe "用一句话介绍你自己"
```

（LM Studio 对应 `http://127.0.0.1:1234/v1`，模型 ID 在 LM Studio 本地服务页面确认。建议先用 `--profile safe` 或默认 `balanced` 不带 `--yes` 观察模型是否会乱调工具。）

### 环境变量方式的局限

- 一次 CLI 进程只能用一套 `ASTRARRAY_LITE_API_KEY`/`BASE_URL`/`MODEL`。要给不同任务切不同供应商，可在每条命令前临时改 `$env:`，或用 `--config` 指定不同配置文件。
- `timeoutMilliseconds`、`maxOutputTokens` 在纯环境变量模式下**不可调**（分别固定用 provider 默认 120 秒与内核默认 4096）。需要调这两个参数请用下面的 `--config`。

## 3. 方式二：`ProductConfigV1` 配置文件 + `credentialReference`（推荐用于多配置/桌面产品）

### 为什么不直接把 Key 写进 JSON 配置文件

`parseProductConfig` 明确拒绝顶层或 `provider` 下出现 `apiKey` 字段（抛 `LITE_INVALID_ARGUMENT`）。设计意图是把可入库/可分享的配置与非秘密字段解耦，密钥放进 `CredentialStore`。

CLI `--config` 模式默认实例化的是 `EnvironmentCredentialStore`，所以此时 `credentialReference` 的含义就是**一个环境变量名**（不一定非得叫 `ASTRARRAY_LITE_API_KEY`，任意变量名都行）。

### 创建与运行步骤（PowerShell 实测验证流程）

假设在项目目录创建一个不含密钥的配置文件 `my-provider.json`：

```json
{
  "schemaVersion": 1,
  "provider": {
    "providerId": "openai-compatible",
    "baseUrl": "https://api.deepseek.com/v1",
    "modelIdentifier": "deepseek-chat",
    "timeoutMilliseconds": 60000
  },
  "credentialReference": "MY_LLM_API_KEY",
  "profile": "balanced",
  "maxOutputTokens": 8192,
  "telemetry": "off"
}
```

运行时把密钥放进 `credentialReference` 指定的环境变量 `MY_LLM_API_KEY`：

```powershell
$env:MY_LLM_API_KEY = "sk-你的密钥"
node dist/cli/main.js --kernel lite run --config my-provider.json --json "你好"
```

执行规则与避坑点：

1. **路径解析**：`--config my-provider.json` 由 CLI 通过 `path.resolve(cwd, configPath)` 解析。相对路径相对于**运行命令时的当前目录**，不是相对于 `dist/cli/`。
2. **`--profile` 被配置文件覆盖**：上面配置写了 `"profile": "balanced"`，即使你命令行再加 `--profile safe` 也会被忽略（实测确认，代码 `createProductKernelFromConfig` 直接用 `config.profile`）。要切画像请改 JSON 文件里的 `profile` 字段，或者不用 `--config`。
3. **凭据来源**：`EnvironmentCredentialStore` 只查 `process.env["MY_LLM_API_KEY"]`，值为 `undefined` 或 `""` 时抛 `LITE_PROVIDER_AUTH_FAILED`（message `credential MY_LLM_API_KEY is not configured`，退出码 `4`）。填纯空格 `"   "` 不会报未配置，但会把空格串当 Bearer 发给服务器导致 401/403。
4. **本地无鉴权服务配 `--config`**：同样因为 `EnvironmentCredentialStore` 对空串返回 `undefined`，本地 Ollama 也必须给 `MY_LLM_API_KEY` 填非空占位字符串（如 `"local"`）。
5. **图片编辑配置**：如果配了顶层 `image: { "modelIdentifier": "...", "baseUrl": "可选" }`，`createProductKernelFromConfig` 会用它和 `credentialStore.get(config.credentialReference)` 取到的同一个 Key 创建 `OpenAiImageProvider`。如果文本模型的 baseUrl 不支持图像编辑，请在 `image.baseUrl` 里单独指定支持 `/images/edits` 的服务地址（或干脆不写 `image` 关闭 `image_edit` 工具）。在纯环境变量模式下想关图像工具而不影响文本模型，目前 CLI 做不到（只要 `ASTRARRAY_LITE_API_KEY` 在就会挂上 imageProvider）——需要关闭请用 `--config` 且不写 `image` 字段，或编程式嵌入 `createProductKernel`。
6. **其他字段**：`provider.timeoutMilliseconds`（正整数，默认 120000）与 `maxOutputTokens`（正整数，默认 4096）在这里生效。`telemetry` 字段允许 `"off"`/`"anonymous"` 但代码没有实际遥测逻辑消费它。完整字段校验表见 [reference/config-and-state-schema.md](../reference/config-and-state-schema.md)。
7. **损坏与备份**：`loadProductConfig` 直接读主文件（JSON 语法错抛 `LITE_STATE_CORRUPT`，退出码 1；文件不存在抛 `LITE_INVALID_ARGUMENT`，退出码 2），**不会**自动从 `xxx.bak` 恢复。用 API `saveProductConfig(filePath, config)` 保存会自动做原子写和 `.bak` 备份。

## 4. 在嵌入宿主中管理凭据（`CredentialStore` 实现）

当宿主是桌面应用或后端服务，不想依赖环境变量名作为凭据引用时，可以直接用 `createProviderFromCredential` 或自定义 `CredentialStore`：

### 凭据存储接口

```ts
interface CredentialStore {
  get(reference: string): Promise<string | undefined>;
  set(reference: string, secret: string): Promise<void>;
  delete(reference: string): Promise<void>;
}
```

三种内置实现：

| 实现 | 存储方式与适用场景 | 注意事项 |
|---|---|---|
| `InMemoryCredentialStore` | 内存 Map（测试、或宿主先从钥匙串读出明文再临时注入内存） | `set` 空字符串抛 `LITE_INVALID_ARGUMENT`；进程退出即清空 |
| `WindowsDpapiCredentialStore` | Windows DPAPI（`ProtectedData`，`CurrentUser` 作用域）加密后写文件，密文按 `<sha256Hex(reference)>.dpapi` 命名 | 只有**同一个 Windows 用户账户**在同一台机器上能解密；加密/解密通过 `powershell.exe` 子进程调用 `ProtectedData`，临时目录取自 `TEMP`/`TMP`（跨平台调用默认 protect/unprotect 会抛 `LITE_INVALID_ARGUMENT`）。也可以给构造函数传自定义 `protect`/`unprotect` 函数接入自己的加密逻辑 |
| 自定义（如 Electron `safeStorage` / OS keychain 包装） | 实现 `CredentialStore` 三方法即可 | 把 `reference` 按供应商/账户做唯一命名（如 `"provider:openai:user1"`），Lite 不会自动加供应商前缀，同 reference 会覆盖 |

### 保存配置并创建内核（Node ESM 示例）

下面代码片段使用包根导出的 API（外部项目写 `from "astarray-lite"`；仓库根目录临时脚本写 `from "./dist/index.js"`）：

```js
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  InMemoryCredentialStore,
  createProviderFromCredential,
  createProductKernelFromConfig,
  saveProductConfig,
} from "astarray-lite";

const dir = await mkdtemp(path.join(os.tmpdir(), "lite-cred-demo-"));
const store = new InMemoryCredentialStore();
await store.set("my-deepseek", process.env.MY_LLM_API_KEY);

const configPath = path.join(dir, "product.json");
await saveProductConfig(configPath, {
  schemaVersion: 1,
  provider: {
    baseUrl: "https://api.deepseek.com/v1",
    modelIdentifier: "deepseek-chat",
    timeoutMilliseconds: 60_000,
  },
  credentialReference: "my-deepseek",
  profile: "balanced",
});

// 方式 A：只要 provider 对象，自己组装其他参数
const provider = await createProviderFromCredential(store, {
  reference: "my-deepseek",
  baseUrl: "https://api.deepseek.com/v1",
  modelIdentifier: "deepseek-chat",
});

// 方式 B：从配置文件直接创建完整内核（仍需自行 start / stop）
const kernel = await createProductKernelFromConfig({
  workspaceRootPath: dir,
  configPath,
  credentialStore: store,
  sessionId: "desktop-session-1",
  projectIdentifier: "my-desktop-project",
  approvalHandler: async (req) => {
    console.log("需要审批：", req.toolName, req.safePreview);
    return "deny";
  },
});
console.log(provider.modelIdentifier, kernel.describeFeatures());
await kernel.start();
// ... submitUserMessage / runOnce ...
await kernel.stop();
```

如果凭据存在环境变量里、但希望 `product.json` 能被其他工具共享生成，用 `saveProductConfig` 写配置即可；想实现 Windows 下持久化 DPAPI 存储，把 `store` 换成 `new WindowsDpapiCredentialStore({ directory: path.join(appDataDir, "credentials") })` 即可，之后 `credentialReference` 使用 `"my-deepseek"` 这类逻辑名，`store.get("my-deepseek")` 就能取出解密后的明文。

## 5. 接入非 OpenAI 兼容模型：自定义 `LiteProvider`

因为内核只依赖 `LiteProvider` 接口，接入 Anthropic 原生 Messages API 或任何自研网关时，最干净的做法是在宿主层写一个翻译类传给 `createProductKernel({ provider: myProvider })`：

```ts
import type { LiteProvider, LiteProviderRequest, LiteProviderResponse } from "astarray-lite";

export class MyCustomProvider implements LiteProvider {
  readonly providerId = "my-custom";
  readonly modelIdentifier = "your-model-id";

  async complete(request: LiteProviderRequest): Promise<LiteProviderResponse> {
    // 1. 把 request.messages（system/user/assistant/tool，含 toolCalls 与 contentParts）
    //    翻译成目标 API 的消息格式（注意 Anthropic 要求把 system 放顶层参数、tool 结果放 user 内容块等）。
    // 2. 把 request.tools（name/summary/inputSchema）翻译成目标 API 的工具声明格式。
    // 3. 用 fetch 发起请求，遵守 request.signal 取消（LiteKernelRuntime 默认不传 signal，
    //    但你可在自定义 provider 中自管 AbortController 超时）。
    // 4. 映射响应：
    //    - 纯文本 → { kind: "text", text: "...", reasoning?, usage: { inputTokens, outputTokens, cachedInputTokens } }
    //    - 工具调用 → { kind: "tool-calls", calls: [{ callId, toolName, argumentsJson: JSON.stringify(input) }], text?, usage? }
    //    - 失败 → { kind: "error", code: "LITE_PROVIDER_AUTH_FAILED" | "LITE_PROVIDER_RATE_LIMITED" | "LITE_PROVIDER_REQUEST_FAILED" | "LITE_PROVIDER_CONTEXT_OVERFLOW" 等, message: "人可读错误", isRetryable: boolean }
    throw new Error("replace with real HTTP call");
  }
}
```

自定义 provider 约定：

- `code` 字段若希望 CLI（若你在外面包一层）或上层按语义处理，优先返回 `LITE_ERROR_CODES` 中的标准码；返回未知字符串 `LiteKernelRuntime` 也会原样放进 `errorCode` 返回，CLI 退出码则归为 `1`。
- `isRetryable: true` 只是给调用方看的提示，内核的 `ProviderTurnRunner` **不会**因此自动重试——如果你的自定义 provider 希望重试，请在 `complete` 内部自己实现有限次数重试，或由外层循环处理。
- `usage` 若省略，`ProviderTurnRunner` 累计用量时按 0 处理（内核 `getSnapshot().tokenUsage` 当前硬编码为 0，要获取精确用量请读 `ProviderTurnRunner` 或在你的 provider 中统计后上报宿主）。
