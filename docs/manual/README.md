# Astarray-Lite 使用手册

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

本手册面向 **Astarray-Lite**（npm 包名 `astarray-lite`，版本 `0.1.0-alpha.1`）的使用者与嵌入宿主开发者。所有命令、参数、环境变量、退出码、配置字段、错误码和 API 均以本仓库 `src/` 与 `package.json` 为准，并在 Node.js `v26.13.1` 上构建、运行验证（包要求 Node.js `>=20`）。中文叙述，代码标识符与术语保留英文。

Lite 有三条使用入口，能力差异很大，选错入口是最常见的踩坑来源：

| 入口 | 代码入口 | 实际做什么 | 适用场景 |
|---|---|---|---|
| CLI 执行模式 | `node dist/cli/main.js --kernel lite run ...`（或安装后的 `astarray-lite`） | 基于 `createProductKernel` 跑一轮用户消息（含 provider 调用与工具循环），结束即 `stop()` | 脚本调用、一次性命令、本地验证 |
| `ProductKernel` | `createProductKernel` / `createProductKernelFromConfig` | 完整可嵌入内核：provider、内置工具、权限审批、用户消息队列、任务队列、持久化、崩溃恢复 | 桌面应用后端、自有 CLI、长驻服务 |
| `LiteApplicationFacade` | `createLiteApplication` | **仅在内存中**登记任务（`status: "queued"`）、发事件、支持取消；不调用模型、不落盘、无 `start()` | 仅需对齐 Core facade 形状的 UI 端口占位；真实 GUI 执行应使用 `ProductGuiAdapter` 包裹 `ProductKernel` |

运行环境共性：Node.js `>=20`；ESM（`"type": "module"`）；零运行时依赖（`package.json` 只有 `devDependencies`：`@types/node`、`typescript`、`vitest`）；npm 包 `exports` 只开放包根 `"."`（即 `import ... from "astarray-lite"`），不开放深层子路径导入。`package.json` 标记 `"private": true`，官方发布形态是内测 tarball（`npm run release:build`）或本地打包（`npm pack`）。

## 四象限导航

### Tutorials（教程）——跟着做一遍

| 文档 | 内容 |
|---|---|
| [01 安装与第一个任务](tutorials/01-install-and-first-task.md) | 源码构建与 tarball 安装；OpenAI / Gemini（OpenAI 兼容模式）/ Anthropic 的实际支持边界与 API Key 配置；运行第一个 CLI 任务与无模型本地内核示例；查看 goals 与诊断包 |
| [02 审批交互与恢复中断任务](tutorials/02-approval-and-recovery.md) | 可运行的交互式审批脚本（`listPermissionApprovals` / `decidePermissionApproval`）；模拟进程未清理退出（锁残留）后的接管与用户消息恢复 |

### How-to（操作指南）——解决具体任务

| 文档 | 内容 |
|---|---|
| [CLI 实际用法](how-to/cli-usage.md) | `run`、`goals`、`diagnostics` 的实际执行逻辑、输出格式、参数生效条件、幂等/锁/退出行为 |
| [配置模型与供应商](how-to/configure-provider.md) | 环境变量直连、`ProductConfigV1` + `credentialReference`、22 个内置预设、本地无鉴权模型占位凭据、自定义 `LiteProvider`、图片编辑 provider、Windows DPAPI 凭据库 |
| [审批与权限模式切换](how-to/permissions-and-approvals.md) | 三档 profile 真实矩阵、CLI 审批开关 `--yes`、单工具覆盖、参数规则（argument rules）、`ApprovalBroker` 与 `ProductGuiAdapter` 集成、会话授权边界 |
| [在桌面版或其他宿主中嵌入内核](how-to/embed-kernel.md) | `createProductKernel` 完整生命周期与驱动循环、并发约束、事件订阅、附件输入、自定义工具、MCP 接入、文档/图片适配器、外置状态目录 |

### Reference（参考手册）——查表

| 文档 | 内容 |
|---|---|
| [CLI 命令与参数表](reference/cli.md) | 命令与全部参数表、参数解析规则、stdout/JSON 契约、退出码映射 |
| [环境变量表](reference/environment-variables.md) | CLI 读取的变量、动态 `credentialReference`、shell/监视器子进程环境白名单、内部凭据传递变量 |
| [错误码与退出码表](reference/errors-and-exit-codes.md) | 退出码表（触发条件与处理建议）、三层错误传播机制、`LITE_ERROR_CODES` 全部 66 个错误码逐项表 |
| [配置文件与状态文件 Schema](reference/config-and-state-schema.md) | `ProductConfigV1` 字段校验表、`permissions.json` schema 与旧格式兼容、`.astarray-lite/` 目录与各文件结构 |
| [内核与嵌入 API 参考](reference/kernel-api.md) | `createProductKernel` 全部选项与 `ProductKernel` 方法、事件契约、`LiteApplicationFacade`、`ProductGuiAdapter`、`ApprovalBroker`、Provider 与配置/凭据 API |
| [工具、子系统模块与全部导出索引](reference/tools-and-modules.md) | 17+1 个内置工具参数与限额表、`ToolRegistry`/`ToolExecutor`、权限/任务/MCP/工具包/监视器/持久化/上下文/观测 API 签名、`src/index.ts` 96 个导出模块的完整运行时与类型符号表 |

### Explanation（解释）——理解为什么这样工作

| 文档 | 内容 |
|---|---|
| [单内核单任务模型与状态机](explanation/single-kernel-model-and-state-machine.md) | 一个内核/活动任务/活动用户消息的实际含义、并发驱动约束、三层状态概念（契约 `LiteKernelStatus` vs `KernelStateMachine` vs `LiteKernelRuntime` 内部 5 态）、用户消息与任务状态机 |
| [审批链路](explanation/approval-pipeline.md) | 工具执行流水线、决策优先级、审批队列与回调双轨机制、过期/stale/会话授权语义、路径与敏感内容防护、prompt 注入扫描的实际接线状态 |
| [持久化与恢复设计](explanation/persistence-and-recovery.md) | 原子写与 `.bak`、JSONL journal 权威模型、锁与陈旧接管、启动恢复三阶段、重放对已执行非幂等工具的影响、pre-image 文件备份与还原 |
| [与完整版 Astarray-Core 的关系与边界](explanation/relationship-to-core.md) | 独立零依赖边界、`--kernel` 开关、Core facade 结构镜像、`LITE_CAPABILITIES` 能力矩阵、Goal 辅助模块与显式 Goal Mode 的区别 |

## 推荐阅读路径

1. **只想用命令行跑任务**：先读 [教程 01](tutorials/01-install-and-first-task.md)，再按需查 [CLI 实际用法](how-to/cli-usage.md) 和 [CLI 参数表](reference/cli.md)。
2. **要把 Lite 嵌进桌面软件或自己的 Node 服务**：直接读 [嵌入内核指南](how-to/embed-kernel.md)，配合 [教程 02](tutorials/02-approval-and-recovery.md) 跑通审批和恢复，再查 [内核 API 参考](reference/kernel-api.md)。
3. **接桌面 UI 或审批弹窗**：读 [权限与审批](how-to/permissions-and-approvals.md) 与 [审批链路](explanation/approval-pipeline.md)。特别注意：`ProductGuiAdapter` 同时暴露了 `ApprovalBroker` 队列（`queryApprovals`）和 `PermissionService` 队列（`listPermissionApprovals`），两者 requestId 不同，不要混用（见下文说明）。
4. **遇到报错、退出码异常或状态文件损坏**：查 [环境变量表](reference/environment-variables.md) 和 [错误码与退出码表](reference/errors-and-exit-codes.md)。
5. **从完整版 Astarray-Core 迁移或做双内核切换**：先读 [与 Astarray-Core 的关系与边界](explanation/relationship-to-core.md)。

## 与根 README 不一致处速查（以代码为准）

以下根 `README.md` / `README.en.md` 描述与当前代码存在差异，本手册各章节均已按代码更正并注明依据：

| 主题 | 根 README 说法 | 代码与实测事实 |
|---|---|---|
| `safe` / `balanced` 权限画像 | `safe` 写入/执行需审批；`balanced` 常见读写放行 | `LITE_PROFILE_MATRIX`：`safe` 对 `fs.write`、`process.shell` 为 `deny`（直接拒绝，`--yes` 也不能放行）；`balanced` 对 `fs.write` 为 `ask`、`fs.delete` 为 `deny`；`task.manage` 在三档中均为 `allow`。实测 `safe --yes` 写文件返回 `permission denied` |
| `createLiteApplication` 与 `run --enqueue` | `--enqueue` “只入队不执行”；库示例未说明 facade 不执行 | `createLiteApplication` 只在内存 `Map` 存任务并返回 `queued`，不调用模型、不写磁盘。`--enqueue` 复用它，进程退出后入队即丢失（实测全新目录运行后不创建 `.astarray-lite`） |
| 崩溃恢复范围 | “未完成轮次、未知工具结果、破损状态都有对应处理” | `recoverLiteState` 只处理 `state.json`、`sequence.json` 的校验/`.bak` 恢复与 inbox `journal.jsonl` 重放建索引；`admitted` 消息因留在 inbox 而被下次 `runOnce` 重新处理（非幂等副作用可能重做），没有未知工具结果结算逻辑；`LITE_NON_IDEMPOTENT_OUTCOME_UNKNOWN` 在业务代码中未使用 |
| Prompt 注入扫描 | “工具执行前会做路径安全、敏感文件与 prompt 注入扫描” | `ToolExecutor` 做 schema 校验和 `scanToolArguments`（秘钥模式 + 路径参数越界检查）；`scanForPromptInjection` 在 `src/` 内无调用方，只是独立导出的咨询性扫描函数 |
| `diagnostics` 内容 | “生成脱敏诊断包（事件、指标、状态）” | CLI `diagnostics` 新建空 `LiteMetrics` 只设 `tasks.pending` gauge，`recentEvents` 固定为 `[]`；`kernelStatus` 读 `state.json`，而运行时从不更新该文件，默认状态创建后一直是 `"booting"`（实测 `run` 成功后仍为 `"booting"`）。API `kernel.exportDiagnostics()` 才包含真实内存计数器与最近 50 条事件 |
| 非法命令提示 | CLI 有 `run`、`goals`、`diagnostics` | 非法命令报错文案仍写 `command must be run or goals`，漏提 `diagnostics`（不影响 `diagnostics` 正常执行） |
| 退出码 4 与审批拒绝 | 退出码 `4` 表示权限/凭据失败 | 工具审批被拒在工具执行器内转成 `LITE_PERMISSION_DENIED` 工具结果回喂模型，模型给出文本回复后 CLI 仍退出 `0`（实测如此）。只有顶层抛出的对应 `LiteError` 或 `runOnce()` 返回 `outcome: "error"` 且 `errorCode` 命中映射表时才退出 `4` |
| 内置工具与 MCP/监视器 | 工具一节列出“工具包生命周期、MCP 客户端、监视器” | `createProductKernel` 默认只注册 17 个工具（传入 `imageProvider` 时加 `image_edit` 共 18 个），不含 monitor 工具，也不自动接入 `ToolPackageService` 或 `McpToolSource`；后三者是导出的独立模块，由宿主显式组合 |

其他易误解点（参数覆盖、解析失败固定输出 JSON、错误写到 stdout、`ProductKernel` 不自动心跳锁等）见 [reference/cli.md](reference/cli.md)、[permissions-and-approvals.md](how-to/permissions-and-approvals.md) 与 [persistence-and-recovery.md](explanation/persistence-and-recovery.md)。
