# 与完整版 Astarray-Core 的关系与边界

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

## 代码层面的硬边界：独立包，不内嵌 Core

Astarray-Lite 是一个独立仓库、独立 npm 包 `astarray-lite`（`package.json` 中 `"name": "astarray-lite"`、`"private": true`、许可证 `LicenseRef-MITNC-1.0`）。它**不包含、也不依赖**完整版 Astarray-Core：

- `package.json` 没有任何运行时 `dependencies`（只有 `@types/node`、`typescript`、`vitest` 三个 devDependencies）。
- `tests/security/source-boundary.test.ts` 在测试中强制扫描 `src/**/*.ts`：禁止任何非 `node:` 的 bare import（第三方包或外部包名），也禁止任何解析后逃出 `src/` 目录的相对 import。因此 Lite 源码在结构上无法引用旁边的 `Astarray-Core/` 或私有 UI 仓库。
- 运行时依赖为 0，所有网络、文件、子进程、加解密能力均通过 Node.js 内置模块（`node:fs`、`node:http`/`fetch`、`node:child_process`、`node:crypto` 等）直接实现。

## 契约层面的兼容：镜像 Core 的门面形状，便于 UI 切换

尽管运行时不依赖 Core，Lite 的对外契约刻意向 Core 靠拢，让已有 GUI 能通过“切换内核”接入，而不重写页面：

1. **Facade 契约镜像**：`src/contracts/facade.ts` 头部注释明确说明 `LiteApplicationFacade` 的 shape 有意镜像 Core Astarray facade 的必需方法（`subscribe`、`submitTask`、`cancelTask`、`queryCapabilities`、`querySnapshot`、`queryGoals`）。`tests/compatibility/gui-port-compat.test.ts` 用结构类型（structural typing）验证 `LiteApplicationFacade` 可直接赋给本地定义的 `GuiApplicationPort`。
2. **`--kernel` 选择开关**：Lite CLI 保留了 `--kernel` 参数，默认值是 `"core"`。`src/cli/lite-command.ts` 的 `runCommand` 在 `--kernel` 不等于 `"lite"`（包括未传 `--kernel`）时直接返回：

   ```text
   core kernel is not provided by the astarray-lite package
   ```

   退出码为 `0`，不执行任何任务、不读 API Key、不创建状态目录。也就是说，`--kernel` 是留给宿主（统一壳层/启动器）的内核选择位，Lite 包本身只实现 `lite` 分支；真正的 Core 执行器必须由宿主或另一个包提供。库函数 `validateLiteApplicationOptions` 同样要求 `kernel` 字段严格等于 `"lite"`，否则抛 `LITE_INVALID_ARGUMENT`。

## 能力矩阵：用 `queryCapabilities()` 诚实报告差异

`src/contracts/capabilities.ts` 定义并导出了固定常量 `LITE_CAPABILITIES`（`describeLiteCapabilities()` 返回浅拷贝，`LiteApplicationFacade.queryCapabilities()` 和 `ProductGuiAdapter.queryCapabilities()` 返回它；`ProductKernel` 接口本身没有 `queryCapabilities()` 方法，提供的是 `describeFeatures()` 与 `queryPermissionCapabilities()`）。`schemaVersion` 为 `1`，`kernel` 为 `"lite"`。

| `supports` 字段 | Lite 值 | 含义与边界（以代码为准） |
|---|---|---|
| `userMessages` | `true` | 支持用户消息收件箱（`UserInbox`）、入队/准入/撤回/解决，单活动槽位 |
| `tasks` | `true` | 支持持久化任务记录（`TaskStore`）与顺序队列（`sequence.json`），可通过模型工具或 API 管理 |
| `goalTasks` | `true` | 支持 `taskKind: "goal"` 任务记录、`goal` 字段（situation/successCriteria 等）、目标投影、排程与复盘辅助函数 |
| `monitors` | `true` | 导出完整的 `MonitorRegistry` / `MonitorScheduler` / `executeMonitor` 模块，但**不会自动接入** `ProductKernel` 的模型工具或后台循环，需宿主驱动 |
| `toolPackages` | `true` | 导出 `ToolPackageService`（预览哈希、安装、启停、删除、清单导出），但安装后**不会自动变成可执行 handler**（`getEnabledToolDefinitions` 只返回工具定义描述），需宿主自行提供执行体 |
| `permissions` | `true` | `ProductKernel` 内置 `PermissionService`，支持 profile、工具覆盖、参数规则与内存审批 |
| `history` | `true` | 持久化回复记录（`ReplyStore`）与 `queryHistory` / `ProductGuiAdapter.queryHistory` 投影 |
| `multiAgent` | `false` | 无跨 Agent 委派；所有轮次共用一个 `LiteProvider` 与单一内核循环 |
| `crossProject` | `false` | 无跨项目借调/跨工作区 Agent 迁移 |
| `explicitGoalMode` | `false` | 没有独立的 Goal Mode 控制面开关；Goal 是任务属性加辅助函数（详见下节） |
| `craftsman` | `false` | 不提供 Core 的 craftsman 能力面 |
| `workWindow` | `false` | 不提供 Core 的 workWindow 能力面 |

`LITE_CAPABILITIES.limitations` 原文（共 6 条，供 UI 直接展示）：

1. `single agent per kernel`
2. `single active task and single active user message`
3. `no cross-agent delegation`
4. `no DAG scheduler or task bundles`
5. `no cross-project borrowing in v1`
6. `no explicit Goal Mode control plane; goals are task attributes`

`ProductGuiAdapter.queryCapabilities()` 在上述基础上额外返回三个产品字段：`images`（是否注入了 `imageProvider`）、`documents`（恒为 `true`）、`approvals`（构造 adapter 时是否传入了 `ApprovalBroker` 实例）。

## Goal 辅助模块与“显式 Goal Mode”的区别

Lite 支持 goal 任务，但没有 Core 式独立 Goal Mode 控制面，相关能力拆成了纯函数/存储层模块（详见 [tools-and-modules.md](../reference/tools-and-modules.md) 的任务与目标 API）：

- **数据模型**：`LiteTaskRecord.taskKind` 为 `"normal" | "goal"`；goal 任务携带 `goal.goalState`（`pursuing` / `waiting` / `achieved` / `abandoned`）、`situation`、`successCriteria`、`childTaskIds`、`reviewPolicy` 等字段。可用 `createGoalTask` / `TaskStore.insertTask({ taskKind: "goal", goal: ... })` 创建，或通过模型工具 `task_insert` 传入 `taskKind: "goal"` 和 `goal` 创建。
- **投影**：`projectGoals` / `ProductKernel.queryGoals` / CLI `goals` 只投影当前 active 与 pending 队列中的任务（`TaskStore.list()` 的行为），按 `updatedAtIso` 倒序排列，只暴露摘要而非完整目标正文。
- **排程与复盘**：`planGoalSchedule`（识别到期 goal、跳过未到期 goal、检查每小时复盘限流，默认每小时 12 次）、`applyGoalReview`（连续 3 次无进展将 goal 置为 `waiting` 且任务 `status: "blocked"`）、`finalizeGoal`（`achieved` 必须提供至少一条 `evidence` 字符串，否则抛 `LITE_GOAL_CRITERIA_MISSING`）。

注意：**`LiteKernelRuntime` 的后台任务循环并不调用 `planGoalSchedule` 或 `applyGoalReview`**。它的后台循环是 `taskStore.list()[0]` 加 `taskStore.readTop()` 顺序驱动，连续 3 个未完成轮次会把当前任务直接以 `status: "stale"` 归档。因此宿主要是想要 goal 的排程和复盘策略，需要自己调用这些辅助函数并写回 `TaskStore`。

## 与桌面版的关系

根 README 说明：桌面版的 GUI 接线、Electron 壳和打包脚本位于私有 UI 仓库的 `lite-wiring/` 中，复用本包构建出的 `dist`，把服务、UI 与内核一起打包（此条来自仓库 README 对跨仓库结构的说明，本仓库内不含 Electron 或浏览器接线代码）。

在本仓库内与桌面嵌入直接相关的代码是：

- `ProductKernel`（完整运行时，见 [embed-kernel.md](../how-to/embed-kernel.md)）；
- `ProductGuiAdapter`（实现 `ProductGuiPort`，把任务 ID 映射到用户消息 ID，并暴露 `ApprovalBroker` 与权限审批接口）；
- `ApprovalBroker`（带超时和订阅通知的 UI 审批队列）；
- `LiteApplicationFacade`（仅内存排队的 Core facade 兼容外壳；如果 UI 只需要展示队列信封和切换开关可用它，如果要真正执行用户任务，必须走 `ProductKernel` / `ProductGuiAdapter`）。
