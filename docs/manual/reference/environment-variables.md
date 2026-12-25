# 环境变量参考

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

核实方式：对 `src/`、`scripts/`、`tests/` 中的 `process.env` 读取点逐一检索，并用实测确认 CLI 行为。

**最重要的结论**：Lite 代码中**只**硬编码读取 4 个 `ASTRARRAY_LITE_*` 环境变量（外加 `EnvironmentCredentialStore` 按配置动态读取任意变量名）。它**不会**自动识别 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY` 等厂商标准环境变量，也没有读取任何代理或配置文件路径环境变量的代码。`process.env` 只有在运行 CLI 的当前 Node 进程环境中已设置才会生效（Lite 不解析 `.env` 文件——`dotenv` 类库既不在依赖里，`.env` 本身也被工具层列为敏感文件禁止读取）。

## 1. Lite 配置输入环境变量（直接影响 provider 构造）

| 变量名 | 读取位置 | 默认值 | 非空/缺省规则 | 作用与触发错误（处理建议） |
|---|---|---|---|---|
| `ASTRARRAY_LITE_API_KEY` | CLI `providerFromEnvironment`、`imageProviderFromEnvironment`；`scripts/soak-live.mjs`；`tests/live/openai-live.test.ts` | 无 | CLI 中要求 `value !== undefined && value.trim() !== ""`；`soak-live` 同样 `trim()` 检查 | 作为 OpenAI 兼容请求的 `Authorization: Bearer <值>`（注意传出去的是未 `trim()` 的原始字符串）。未传 `--config` 且未编程注入 `provider` 时若缺失/全空白，CLI 抛 `LITE_PROVIDER_AUTH_FAILED`（退出码 `4`）。`--config` 模式**不读它作为聊天模型 key**（除非配置文件 `credentialReference` 恰好写成 `"ASTRARRAY_LITE_API_KEY"`） |
| `ASTRARRAY_LITE_BASE_URL` | CLI `providerFromEnvironment`、`imageProviderFromEnvironment`；`scripts/soak-live.mjs` | CLI：`https://api.openai.com/v1`；`soak-live.mjs` 非 fake 分支默认 `https://maas-api.cn-huabei-1.xf-yun.com/v2`（讯飞星辰） | 通过 `??` 取默认值（空字符串 `""` 会保留为空字符串，随后 provider 请求地址变成 `/chat/completions`） | OpenAI 兼容接口基础 URL，会自动去掉末尾 `/`，再拼接 `/chat/completions` 或 `/images/edits`。**不要填到 `/chat/completions` 全路径**，否则变成 `/chat/completions/chat/completions`（404 → `LITE_PROVIDER_REQUEST_FAILED`，退出码 `1`） |
| `ASTRARRAY_LITE_MODEL` | CLI `providerFromEnvironment`；`soak-live.mjs`；`openai-live.test.ts` | CLI / 测试：`gpt-4.1-mini`；`soak-live.mjs`：`spark-x2.6` | 空字符串会作为空 model 发送给服务端（可能 400） | 请求 JSON body 中的 `model` 字段。服务端返回的模型名报错或 400 会映射为 `LITE_PROVIDER_REQUEST_FAILED`（退出码 `1`），按服务商文档改成你账号可用的模型 ID |
| `ASTRARRAY_LITE_IMAGE_MODEL` | 仅 CLI `imageProviderFromEnvironment` | `gpt-image-1` | 仅当 `ASTRARRAY_LITE_API_KEY` 非空时才会构造 `imageProvider` | OpenAI 兼容 `/images/edits` 接口的默认图像编辑模型（`image_edit` 工具未在参数中另传 model 时使用——内置工具 spec 本身也没有暴露 model 参数，固定用此默认值） |
| **任意变量名**（由 `credentialReference` 指定） | `EnvironmentCredentialStore.get(reference)`（CLI `--config` 模式默认用它） | 无 | `value === undefined` 或 `value === ""` 视为未配置（**注意 `"   "` 纯空格字符串被视为已配置**） | `--config` 模式下 `credentialReference: "MY_COMPANY_KEY"` 就去读 `process.env.MY_COMPANY_KEY`。缺失或空串时抛 `LITE_PROVIDER_AUTH_FAILED`（message 为 `credential <reference> is not configured`），CLI 退出码 `4`；处理建议：在启动 CLI 前 `$env:MY_COMPANY_KEY = "..."`（PowerShell）或 `export MY_COMPANY_KEY=...`（bash）。`EnvironmentCredentialStore.set/delete` 抛 `LITE_INVALID_ARGUMENT`（只读） |

### 本地无鉴权服务（Ollama / LM Studio）的环境变量坑

预设表 `LITE_PROVIDER_PRESETS` 中 `ollama`（`requiresKey: false`）和 `lmstudio`（`requiresKey: false`）标了无需 Key，但**预设表只是纯数据**，CLI 并不会自动按 `requiresKey` 放行：

- 无 `--config` 模式：`providerFromEnvironment` 在 `ASTRARRAY_LITE_API_KEY` 为空时直接返回 `undefined` → `LITE_PROVIDER_AUTH_FAILED`。
- `--config` 模式：`EnvironmentCredentialStore.get` 对空串也返回 `undefined` → 同样 `LITE_PROVIDER_AUTH_FAILED`。

**解决办法**：给对应环境变量填一个非空占位字符串（如 `"ollama"`、`"local"`）。这会被作为 `Authorization: Bearer ollama` 发送给本地服务——Ollama 和 LM Studio 的本地 OpenAI 兼容接口默认忽略 Bearer 值，可以正常连通（前提是你把 baseUrl 指向本机且服务已启动）。无网络依赖的本地验证可参照 [教程 01](../tutorials/01-install-and-first-task.md) 的本机 mock 服务或编程注入 `FakeProvider`。

## 2. `EnvironmentCredentialStore` 与 `CredentialStore` 的环境关系

| 类 / 函数 | 与环境变量的关系 |
|---|---|
| `new EnvironmentCredentialStore(env = process.env)` | 构造时可传入自定义只读环境映射（`Readonly<Record<string, string \| undefined>>`），默认引用 `process.env`；按 key 精确大小写匹配读取（Windows 系统环境变量不区分大小写是 OS 层特性，`process.env` 对象键查找在 Node 中按平台行为处理） |
| `new InMemoryCredentialStore()` | 完全不读环境变量，内部 `Map` 存取；`set` 拒绝空字符串（抛 `LITE_INVALID_ARGUMENT`）。适合测试或宿主从安全存储读入后手动注入 |
| `new WindowsDpapiCredentialStore({ directory })` | 不把 Key 存环境变量，密文存为 `directory/<sha256Hex(reference)>.dpapi`；`reference` 哈希命名本身按调用方给的字符串隔离（若希望按供应商隔离，调用方需传如 `"openai/default"` 之类的不同 reference，仓库不会自动加供应商前缀） |

## 3. 子进程环境与内部传递变量（不是配置输入，但影响行为）

### Shell 工具与命令监视器的子进程环境

`buildShellEnvironment(requestedNames, source = process.env)`（`src/tools/builtin/shell-policy.ts`）用于 `shell` 工具和 `command` 类型监视器（`executeMonitor`），决定子进程能拿到哪些环境变量：

| 类别 | 变量名 / 规则 | 触发错误与处理建议 |
|---|---|---|
| 基础白名单（11 个） | `PATH`、`HOME`、`USERPROFILE`、`TEMP`、`TMP`、`SystemRoot`、`ComSpec`、`PATHEXT`、`LANG`、`LC_ALL`、`TERM`（仅当 `source` 中存在该值才复制） | 这 11 个默认传给子进程；其余如 `USER`、`SHELL` 不在基础白名单内，需要时通过 `environmentVariableNames` 显式请求 |
| 额外请求变量名格式 | 必须匹配 `^[A-Za-z_][A-Za-z0-9_]{0,127}$`；`shell` 工具 schema 限制 `environmentVariableNames` 最多 50 项 | 格式不符抛 `LITE_INVALID_ARGUMENT`（工具结果 `ok: false`） |
| 敏感名称黑名单正则 | `/(?:KEY\|TOKEN\|SECRET\|PASSWORD\|PASSWD\|CREDENTIAL\|AUTH\|ASTRARRAY\|STATE)/iu`（忽略大小写） | 请求的变量名只要包含上述子串（包括 `ASTRARRAY_LITE_API_KEY`、`OPENAI_API_KEY`、`AUTHOR` 中的 `AUTH` 等）一律抛 `LITE_SENSITIVE_CONTENT_BLOCKED`，防止模型把父进程密钥偷渡到 shell 命令环境 |

因此：在 prompt 里让模型“读一下环境变量 `ASTRARRAY_LITE_API_KEY`”时，shell 工具默认子进程环境根本没有它；而模型**能**读到文件里没加密的内容，所以仍需依靠权限审批控制 `shell` 命令本身。

### Windows DPAPI 内部子进程变量

`WindowsDpapiCredentialStore` 默认 `protect`/`unprotect` 实现（`src/product/windows-credential-store.ts`）通过 `spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { env: { ...process.env, ...内部变量 } })` 调用 `ProtectedData`（CurrentUser 作用域）：

- 子进程环境内部变量：`DPAPI_SECRET`（仅加密阶段，明文密钥经环境变量传给 PowerShell 子进程）、`DPAPI_OUT`（输出临时文件路径）、`DPAPI_FILE`（解密阶段输入密文临时文件路径）。若外部进程已设置同名变量，会被内部值覆盖。
- 临时目录来源：`process.env["TEMP"] ?? process.env["TMP"] ?? "."`，文件名 `astarray-dpapi-<label>-<时间戳>-<随机串>.txt`。处理建议：保证运行账户的 `TEMP` 目录可写且磁盘空间充足；`finally` 会尽力删除临时文件，失败/断电残留时可在临时目录按 `astarray-dpapi-*` 前缀清理（前提是确认没有正在进行的 DPAPI 操作）。

## 4. 与 npm / 测试 / 构建脚本相关的环境

| 环境 / 变量 | 用途 |
|---|---|
| `NODE_ENV` 等通用 Node/npm 变量 | Lite 业务代码没有读取 `NODE_ENV` 的代码；`npm` 自身脚本遵循标准 npm 环境约定 |
| `ASTRARRAY_LITE_API_KEY` 与 live 测试 | `tests/live/openai-live.test.ts` 仅在 `ASTRARRAY_LITE_API_KEY` 设置时启用（否则 vitest 显示 1 个 skipped）；默认 `npm test` 不发外部 API 请求。想强制验证测试行为可查阅该文件 |
| `npm run soak` / `npm run soak:live` 参数 | `soak`（`scripts/soak.mjs`）用固定假 provider，不读 API Key 环境变量，接受 `--seconds <正整数>`（默认 3600）；`soak:live`（`scripts/soak-live.mjs`）除 `ASTRARRAY_LITE_*` 外接受 `--seconds`（默认 28800）、`--interval`（秒，默认 300）、`--workspace <dir>` 与 `--fake`（带 `--fake` 时用假 provider 且不要求 API Key） |
