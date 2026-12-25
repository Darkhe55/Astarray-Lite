# Astarray Lite

简体中文 | [English](README.en.md)

单 Agent 任务内核（single-agent task kernel）。面向桌面/CLI 嵌入的 Lite 版本：一个内核、一个活动任务、一个活动用户消息，内置工具、审批、持久化与恢复。

- 版本：`0.1.0-alpha.1`（未签名内测）
- Node.js：>= 20
- 运行时依赖：0（仅 devDependencies）
- 使用手册：[docs/manual/README.md](docs/manual/README.md)（中文，按 Diátaxis 四象限组织）。

## 快速开始

```powershell
npm ci
npm run build
node dist/cli/main.js --kernel lite run "你好"
```

没有 API Key 时，CLI 会以 `LITE_PROVIDER_AUTH_FAILED` 退出（退出码 4）。真实调用需要：

```powershell
$env:ASTRARRAY_LITE_API_KEY = "sk-..."
$env:ASTRARRAY_LITE_BASE_URL = "https://api.openai.com/v1"   # 可选
$env:ASTRARRAY_LITE_MODEL = "gpt-4.1-mini"                   # 可选
node dist/cli/main.js --kernel lite run "列出当前目录"
```

## CLI

```text
astarray-lite run  [--json] [--yes] [--enqueue] [--profile safe|balanced|trusted]
                   [--idempotency KEY] [--task-id ID] [--config FILE] <prompt>
astarray-lite goals [--json]
astarray-lite diagnostics [--json] [--out FILE]
```

| 命令 | 说明 |
|---|---|
| `run` | 执行一轮任务；`--enqueue` 只入队不执行 |
| `goals` | 读取项目状态并列出目标（goal）任务投影 |
| `diagnostics` | 生成脱敏诊断包（事件、指标、状态） |

`--kernel lite` 必须显式传入；缺省（未传或传其他值）会提示本包不提供 core 内核并以退出码 `0` 结束，不会执行任务。

退出码：`0` 成功、`2` 参数错误、`3` 任务不存在、`4` 权限/凭据失败、`1` 其他错误。

## 作为库使用

```ts
import {
  createLiteApplication,
  createProductKernel,
  OpenAiCompatibleProvider,
} from "astarray-lite";

const app = await createLiteApplication({
  kernel: "lite",
  stateDirectory: ".astarray-lite",
  workspaceRootPath: process.cwd(),
});
await app.submitTask({
  sessionId: "s1",
  taskIdentifier: "t1",
  prompt: "hello",
});
```

`createProductKernel` 提供工具注册、权限、审批、任务持久化、历史与目标投影；`ProductGuiAdapter` 是 GUI 端口适配层。

## 数据与状态

- 默认状态目录：工作区下的 `.astarray-lite/`（任务序列、记录、回复、事件、锁）。
- 通过 `createProductKernel`（或底层 `resolveLitePaths`）传入 `allowExternalStateDirectory: true`，可把状态放在工作区之外（`LiteApplicationOptions` 不提供该字段）。
- 写文件前会保存 pre-image 备份；状态文件采用原子写 + `.bak` 备份。
- 同一工作区只允许一个内核持有锁；进程异常退出后旧的锁可按陈旧策略接管。
- 启动时执行崩溃恢复：未完成轮次、未知工具结果、破损状态都有对应处理。

## 权限与审批

三档权限画像：

| profile | 行为 |
|---|---|
| `safe` | 只读工具默认放行，写入/执行需审批 |
| `balanced`（默认） | 常见读写放行，危险操作需审批 |
| `trusted` | 会话内自动放行，仍受能力表约束 |

审批通过 `approvalHandler` 回调（桌面/CLI 各自实现），支持 `allow-once` / `allow-session` / `deny`。工具执行前会做路径安全、敏感文件与 prompt 注入扫描。

## 模型供应商

- 任意 OpenAI 兼容接口（`/chat/completions`）。
- 内置 22 个预设（`LITE_PROVIDER_PRESETS`）：讯飞星辰、OpenAI、DeepSeek、Moonshot、智谱、百炼/Qwen、硅基流动、OpenRouter、Groq、Mistral、xAI、Together、Gemini、火山方舟、千帆、MiniMax、混元、StepFun、百川、Ollama、LM Studio、自定义。
- 凭据可来自环境变量或 `CredentialStore`；Windows 下提供 DPAPI 实现（按供应商隔离）。
- 图片能力需注入 `imageProvider`；文档读取内置文本与 `.docx` 解析，其他格式需 `DocumentAdapter`。

## 工具

文件读写、备份与还原、shell（含策略与内核状态目录保护）、图片、文档（docx/text）、任务工具、回复工具、工具包生命周期、MCP 客户端、监视器（monitors）。

## 限制（v1）

- 单 Agent：无跨 Agent 委派、无 DAG 调度、无任务包。
- 单活动任务 + 单活动用户消息；用户消息优先于后台任务。
- 无显式 Goal Mode 控制面（`explicitGoalMode: false`）；Goal 以任务目标字段及投影/排程/复盘辅助模块（`goal-task`、`goal-projection`、`goal-scheduler`、`goal-review`）提供。
- 无跨项目借调。

## 测试与校验

```powershell
npm run typecheck
npm test
npm run build
npm run verify:pack
npm run check          # 以上四步串联
```

测试覆盖内核循环、抢占、恢复、故障注入、权限、工具、MCP、观测、CLI、GUI 契约与 21 场景矩阵。`tests/live/openai-live.test.ts` 仅在设置真实 `ASTRARRAY_LITE_API_KEY` 时运行，默认跳过。

## 桌面版与 GUI

GUI 接线与桌面打包在私有 UI 仓库的 `lite-wiring/` 中：浏览器接线页、Electron 壳、打包与安装脚本均复用本包的 `dist`。桌面版把服务、UI 与内核一起打包，不依赖仓库目录。

## 目录结构

```text
src/
  application/    应用门面
  cli/            CLI 入口
  contracts/      对外契约（端口、事件、错误、能力）
  context/        上下文组装与预算
  facade/         投影（目标、历史、GUI、任务）
  inbox/          用户消息收件箱
  kernel/         内核循环、状态机、抢占、仲裁
  mcp/            MCP 客户端
  messages/       消息槽、回复存储、用户轮次
  monitors/       监视器注册与执行
  observability/  指标、事件日志、脱敏、诊断包
  permissions/    权限与审批存储
  persistence/    路径、锁、状态、恢复
  product/        产品层（内核、配置、凭据、GUI 适配、预设、更新检查）
  runtime/        provider、重试、用量预算
  security/       prompt 注入扫描
  tasks/          任务记录、序列、目标、完成校验
  testing/        故障注入等测试辅助
  tools/          工具注册/执行、内置工具、工具包
tests/            vitest 测试
packaging/        tarball 安装脚本
scripts/          构建/校验/soak 脚本
```
