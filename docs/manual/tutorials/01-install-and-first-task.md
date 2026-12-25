# 教程 01：安装、配置 API Key 与第一个任务

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

本教程带你从零完成：构建与安装 Lite → 理解并配置模型 API Key（OpenAI、Gemini、Anthropic 的真实支持情况）→ 跑通第一个任务（包含一条不依赖任何外部 Key 的离线任务）→ 查看目标列表与诊断包 → 可选的 tarball 安装方式。

所有练习文件都写在 Lite 仓库的 `.tmp/`（已加入 `.gitignore`）下，练习完不会污染仓库的未跟踪文件列表。

## 0. 前置条件

- Node.js `>= 20`（本手册在 `v26.13.1` 上验证）和 npm。检查命令：

  ```powershell
  node -v
  npm -v
  ```

- 已获取 `Astarray-Lite` 源码仓库。下文假设你当前的 shell 位于 **Lite 仓库根目录**（能看到 `package.json`、`src/`、`tsconfig.json`）。
- 终端示例以 Windows PowerShell 为主；bash 命令在给出差异处会同时列出。

## 1. 安装依赖并构建

在 Lite 仓库根目录执行：

```powershell
npm install
npm run build
```

- `npm install` 安装 devDependencies（`typescript`、`vitest`、`@types/node`）；运行时依赖为 0。
- `npm run build` 执行 `tsc -p tsconfig.build.json`，把 `src/` 编译到 `dist/`（含 `.js`、`.d.ts` 和 sourcemap）。构建成功的标志是命令无报错返回，且 `dist/cli/main.js`、`dist/index.js`、`dist/index.d.ts` 存在。

想一次跑完项目的标准检查（类型检查 → 测试 → 构建 → 打包面校验）：

```powershell
npm run check
```

在本核实环境中 `npm run check` 的实测结果：typecheck 通过；vitest **80 个测试文件通过、1 个跳过**（跳过的是需要真实 API Key 的 `tests/live/openai-live.test.ts`），**383 个测试通过、1 个跳过**；`tsc -p tsconfig.build.json` 成功；`verify:pack` 输出 `verified package surface: 400 dist files, no source or local docs`。整条链路不发外部模型请求。

也可以只跑本地 soak 短测验证内核循环（假 provider、不需要 API Key）：

```powershell
npm run soak -- --seconds 1
```

实测输出类似：`{"seconds":1,"turns":32,"failures":0,"status":"idle","counters":{"turns":32,"turns.completed":32}}`（轮次数随时长与机器速度变化）。

## 2. 理解 `--kernel lite` 开关与缺 Key 行为

先跑两条不会消耗 API 配额的命令，确认 CLI 路由和错误格式：

```powershell
node dist/cli/main.js run "你好"
```

实测输出（退出码 `0`）：

```text
core kernel is not provided by the astarray-lite package
```

**原因**：Lite 包的 CLI 默认 `--kernel` 是 `"core"`，它刻意不内置 Core 内核。如果省略 `--kernel` 或传成其他值，它会当作占位路由直接退出 `0`。执行 Lite 任务必须显式写 `--kernel lite`（参数放子命令前后都可以，如 `--kernel lite run ...` 或 `run --kernel lite ...`）。

再验证没有 Key 时的报错（临时把当前窗口的 Key 清空，避免误触发真实扣费请求）：

```powershell
$env:ASTRARRAY_LITE_API_KEY = ""
node dist/cli/main.js --kernel lite run "你好"
echo "exitCode=$LASTEXITCODE"
```

实测输出与退出码：

```text
error: LITE_PROVIDER_AUTH_FAILED: set ASTRARRAY_LITE_API_KEY (and optionally ASTRARRAY_LITE_BASE_URL/ASTRARRAY_LITE_MODEL)
exitCode=4
```

（bash 对应：`ASTRARRAY_LITE_API_KEY="" node dist/cli/main.js --kernel lite run "你好"` 后 `echo "exitCode=$?"`。）

加 `--json` 时错误也是一行 JSON，且写在 **stdout**：

```powershell
node dist/cli/main.js --kernel lite run --json "你好"
# {"ok":false,"kernel":"lite","error":{"code":"LITE_PROVIDER_AUTH_FAILED","message":"set ASTRARRAY_LITE_API_KEY (and optionally ASTRARRAY_LITE_BASE_URL/ASTRARRAY_LITE_MODEL)"}}
```

## 3. 配置 API Key：OpenAI、Gemini、Anthropic 的实际支持情况

Lite 只有一种内置对话 HTTP 协议：**OpenAI 兼容的 `/chat/completions`**（`OpenAiCompatibleProvider`），请求头带 `Authorization: Bearer <key>`。因此：

| 供应商 / 格式 | 是否直接支持 | 正确配置方式 |
|---|---|---|
| **OpenAI 官方 API** | 支持（默认） | 默认 `baseUrl` 就是 `https://api.openai.com/v1`，默认 `model` 是 `gpt-4.1-mini`；也可换成你的 Key 可用模型 |
| **Google Gemini** | 支持 **OpenAI 兼容模式**，不支持 Gemini 原生 `:generateContent` 格式 | 用 Google 的 OpenAI 兼容入口 `https://generativelanguage.googleapis.com/v1beta/openai`，`model` 填你账号可用的模型（代码预设默认写 `gemini-2.0-flash`，如提示模型不存在请到 AI Studio 查当前可用模型名） |
| **Anthropic Claude** | **不原生支持** Anthropic Messages（`/v1/messages`、`x-api-key`）格式，也没有内置 Claude 预设 | 方案 ①：使用能把 OpenAI `/chat/completions` 翻译为 Anthropic Messages 的兼容网关/代理地址填到 `ASTRARRAY_LITE_BASE_URL`（网关地址和 Key 以你的服务商为准，不是 Anthropic 官方原生地址）。方案 ②：在嵌入宿主代码里实现 `LiteProvider` 接口调 Anthropic 原生接口，然后 `createProductKernel({ provider: myProvider })`（不能用于纯 CLI）。详见 [配置指南](../how-to/configure-provider.md) |

**不要直接用 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` 环境变量名**：Lite 代码只读 `ASTRARRAY_LITE_*` 这几个变量，不会自动继承各厂商的标准变量名。如果你的环境里已经有 `OPENAI_API_KEY`，需要显式映射：

### PowerShell 配置示例（仅当前终端会话有效）

```powershell
# OpenAI（也可填任何 OpenAI 兼容服务商的 Key）
$env:ASTRARRAY_LITE_API_KEY = "sk-替换成你的真实Key"
$env:ASTRARRAY_LITE_BASE_URL = "https://api.openai.com/v1"
$env:ASTRARRAY_LITE_MODEL = "gpt-4.1-mini"

# 若要用 Gemini 官方 OpenAI 兼容端点，改这三行：
# $env:ASTRARRAY_LITE_API_KEY = "你的Gemini Key"
# $env:ASTRARRAY_LITE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
# $env:ASTRARRAY_LITE_MODEL = "gemini-2.0-flash"
```

bash 写法：

```bash
export ASTRARRAY_LITE_API_KEY="sk-替换成你的真实Key"
export ASTRARRAY_LITE_BASE_URL="https://api.openai.com/v1"
export ASTRARRAY_LITE_MODEL="gpt-4.1-mini"
```

> 提示：变量名中的 `ASTRARRAY` 是源码原样拼写（含连续两个 R：`A-S-T-R-R-A-Y`），不要凭记忆写成 `ASTRAY`。如需关掉图像编辑工具或换图片编辑模型，环境变量方式只要 Key 非空就会挂上默认图像 provider（模型由 `ASTRARRAY_LITE_IMAGE_MODEL` 控制，默认 `gpt-image-1`）；想精细控制请用 `--config` JSON 配置文件（见 [配置模型与供应商](../how-to/configure-provider.md) 第 3 节）。

### 本机 Ollama（没有 API Key 的情况）

Ollama 本地默认不需要真 Key，但 Lite CLI 强制要求环境变量非空。填一个占位字符串即可：

```powershell
$env:ASTRARRAY_LITE_API_KEY = "ollama"
$env:ASTRARRAY_LITE_BASE_URL = "http://127.0.0.1:11434/v1"
$env:ASTRARRAY_LITE_MODEL = "qwen2.5:7b"
```

（需本机已启动 Ollama 且拉取了对应模型。）

## 4. 跑第一个任务

### 4.1 真实模型 CLI 任务（需要 Key）

建议先切到一个测试工作区目录（不要把 `.astarray-lite` 状态目录建在 Lite 源码根目录里——它不在 Lite 的 `.gitignore` 中）。下面把练习目录建在 Lite 已忽略的 `.tmp/lite-practice` 下：

```powershell
# 在 Lite 仓库根目录记录 CLI 绝对路径，再切到练习工作区
$repoRoot = (Get-Location).Path
$cli = Join-Path $repoRoot "dist\cli\main.js"
$work = Join-Path $repoRoot ".tmp\lite-practice"
New-Item -ItemType Directory -Force -Path $work | Out-Null
Set-Location $work

# 先不配 Key 或配好 Key 后执行：
node $cli --kernel lite run "只回答两个字：你好"
```

- 如果已配好 `ASTRARRAY_LITE_API_KEY`：模型返回的最终文本会直接打印到终端，退出码 `0`。
- 加 `--json` 看结构化结果与工具调用计数：

  ```powershell
  node $cli --kernel lite run --json --profile balanced "列出当前目录文件，并告诉我看到了什么"
  ```

  输出形如（文本随模型回复变化）：

  ```json
  {"ok":true,"kernel":"lite","command":"run","mode":"execute","outcome":"completed","text":"...模型的回答...","toolCallCount":1}
  ```

- **审批提醒**：默认 `--profile balanced` 下 `read_file`/`list_directory` 等只读工具自动放行，但 `write_file`、`shell` 等写/执行工具属于 `ask` 且 CLI 审批回调是“不传 `--yes` 就自动拒绝”。想让模型确实完成写文件或 shell 命令而不被自动拒绝，加上 `--yes`（同时确认 `profile` 不是 `safe`，`safe` 的 `write`/`shell` 是 `deny`，加 `--yes` 也没用）：

  ```powershell
  node $cli --kernel lite run --yes --profile balanced --json "新建 note.txt，内容写 hello lite"
  ```

  成功后练习目录会出现 `note.txt`，并且 `.astarray-lite/` 里保存了 inbox、任务序列、权限配置和回复记录。用完后可切回原目录：`Set-Location $repoRoot`。

### 4.2 无 API Key 也能完整跑通的第一个内核任务（离线确定性演示）

如果你暂时没有 API Key（或网络受限），可以用包根导出的 `FakeProvider`（脚本化响应的假模型）驱动**真实的** `ProductKernel` 工具、审批与持久化链路。它会真实调用模型循环、真实调用 `write_file` 工具并写入文件、真实写 inbox journal 和回复转录。

先在 Lite 仓库根目录执行：

```powershell
New-Item -ItemType Directory -Force -Path .tmp\manual-tutorial | Out-Null
```

用文本编辑器新建文件 `.tmp/manual-tutorial/offline-first-task.mjs`，内容如下（与仓库源码核对过，随后我们也会实际运行它）：

```js
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd(); // 从 Lite 仓库根目录运行 node
await mkdir(path.join(root, ".tmp"), { recursive: true });
const { createProductKernel, FakeProvider } = await import(
  pathToFileURL(path.join(root, "dist", "index.js")).href
);

const workspace = await mkdtemp(path.join(root, ".tmp", "lite-first-task-"));

// 预设两轮模型响应：第一轮让模型“调用 write_file 工具”，第二轮给出最终文字回复
const provider = new FakeProvider([
  {
    kind: "tool-calls",
    calls: [
      {
        callId: "call-1",
        toolName: "write_file",
        argumentsJson: JSON.stringify({
          path: "hello-lite.txt",
          content: "我的第一个 Lite 任务已完成。\n",
        }),
      },
    ],
  },
  { kind: "text", text: "已为你写好 hello-lite.txt。" },
]);

const kernel = await createProductKernel({
  workspaceRootPath: workspace,
  sessionId: "tutorial-session",
  projectIdentifier: "tutorial-project",
  provider,
  profile: "balanced",
  approvalHandler: async (request) => {
    console.log("收到审批请求：", request.toolName, request.safePreview);
    return "allow-once";
  },
});

await kernel.start();
try {
  const receipt = await kernel.submitUserMessage({ text: "请写入 hello-lite.txt" });
  const turn = await kernel.runOnce();
  const fileText = await readFile(path.join(workspace, "hello-lite.txt"), "utf8");
  console.log(JSON.stringify({
    messageId: receipt.messageId,
    outcome: turn.outcome,
    text: turn.text,
    toolCallCount: turn.toolCallCount,
    fileText,
    workspace,
  }, null, 2));
} finally {
  await kernel.stop();
}
```

运行命令（在 Lite 仓库根目录）：

```powershell
node .tmp/manual-tutorial/offline-first-task.mjs
```

你会看到：先打印一条 `收到审批请求： write_file ...`（因为 `balanced` 画像下 `write_file` 需要审批，而脚本里的 `approvalHandler` 返回了 `allow-once`），随后打印 JSON 结果，`outcome` 为 `"completed"`、`toolCallCount` 为 `1`、`fileText` 为 `"我的第一个 Lite 任务已完成。\n"`，并且 `workspace` 指向 `.tmp/lite-first-task-...` 目录。这就是真实内核的运行方式——把 `FakeProvider` 换成 `new OpenAiCompatibleProvider({ baseUrl, apiKey, modelIdentifier })` 就是真实模型嵌入。

## 5. 查看 `goals` 和 `diagnostics`

还在练习目录 `.tmp/lite-practice`（或任意目录）下，可以直接跑两个不需要 API Key 的子命令（在 Lite 仓库根目录跑时为避免生成根目录 `.astarray-lite`，把诊断输出显式放到 `.tmp/` 下）：

```powershell
# 如果之前 Set-Location 切到了 $work，这两句直接在 $work 下运行
node $cli --kernel lite goals
node $cli --kernel lite goals --json

# 显式指定诊断输出到 .tmp 下（或当前目录默认 .astarray-lite/diagnostics.json）
node $cli --kernel lite diagnostics --json --out diag.json
```

预期结果：

- `goals`：练习目录还没有 goal 任务，输出 `(no goals)`；`goals --json` 输出 `{"ok":true,"kernel":"lite","command":"goals","goals":[]}`。
- `diagnostics`：生成 `diag.json`（绝对路径见 stdout），内容 `recentEvents` 为 `[]`、`metrics` 只有 `tasks.pending` 一个 gauge。若跑过真实 `run`，里面的 `kernelStatus` 可能显示 `"booting"`——这不是卡死在启动，而是 `state.json` 初始状态标签不被运行时更新的实现现状（详见 [CLI 用法说明](../how-to/cli-usage.md) 第 5 节）。

## 6. 可选：构建 tarball 并安装 CLI / 库

开发调试直接 `node dist/cli/main.js` 就够了。如果你想在别的目录以正式的包形式使用 `astarray-lite` 命令或 `import "astarray-lite"`：

### 方式 A：用 npm pack 打本地 tarball（跨平台，已实测）

在 Lite 仓库根目录执行：

```powershell
npm run build
npm pack --ignore-scripts --pack-destination .tmp
```

会在 `.tmp/` 生成 `astarray-lite-0.1.0-alpha.1.tgz`（包内包含 `dist/`、`README.md`、`README.en.md` 和 `LICENSE`，不含 `src/` 和 `schemas/`）。

在任意消费方项目目录安装（若目标目录还没有 `package.json`，先放一个含 `{"name":"my-app","version":"1.0.0","type":"module"}` 的 `package.json`，ESM 类型声明对 TypeScript 项目才能正常识别）：

```powershell
npm install --ignore-scripts --no-audit --no-fund C:\path\to\Astarray-Lite\.tmp\astarray-lite-0.1.0-alpha.1.tgz
```

安装后即可使用：

- CLI：`.\node_modules\.bin\astarray-lite --kernel lite goals`（或直接运行已加入 PATH 的 bin 名 `astarray-lite`）。
- 库：`import { createProductKernel, LITE_PACKAGE_VERSION } from "astarray-lite"`（`LITE_PACKAGE_VERSION` 值为 `"0.1.0-alpha.1"`）。

### 方式 B：仓库自带的一键发布与 Windows PowerShell 安装脚本

`package.json` 还提供：

- `npm run release:build`：调用 `scripts/build-release.ps1`（默认 `-OutputDir release`，会写进未忽略目录，不想留在仓库可指定临时输出目录如 `npm run release:build -- -OutputDir .tmp\release`）。脚本会依次跑 `npm run check`、`npm pack`，生成 `release.json`（含 tarball 的 SHA-256）以及 `install.ps1`、`uninstall.ps1`、`README-unsigned.txt`。所有产物都是**未做代码签名的内测版**（脚本输出黄色提示 `UNSIGNED BETA`）。
- 直接手动调用 `packaging/install.ps1`（参数来自脚本源码）：

  | 参数 | 是否必填 | 默认值 / 说明 |
  |---|---|---|
  | `-Tarball <路径>` | 是 | 指向 `.tgz` 文件，不存在则抛错退出 |
  | `-InstallDir <目录>` | 否 | 默认 `$env:LOCALAPPDATA\AstarrayLite`；如果自定义到非 `$LOCALAPPDATA` 下的目录，之后 `uninstall.ps1` 会拒绝删除（脚本有安全前缀检查） |
  | `-Sha256 <哈希>` | 否 | 传入期望的 SHA-256（支持带 `sha256:` 前缀或大写/小写 hex，脚本会去掉 `sha256:` 后做不区分大小写比较）；不传则跳过哈希核对并警告 |

  安装脚本做的事：检查 Node >= 20 → 校验文件存在与可选哈希 → 在 `<InstallDir>` 下用 `npm install --prefix <InstallDir> --cache <InstallDir>\npm-cache --ignore-scripts --no-audit --no-fund <tarball>` 安装 → 在 `<InstallDir>\bin\astarray-lite.cmd` 生成 `@echo off` 加一行 `node "<...>\dist\cli\main.js" %*` 的启动器。脚本**不会**自动修改系统 `PATH`，屏幕上会提示你手动把 `<InstallDir>\bin` 加到 PATH。随后新终端里运行：

  ```powershell
  astarray-lite run --kernel lite "hello"
  ```

  卸载：运行 `packaging/uninstall.ps1`（默认删 `$env:LOCALAPPDATA\AstarrayLite`），它会校验目标路径位于 `$env:LOCALAPPDATA` 内后整个删除目录；如果你把 `<InstallDir>\bin` 加过 PATH，需要手动从 PATH 移除。

## 7. 下一步

- 继续 [教程 02：审批交互与恢复中断任务](02-approval-and-recovery.md)，学弹窗式审批和崩溃恢复。
- 常用命令与参数细节查 [reference/cli.md](../reference/cli.md)；错误码查 [reference/errors-and-exit-codes.md](../reference/errors-and-exit-codes.md)。
