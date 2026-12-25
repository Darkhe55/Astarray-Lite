# 内核与嵌入 API 参考

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

核实来源：`package.json` 的 `exports`/`bin`/`engines`、`src/index.ts`（96 条 `export *`）以及运行时动态导入 `dist/index.js` 实测（**运行时导出值共 199 个**，另含 TypeScript 类型导出）。

## 1. 包导出约定与常量

- 包名：`astarray-lite`；`package.json` 的 `exports` 只有 `"."`（`types: "./dist/index.d.ts"`, `import: "./dist/index.js"`）。**没有** `require`（CommonJS）导出，也没有子路径导出（如 `astarray-lite/product` 或 `astarray-lite/testing` 会触发 Node `ERR_PACKAGE_PATH_NOT_EXPORTED`）。虽然 `dist/testing/fault-injection.js` 和 `dist/kernel/lite-system-prompt.js` 物理存在于 `dist/` 中，但它们不在包导出范围内，外部消费者不能通过包名稳定导入。
- 默认系统提示词 `DEFAULT_LITE_SYSTEM_PROMPT` 和 `LITE_SYSTEM_PROMPT_VERSION` 位于 `src/kernel/lite-system-prompt.ts`，**未从 `src/index.ts` 导出**；宿主可通过 `ProductKernelOptions.systemPromptText` / `systemPromptVersion` 替换或指定版本。
- `src/testing/fault-injection.ts`（测试故障注入辅助）也**未从包根导出**。
- 核心公开常量表：

| 常量 | 导出值 | 说明 |
|---|---|---|
| `LITE_PACKAGE_NAME` | `"astarray-lite"` | 包名字面量 |
| `LITE_PACKAGE_VERSION` | `"0.1.0-alpha.1"` | 与 `package.json` version 一致（内核 `kernel.started` 事件的 `kernelVersion` 也用它） |
| `LITE_CONTRACT_VERSION` | `1` | 能力契约版本号 |
| `LITE_CAPABILITIES` | `{ kernel: "lite", schemaVersion: 1, packageName: "astarray-lite", supports: {...}, limitations: [...6条] }` | 只读能力描述对象（见 [relationship-to-core.md](../explanation/relationship-to-core.md)） |
| `MAXIMUM_USER_MESSAGE_CHARACTERS` | `32_768` | 单条用户消息最大字符数（按 JS `.length`） |
| `KERNEL_TRANSITIONS` | 10 状态转换映射表 | 详见 [single-kernel-model-and-state-machine.md](../explanation/single-kernel-model-and-state-machine.md) |

---

## 2. `createProductKernel`（推荐的完整内核入口）

签名：`createProductKernel(options: ProductKernelOptions): Promise<ProductKernel>`

这是一个 async 工厂：在返回实例之前就会解析 `LitePaths`、加载 `TaskStore`（`sequence.json` + `tasks/records.json`）和 `PermissionService` 配置（`permissions.json`）、注册全部内置工具、构造 `ToolExecutor` / `LiteKernelRuntime` / `ListenerLoop` / `LiteLock` / `FileBackupStore` 等。注意：**创建时不获取锁**，获取锁发生在 `await kernel.start()`。

### `ProductKernelOptions` 全部字段表

| 字段 | 类型 | 必填 | 默认值 | 行为、校验与触发错误（处理建议） |
|---|---|---|---|---|
| `workspaceRootPath` | string | 是 | — | 工作区根绝对/相对路径（`resolveLitePaths` 用 `path.resolve` 转绝对）。文件工具、shell cwd、状态目录都以此为边界；若目录不存在，后续 `fs.realpath` 会失败（内核恢复阶段建 `stateRoot` 时 `mkdir recursive` 会连带创建工作区目录） |
| `stateDirectory` | string | 否 | `".astarray-lite"` | 状态目录：相对路径相对 `workspaceRootPath` 解析；绝对路径且在工作区外需配合 `allowExternalStateDirectory: true`。等于工作区根时抛 `LITE_PATH_OUT_OF_WORKSPACE` |
| `allowExternalStateDirectory` | boolean | 否 | `false` | 允许状态目录放在工作区外（需为绝对路径或解析后在外部），但状态目录不能包含工作区根 |
| `sessionId` | string | 是 | — | 会话 ID，写进 `getSnapshot().sessionId` 和 `kernel.started` 事件。未在工厂层做强校验（`ProductKernelOptions` 不像 `validateLiteApplicationOptions` 那样 assertNonEmpty，但调用方应传非空字符串） |
| `projectIdentifier` | string | 是 | — | 项目标识，用于权限审批的 `scope`（审批有效性校验比对它）和 `getSnapshot().projectIdentifier`；CLI 固定传 `"cli-project"` |
| `provider` | `LiteProvider` | 是 | — | 模型适配器实例（`{ providerId, modelIdentifier, complete(request) }`），必需；`createProductKernel` 本身不自动从环境变量构造 provider |
| `imageProvider` | `ImageEditProvider`（结构兼容 `OpenAiImageProvider`） | 否 | `undefined` | 提供时额外注册 `image_edit` 工具（第 18 个工具）；`describeFeatures().images` 和 `ProductGuiAdapter.queryCapabilities().images` 相应为 `true` |
| `documentAdapter` | `DocumentAdapter` | 否 | `undefined` | 提供时供 `read_document` 读取 `.pdf`、`.pptx`、`.xlsx`、`.odt`（`.docx` 始终用内置 `extractDocxText`，不会调用此 adapter） |
| `profile` | `"safe" \| "balanced" \| "trusted"` | 否 | `"balanced"` | 权限画像初值（`PermissionService` 使用），无法事后通过 `ProductKernel` 方法改 profile（`ProductKernel` 未暴露 `setProfile`，需重建内核或用 `setToolPermission` 做单工具调整） |
| `approvalHandler` | `(request: ProductApprovalRequest) => Promise<LiteApprovalDecision>` | 否 | `undefined` | 自动审批回调。收到 `{ toolName, capability, safePreview }`（`capability` 类型在外部接口里声明为 `LiteCapabilityId \| undefined`，实际权限层传入的是已解析的 capability string）。返回 `"allow-once"` / `"allow-session"` / `"deny"`。回调 reject 时按 `"deny"` 处理。不传时审批保持 pending，直到宿主调 `decidePermissionApproval` 或超时 |
| `approvalTimeoutMilliseconds` | number | 否 | `300_000`（5 分钟） | 审批超时，必须是正整数（`>= 1`），否则在 `new PermissionService` 时同步抛 `LITE_INVALID_ARGUMENT` |
| `systemPromptText` | string | 否 | 内部默认系统提示 | 自定义系统提示词，用户轮次和后台任务轮次都使用它 |
| `systemPromptVersion` | string | 否 | 内部版本常量 | 传给 `assembleContext` 的 `promptVersion`（用于 `context.assembled` 哈希；若传空字符串 `""` 会在 `runOnce` 时因 `assertNonEmpty` 抛错并转 `outcome: "error"`） |
| `maxOutputTokens` | number | 否 | `4_096` | 传给 provider 请求的 `maxOutputTokens`（OpenAI provider 映射为 body 的 `max_tokens`）；`createProductKernel` 不检查正整数性（`--config` 模式由 `parseProductConfig` 校验正整数） |
| `listenerTickIntervalMilliseconds` | number | 否 | `3_000` | `ListenerLoop` 周期（用于 `runLoop` 空闲时 `waitForWorkOrTick`）。构造 `ListenerLoop` 时校验必须是 `>= 100` 的整数，否则抛 `LITE_INVALID_ARGUMENT` |
| `lockStaleAfterMilliseconds` | number | 否 | `30_000`（30 秒） | 锁心跳超过该时长未更新即视为陈旧可接管。`LiteLock` 不校验正整数，建议传正数；长驻宿主务必调大（`ProductKernel` 不自动心跳） |
| `recoverOnStart` | boolean | 否 | `true` | `start()` 时是否先运行 `recoverLiteState` 并二次 `taskStore.load()`。`false` 时仍会在工厂创建阶段执行过一次 `taskStore.load()`，只是跳过状态修复 |
| `shellRunner` | `ShellProcessRunner` | 否 | `new NodeShellProcessRunner()` | 替换 `shell` 工具的进程执行器（便于沙箱隔离或测试 mock） |
| `now` | `() => Date` | 否 | `() => new Date()` | 时间源注入，影响任务记录、回复、inbox、权限、备份、恢复的时间戳；但注意 `LiteKernelRuntime` 发事件时部分地方直接用 `new Date()` / `Date.now()`，并非处处走 `now` |
| `runId` | string | 否 | `"run-1"` | `ReplyStore` 的转录目录标识 `runs/<runId>/`。在 `ReplyStore` 构造函数中经 `assertSafePathSegment` 校验：1–128 字符、非 `.`/`..`、无 `/`、`\`、NUL/控制字符、非 Windows 保留名（con/prn/aux/nul/com1–9/lpt1–9，不区分大小写），违反抛 `LITE_INVALID_ARGUMENT` |

### `ProductKernel` 属性与方法全表

`ProductKernel` 接口继承 `LiteKernelPort` 并扩展产品方法。除属性外方法默认都需要先 `await start()` 才符合预期语义（代码上 `runOnce` 在未 start 但状态不是 paused/stopped 时也会执行，只是生命周期不完整，建议严格遵循 start → 使用 → stop）。

| 成员 | 签名 / 返回类型 | 行为、默认值与边界说明 |
|---|---|---|
| `paths`（属性） | `LitePaths`（只读） | 所有状态文件/目录的绝对路径常量（字段清单见 [config-and-state-schema.md](config-and-state-schema.md)） |
| `registry`（属性） | `ToolRegistry`（只读引用，可调用其方法） | 工具目录。宿主可直接 `kernel.registry.register(spec)`、`enable/disable/unregister`。模型每轮 `runOnce` 动态读取 `getContextDefinitions()`，因此运行中注册/禁用对下一轮立即生效 |
| `start` | `(): Promise<void>` | 加锁（`allowStaleTakeover: true`）→ 按 `recoverOnStart` 恢复并加载任务 → `runtime.start()` → `listener.start()`。失败时释放锁并抛错（如 `LITE_LOCK_HELD`、`LITE_RECOVERY_REQUIRED`、`LITE_STATE_CORRUPT`）。已 `stop()` 过的实例不能再次 start（`runtime.start` 抛 `LITE_INVALID_ARGUMENT`），需新建实例 |
| `stop` | `(): Promise<void>` | `listener.stop()` → `permissions.cancelPending()`（所有 pending 审批以 `stale` 终结，工具 Promise 拿到 false）→ `runtime.stop()`（状态置 `stopped`，发 `kernel.stopped`）→ `lock.release()`。**不会 abort 正在等待中的 provider HTTP fetch**（见下节注意事项） |
| `pause` | `(): Promise<void>` | 内部运行时状态置 `paused`（若未 `stopped`）。正在进行的 `runOnce` 不会被中断；下一次 `runOnce` 直接返回 `idle` |
| `resume` | `(): Promise<void>` | 若状态为 `paused` 则改回 `idle` |
| `submitUserMessage` | `(input: LiteUserMessageInput) => Promise<LiteUserMessageReceipt>` | `input`：`{ text: string, attachments?: { path, mediaType, sizeBytes }[], idempotencyKey?: string }`。持久化到 inbox journal 后返回 `{ messageId, status: "queued", receivedAtIso }`（固定 `"queued"`，即使随后立即被下一轮准入），并发 `user-message.enqueued` 事件并 `listener.wake()`。若后台任务正在跑，置位抢占标记；若已 `stop()` 抛 `LITE_INVALID_ARGUMENT`。空文本/超长分别抛 `LITE_USER_MESSAGE_EMPTY`/`LITE_USER_MESSAGE_TOO_LARGE` |
| `withdrawUserMessage` | `(messageId: string) => Promise<boolean>` | 撤回仍为 `queued` 的消息（标记 resolved/`withdrawn`）返回 `true`；已 admitted/resolved 返回 `false`；不存在抛 `LITE_USER_MESSAGE_NOT_FOUND` |
| `getSnapshot` | `(): Promise<LiteKernelSnapshot>` | 返回实时内存快照（字段与硬编码点见第 4 节） |
| `subscribe` | `(listener: LiteEventListener) => LiteEventSubscription` | 订阅事件，返回 `{ unsubscribe() }`。**监听器必须同步快速返回且不抛异常**：运行时的 `emit` 用普通 `for` 循环同步调用所有 listener，没有 try/catch，listener 抛错可能中断事件分发甚至导致当前轮次进入错误分支 |
| `runOnce` | `(): Promise<LiteKernelTurnResult>` | 串行执行一个轮次（优先活动/队首用户消息，其次一个后台任务，否则 `outcome: "idle"`）。返回 `{ outcome: "completed" \| "error" \| "max-iterations" \| "aborted" \| "preempted" \| "idle", text, toolCallCount, reasoning?, toolCalls?: { toolName, argumentsJson, outputText, isError }[], errorCode? }`。内部累计 `ProductKernel` 自己的 `metrics`（`turns`、`turns.<outcome>`、`turn.duration.ms`，但 `outcome === "idle"` 不计入） |
| `runLoop` | `(signal: AbortSignal) => Promise<void>` | 循环 `await runOnce()`：只要返回非 idle 就立即继续下一轮（注意：若用户消息因模型只调工具且 `text` 为空等原因**一直处于 admitted**，`runLoop` 会一直非 idle 高速重跑该消息，没有冷却——宿主应确保模型最终产出文本或 resolve 动作，必要时外部用 signal 中止）；返回 `idle` 时等待 `listener.waitForWorkOrTick()`（被 `submitUserMessage` 的 `wake()`、tick 超时或 `stop()` 唤醒），收到 `"stopped"` 或外部 signal aborted 时退出循环。**`abort` signal 只退出外层 loop，不会中断正在 `await` 的当前 `runOnce`** |
| `queryGoals` | `(): Promise<readonly LiteGoalProjection[]>` | 对 `taskStore.list()`（active + pending）执行 `projectGoals`，按 `updatedAtIso` 倒序 |
| `queryHistory` | `(limit = 50) => Promise<readonly ReplyRecord[]>` | 读取当前 `runId` 的 `transcript.jsonl` 最后 `limit` 条回复。代码实现是 `replies.slice(-Math.max(0, limit))`：**传 `limit = 0` 时 `-0` 使 `slice(0)` 返回全部记录**（要空列表请传正整数或自行截断） |
| `queryTasks` | `(): Promise<readonly LiteTaskRecord[]>` | 同步返回 `Promise.resolve(taskStore.list())`：仅 active + pending 任务，已完成/取消/过期的任务不在其中（仍在 `records.json` 和 `archive/` 中） |
| `cancelActiveTask` | `(): Promise<boolean>` | 若无 `activeTaskId` 返回 `false`；否则调 `taskStore.finishActive({ status: "cancelled", archiveReason: "cancelled by user" })` 并返回 `true`。**不写 `archive/` 或任务 markdown 文件**（不同于 `mark_task_stale` 工具），也不会中断正在执行的 `runOnce` |
| `describeFeatures` | `() => { images: boolean; documents: boolean }` | `images` 为是否传入 `imageProvider`；`documents` 恒为 `true`（基础文本和 docx 内置） |
| `listBackups` | `(limit?: number) => Promise<readonly FileBackupRecord[]>` | 列出 `<stateRoot>/file-backups/` 下有效 manifest，按 `createdAtIso` 倒序，默认最多 100 条 |
| `restoreBackup` | `(backupId: string) => Promise<FileBackupRecord>` | 将指定备份还原到其 `originalPath`（覆盖前会先备份当前目标内容，校验 sha256） |
| `exportDiagnostics` | `(filePath: string) => Promise<DiagnosticBundle>` | 读取当前 `runtime.getSnapshot().status` 作为 `kernelStatus`、带 `sessionId`/`projectIdentifier`、真实运行时 `metrics` 快照、最近最多 50 条缓存事件（构造时维护环形缓冲，最多存 100 条，`buildDiagnosticBundle` 取末 50），经 `redactValue` 脱敏后原子写入 `filePath`（及 `.bak`）并返回 bundle。**注意 `filePath` 由调用方负责，未限制必须在工作区内** |
| `queryPermissionCapabilities` | `(): LitePermissionCapabilitySnapshot` | 返回权限配置快照：profile、scope、policyVersion、revision、configStatus、`approvalPersistence: "memory"`、规则类型描述符、每个已注册工具的当前基线决策/rules/schema（含 disabled 工具）、以及已不在 registry 中的 `staleToolSettings` |
| `listPermissionApprovals` | `(): readonly LitePendingApproval[]` | 当前仍 pending 的审批列表（自动清理超时项），按 `createdAtIso` 升序 |
| `decidePermissionApproval` | `(requestId: string, decision: "allow-once" \| "allow-session" \| "deny") => LiteApprovalDecisionResult` | 同步裁决指定请求（source 记为 `"user"`），返回 `{ schemaVersion: 1, requestId, status, decision, source, decidedAtIso }` |
| `evaluatePermission` | `(toolName: string, argumentsValue: unknown) => LitePermissionEvaluation` | 同步预评估某工具在给定参数下的规则/profile 决策（不触发审批、不执行工具）。**注意它不检查 session grants**（session grant 只在 `authorize` 中短路），所以对已获会话授权、完全相同参数的工具调用，`evaluatePermission` 的 `decision` 字段仍显示 `"ask"` |
| `setToolPermission` | `(toolName: string, decision: LitePermissionDecision \| null) => Promise<void>` | 持久化设置某工具整体决策（`"allow"`/`"ask"`/`"deny"`/`null` 恢复 profile 基线；写 `"enable"` 等不在 TS 类型内的字符串运行时会拒绝——`setToolDecision` 校验只允许 allow/ask/deny/null，旧别名只在读取已有配置文件时兼容）。工具未注册抛 `LITE_TOOL_NOT_FOUND`；非法值抛 `LITE_INVALID_ARGUMENT` |
| `setToolArgumentRules` | `(toolName: string, rules: readonly LiteArgumentRuleInput[]) => Promise<void>` | 持久化覆盖该工具的参数规则列表（整体替换；传 `[]` 清空规则）。校验失败抛 `LITE_PERMISSION_RULE_INVALID` 或 `LITE_PERMISSION_RULE_UNSUPPORTED` |

### 用户输入与快照类型（`contracts/kernel-port.ts`）

- `LiteUserMessageInput`：`{ text: string; attachments?: readonly LiteAttachment[]; idempotencyKey?: string }`。
- `LiteAttachment`：`{ path: string; mediaType: string; sizeBytes: number }`。`inbox` 入队校验 `path`/`mediaType` 非空、`sizeBytes` 为非负整数；**执行轮次时** `LiteKernelRuntime.buildContentParts` 只挑 mediaType（忽略大小写）为 `image/png`、`image/jpeg`、`image/webp`、`image/gif` 且经 `resolveWorkspacePath` 解析安全、普通文件、`size <= 8 * 1024 * 1024`（8 MiB）的图片读成 base64 发送给模型。其他类型附件或超限/缺失图片会被静默跳过（不报错，也不把文件文本内容附进 prompt）。
- `LiteUserMessageReceipt`：`{ messageId, status: "queued" | "admitted", receivedAtIso }`（当前运行时恒返回 `"queued"`）。
- `LiteKernelSnapshot` 字段及 `ProductKernel` 实际值：

| 字段 | 类型 | 实际来源 |
|---|---|---|
| `schemaVersion` | `1` | 固定 1 |
| `kernel` | `"lite"` | 固定 `"lite"` |
| `sessionId` / `projectIdentifier` | string | 构造选项传入值 |
| `status` | `LiteKernelStatus` | 实际只会是 `"booting"` / `"idle"` / `"running"` / `"paused"` / `"stopped"` 5 种之一 |
| `activeUserMessageId` | string \| null | 当前 `admitted` 状态的第一条 inbox 消息 ID |
| `activeTaskId` | string \| null | `sequence.json` 的 `activeTaskId` |
| `pendingTaskCount` | number | `sequence.pendingTaskIds.length`（不包含 `activeTaskId`） |
| `goalCount` | number | `taskStore.list()`（active+pending）中 `taskKind === "goal"` 的数量（**已完成/未排队的 goal 不计入**） |
| `tokenUsage` | `LiteTokenUsage` | **硬编码 `{ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }`**——尽管 provider 返回了 `usage`，`getSnapshot` 并没有累计它（累计 usage 在 `ProviderTurnRunner` 返回值里有，但 `LiteKernelRuntime` 没保存到 snapshot 字段） |
| `updatedAtIso` | string | 调用 `getSnapshot()` 那一刻的新时间 `new Date().toISOString()` |

---

## 3. 事件 API（`LiteEvent` 契约与实际发射子集）

订阅签名：`type LiteEventListener = (event: LiteEvent) => void`；返回 `{ unsubscribe(): void }`。`isLiteEvent(value)` 是宽松类型守卫，只检查 `value` 是非 null 对象且 `typeof value.type === "string" && typeof value.atIso === "string"`。

`LiteEvent` 联合类型共 **24 种 `type`**（所有事件还共享可选字段 `revision?: number`、`idempotencyId?: string`）：

| `type` | 特有字段 | `ProductKernel`（`LiteKernelRuntime`）是否发射 | 说明 |
|---|---|---|---|
| `kernel.started` | `sessionId`, `kernelVersion` | 是（`start()`） | `LiteKernelRuntime` 发出 |
| `kernel.stopped` | `reason` | 是（`stop()`） | `reason` 固定 `"user"` |
| `kernel.status` | `status` | **否** | 契约保留；状态切换未逐个发此事件 |
| `turn.started` | `turnId`（`trn_<毫秒时间戳>`）, `kind`（`"user"` \| `"task"`） | 是 | 用户/后台任务轮次开始时 |
| `turn.finished` | `outcome`（`LiteTurnOutcome`）, `durationMs`, `text?`, `reasoning?`, `toolCalls?` | 是 | `outcome` 映射：provider `completed`→`completed`、后台 `preempted`→`interrupted`、其余（含 error/max-iterations）→`failed`；**`durationMs` 硬编码 `0`**；`toolCalls` 元素为 `{ toolName, argumentsJson, outputText, isError }`（`outputText` 失败时取 `errorMessage`） |
| `provider.request` | `turnId`, `requestId`, `modelIdentifier` | **否** | `ProviderTurnRunner` 不发事件 |
| `provider.response` | `turnId`, `usage` | **否** | 同上 |
| `tool.started` | `turnId`, `callId`, `toolName` | **否** | 单工具开始事件未接入 |
| `tool.finished` | `turnId`, `callId`, `toolName`, `status: "ok"\|"error"`, `durationMs` | **否** | 工具信息只在 `turn.finished.toolCalls` 汇总中给出 |
| `permission.asked` | `requestId`, `capabilityId`, `toolName` | **否** | 权限服务不发 `LiteEvent`；用 `ApprovalBroker.subscribe` 或轮询 `listPermissionApprovals` |
| `permission.decided` | `requestId`, `decision` | **否** | 同上 |
| `user-message.enqueued` | `messageId` | 是（`submitUserMessage`） | — |
| `user-message.admitted` | `messageId` | 是（`runOnce` 处理时） | — |
| `user-message.resolved` | `messageId`, `disposition`（`"answered"` \| `"noise"` \| `"converted-to-task"`） | 是 | 仅在内核自动回复 finalize 成功且状态 resolved 分支中显式 emit（若模型通过 `reply_user(resolvesActiveUserMessage: true)` 工具内部直接 resolve，则工具 resolve 时 runtime 不 emit 此事件——它走 `messageSlot.resolveActive` 绕过 `LiteKernelRuntime`） |
| `task.created` | `taskId`, `taskKind`（`"normal"` \| `"goal"`） | 见右 | `LiteKernelRuntime` **不发射**（模型用 `task_insert` 创建任务时也不发此事件）；只有 `LiteApplicationFacade.submitTask` 会发射 |
| `task.updated` | `taskId`, `revision` | **否** | 任务工具更新记录不发 `LiteEvent` |
| `task.completed` | `taskId` | **否** | 契约保留，模型 `task_complete` 完成归档时也不发此事件 |
| `task.archived` | `taskId`, `disposition: "done"\|"stale"\|"cancelled"` | 见右 | `LiteKernelRuntime` 不发射；`LiteApplicationFacade.cancelTask` 发射 `disposition: "cancelled"` |
| `goal.reviewed` | `taskId`, `outcome: "continue"\|"achieved"\|"abandoned"` | **否** | 契约保留 |
| `monitor.sampled` | `monitorId`, `status: "ok"\|"error"\|"timeout"`, `durationMs` | **否** | 监视器执行器不通过内核事件总线发射 |
| `monitor.alert` | `monitorId`, `summary` | **否** | 同上 |
| `context.assembled` | `turnId`, `prefixHash`, `tokenCount`, `cacheClass`（`"stable"`） | 是 | 用户轮次组装的块哈希与估算 token 数（`cacheClass` 固定传 `"stable"`） |
| `recovery.action` | `action`, `detail` | **否** | `recoverLiteState` 通过返回 `RecoveryReport.actions` 报告，不发 `LiteEvent` |
| `error` | `code`, `message` | 是（`runOnce` catch 异常或后台轮次 catch 异常时） | 注意 provider 返回 `kind: "error"` 时不走 catch，而是正常返回结果并发 `turn.finished`（`outcome: "failed"`），不发 `error` 事件 |

所有事件通过 `subscribe` 同步分发，不保证落盘到 `EventJournal`（`EventJournal` 是独立类，内核默认不把 `LiteEvent` 写到磁盘事件日志——这也是为什么根目录没有生成内核事件 JSONL 文件）。

---

## 4. `createLiteApplication` 轻量门面 API（与真实运行时的区别）

```ts
createLiteApplication(options: LiteApplicationOptions): Promise<LiteApplicationFacade>
```

### `LiteApplicationOptions` 与校验

`validateLiteApplicationOptions(options)` 在 `createLiteApplication`（以及单独导出的 `createLiteFacadeApplication`）中自动调用，只校验、不写文件：

| 字段 | 类型 | 必填 | 校验规则与说明 |
|---|---|---|---|
| `kernel` | `"lite"` | 是 | 必须 `=== "lite"`，否则抛 `LITE_INVALID_ARGUMENT`（`'kernel must be "lite"'`） |
| `stateDirectory` | string | 是 | 非空字符串（trim 非空）；不解析绝对/相对约束，不创建目录 |
| `workspaceRootPath` | string | 是 | 非空字符串；不创建目录 |
| `projectIdentifier` | string | 否 | 若提供必须非空；snapshot 默认显示 `"lite-project"` |
| `sessionId` | string | 否 | 若提供必须非空；snapshot 默认显示 `"lite-session"` |
| `kernelOptions` | `Omit<LiteKernelOptions, "stateDirectory" \| "workspaceRootPath">` | 否 | 透传配置对象；其中 `listenerTickIntervalMilliseconds` 若存在必须为 `>= 100` 整数，`contextTokenBudget` 若存在必须为 `>= 4096` 整数（违反抛 `LITE_INVALID_ARGUMENT`）。**这两个值在内存 facade 中都不会被使用** |

### `LiteApplicationFacade` 方法行为表

| 方法 | 实际行为（`src/facade/lite-application-facade.ts`） |
|---|---|
| `submitTask(input: { sessionId, taskIdentifier, prompt, idempotencyKey?, projectIdentifier?, workspaceRootPath? })` | 校验 `sessionId`/`taskIdentifier` trim 非空（否则 `LITE_INVALID_ARGUMENT`）、`prompt` trim 非空（否则 `LITE_USER_MESSAGE_EMPTY`）。若带 `idempotencyKey` 且**当前内存实例**的 Map 中已有该 key，直接返回原 `LiteTaskResult`；否则创建 `{ taskIdentifier, missionIdentifier: null, status: "queued", summaryPreview: prompt.slice(0, 200) }` 存入内存 Map（相同 `taskIdentifier` 再次提交会直接覆盖 Map 里该 ID 的旧记录），发 `task.created` 事件（带递增 `revision` 和 `idempotencyId`）并返回结果。**不调用 provider、不写任务文件、不写 inbox** |
| `cancelTask({ sessionId, taskIdentifier })` | 参数空字符串抛 `LITE_INVALID_ARGUMENT`；Map 中无该 `taskIdentifier` 抛 `LITE_TASK_NOT_FOUND`；若已是 `cancelled` 或 `done` 直接返回不发事件；否则改为 `status: "cancelled"` 并发 `task.archived`（`disposition: "cancelled"`） |
| `subscribe(listener)` | 注册事件监听，返回 `{ unsubscribe }`；事件带单调递增 `revision`（从 1 开始） |
| `queryCapabilities()` | 返回 `describeLiteCapabilities()`（固定能力描述） |
| `querySnapshot()` | 总是返回 `status: "idle"`、`activeUserMessageId: null`、`activeTaskId: null`、`goalCount: 0`、`tokenUsage` 全 0；`pendingTaskCount` 为内存 Map 中 `status === "queued"` 的记录数；`updatedAtIso` 为当前时间 |
| `queryGoals()` | 恒返回 `[]` |

结论：`createLiteApplication` 目前适合“验证 UI 端口接线是否兼容 Core facade 方法签名与事件信封”，不适合拿来跑真实 Agent 任务或跨进程排队任务。要驱动真实内核同时保持 GUI 端口形态，请用下面的 `ProductGuiAdapter`。

---

## 5. `ProductGuiAdapter` 与 `ApprovalBroker` API

### `ProductGuiAdapter`

构造：`new ProductGuiAdapter({ kernel: ProductKernel, approvals?: ApprovalBroker })`（`ProductKernel` 需由宿主先 `start()`，adapter 自己不调用 start/stop）。

| `ProductGuiPort` 成员 | 签名 / 行为要点 |
|---|---|
| `subscribe` | 透传 `kernel.subscribe` |
| `submitTask(input: { sessionId, taskIdentifier, prompt, idempotencyKey? })` | 内部 Map `taskMessages` 若已有相同 `taskIdentifier`，直接返回 `{ taskIdentifier, status: "queued" }`（不再向内核提交）；否则调 `kernel.submitUserMessage({ text: prompt, idempotencyKey? })`（`sessionId` 参数仅作接口兼容，不传给内核），保存 `taskIdentifier -> receipt.messageId` 映射并返回 `{ taskIdentifier, status: receipt.status }`。`prompt` 为空时由内核抛 `LITE_USER_MESSAGE_EMPTY` |
| `cancelTask({ sessionId, taskIdentifier })` | 在内部映射找 `messageId`；找不到返回 `false`；调 `kernel.withdrawUserMessage(messageId)`（仅撤回仍为 `queued` 的用户消息），撤回成功则从映射删除并返回 `true`。**如果消息已经 admitted 正在执行，返回 `false`**（要取消活动任务记录可另调 `kernel.cancelActiveTask()`） |
| `queryCapabilities()` | 返回 `describeLiteCapabilities()` 加 `{ images, documents, approvals: this.approvals !== undefined }` |
| `querySnapshot()` | 透传 `kernel.getSnapshot()` |
| `queryGoals()` | 透传 `kernel.queryGoals()` |
| `queryHistory(limit = 50)` | 调 `kernel.queryHistory(limit)` 后经 `projectGuiHistory` 转成 `{ messageId, role: "assistant", text, atIso, attachments: { path, sizeBytes }[] }` |
| `queryTasks()` | 调 `kernel.queryTasks()` 后经 `projectGuiTasks` 转成 `{ taskId, title, status, taskKind }` |
| `queryApprovals()` | `ApprovalBroker` 的 `list()`；未传 `approvals` 时返回 `[]` |
| `resolveApproval(id, decision)` | `broker.resolve(id, decision)`（ID 为 broker UUID）；未传 `approvals` 或 ID 不存在返回 `false` |
| `queryPermissionCapabilities` / `listPermissionApprovals` / `decidePermissionApproval` / `evaluatePermission` / `setToolPermission` / `setToolArgumentRules` | 全部直接透传给 `ProductKernel` 的同名权限方法（`requestId` 为 `ask_...` 体系） |

注意 adapter 的 `taskMessages` 是**纯内存 Map**：进程重启后即使 inbox 里消息还在，`adapter.cancelTask` 也找不到映射而返回 `false`（可直接调 `kernel.withdrawUserMessage(messageId)`）。`projectGuiTasks`、`projectGuiState`、`projectGuiHistory` 三个纯投影函数也已从包根导出，可自行组装视图。

### `ApprovalBroker`

构造：`new ApprovalBroker(options?: { timeoutMilliseconds?: number })`（默认 `300_000` ms；传 `0` 表示不超时）。

| 成员 | 签名与说明 |
|---|---|
| `handler` | `(request: ProductApprovalRequest) => Promise<LiteApprovalDecision>` 实例箭头函数属性，可直接传给 `createProductKernel({ approvalHandler: broker.handler })`（无需 bind）。调用时生成 UUID、入队 pending、启动超时计时器（timer 已 `unref()`），到期后删项并 resolve `"deny"` |
| `list` | `(): readonly PendingApproval[]`；每项为 `{ id: string(UUID), request: { toolName, capability, safePreview }, createdAtIso: string }` |
| `resolve` | `(id: string, decision: LiteApprovalDecision): boolean`；找到 pending 项则移除、清 timer、resolve 对应 decision 并通知订阅者，返回 `true`；找不到（含已超时或被处理过）返回 `false` |
| `subscribe` | `(listener: (pending: readonly PendingApproval[]) => void) => { unsubscribe(): void }`；加入/移除 pending 时同步推送新快照数组（`list()` 每次生成新数组，但元素 `request` 对象引用共享——UI 不应修改它）。`subscribe` 本身**不会立即推送当前快照**，需要初始列表时先手动调一次 `list()` |
| `clear` | `(): void`；把所有 pending 以 `"deny"` resolve 并清空列表、通知订阅者（宿主编排关闭时调用） |

---

## 6. 模型与图片 Provider API

### `LiteProvider` 接口与类型（`runtime/provider.ts`）

```ts
interface LiteProvider {
  readonly providerId: string;
  readonly modelIdentifier: string;
  complete(request: LiteProviderRequest): Promise<LiteProviderResponse>;
}
```

`LiteProviderRequest` 字段：`providerId`（string）、`modelIdentifier`（string）、`messages`（`readonly LiteProviderMessage[]`）、`tools`（`readonly LiteToolDefinition[]`，含 `name`/`summary`/`inputSchema`/`category?`）、`maxOutputTokens`（number）、可选 `signal?: AbortSignal`。

- `LiteProviderMessage`：`role: "system" | "user" | "assistant" | "tool"`、`content: string`、可选 `contentParts?: (LiteProviderTextPart | LiteProviderImagePart)[]`（text part `{ type: "text", text }`，image part `{ type: "image", mediaType, dataBase64 }`）、可选 `toolCallId`、`toolName`、`toolCalls?: { callId, toolName, argumentsJson }[]`。
- `LiteProviderResponse` 三选一联合：
  - `{ kind: "text", text, reasoning?, usage? }`；
  - `{ kind: "tool-calls", calls: { callId, toolName, argumentsJson }[], text?, reasoning?, usage? }`（若 `kind: "tool-calls"` 但 `calls` 为空数组，`ProviderTurnRunner` 也视为 `completed` 返回文本）；
  - `{ kind: "error", code: string, message: string, isRetryable: boolean }`。
- `LiteTokenUsage`：`{ inputTokens, outputTokens, cachedInputTokens }`。

### `OpenAiCompatibleProvider`

构造：`new OpenAiCompatibleProvider(options: OpenAiCompatibleProviderOptions)`。

| 选项 | 默认值 | 说明 |
|---|---|---|
| `baseUrl`（必填） | — | 构造时 `replace(/\/+$/u, "")` 去掉所有尾部斜杠；请求地址固定 `${baseUrl}/chat/completions` |
| `modelIdentifier`（必填） | — | 请求 body 的 `model`；实例属性暴露给外部读取 |
| `apiKey` | `undefined` | 若不为 `undefined`，请求头发 `authorization: "Bearer " + apiKey`；为 `undefined` 时不带 authorization 头（注意 CLI 的 `providerFromEnvironment` 在构造前已强制要求 apiKey 非空，这个无 key 分支只在编程式直接使用 `new OpenAiCompatibleProvider` 时可达） |
| `providerId` | `"openai"` | 实例 `providerId` 属性（仅作元数据标识，不进入 HTTP body） |
| `timeoutMilliseconds` | `120_000` | `setTimeout` 触发内部 `AbortController.abort()`；超时/网络错误统一返回 `LITE_PROVIDER_REQUEST_FAILED`（`provider transport failed`） |
| `fetchImpl` | 全局 `fetch` | 自定义 `(url, { method, headers, body, signal }) => Promise<{ ok, status, json() }>`，测试可注入本地 mock 而不联网 |
| `extraHeaders` | `{}` | 合并到请求头最后面：可以覆盖 `content-type` 或 `authorization`（键名需与默认小写键写法一致才能精确覆盖：`content-type`、`authorization`） |

请求体固定结构（无 `stream` 字段，非流式 JSON）：

```json
{
  "model": "<modelIdentifier>",
  "messages": [/* 转成小写 system/user/assistant/tool，含 tool_call_id / tool_calls / image_url data URI */],
  "tools": [/* 仅当 tools 非空时存在：{ type: "function", function: { name, description: summary, parameters: inputSchema } } */],
  "max_tokens": 4096
}
```

消息转换细节：若 `message.contentParts !== undefined` 则忽略字符串 `content`，把 parts 转成 OpenAI content 数组（image 转为 `{ type: "image_url", image_url: { url: "data:<mediaType>;base64,<dataBase64>" } }`）；assistant 的 `toolCalls` 转为 `tool_calls: [{ id: callId, type: "function", function: { name: toolName, arguments: argumentsJson } }]`。

响应解析细节：读取 `body.choices[0].message`，有非空 `tool_calls` 时返回 `kind: "tool-calls"`（`call.id` 缺失时回退 `call_${index}`，`arguments` 缺失回退 `"{}"`），否则 `kind: "text"`（`content` 为 null 时回退 `""`）。支持提取推理字段 `reasoning_content` ?? `reasoning`（trim 非空则放进 `reasoning`）。`usage` 从 `prompt_tokens`/`completion_tokens`/`prompt_tokens_details.cached_tokens` 读取（缺失默认为 0）。注意 `request.signal`（外部传入的取消信号）在 `OpenAiCompatibleProvider.complete` 中**没有被监听或转发**——它只用自己的 `timeoutMilliseconds` 定时器。

### `OpenAiImageProvider`（图像编辑，`/images/edits`）

- 构造选项：`{ baseUrl: string; apiKey: string; modelIdentifier?: string（默认 "gpt-image-1"）; fetchImpl?: ImageFetch; timeoutMilliseconds?: number（默认 180_000） }`。`baseUrl` 同样去尾部斜杠。
- 方法：`edit(request: { imageBase64: string; mediaType: string; prompt: string; model?: string; size?: "256x256" | "512x512" | "1024x1024" | "1536x1024" | "1024x1536" }): Promise<ImageEditResult>`。
- 行为：构造 `multipart/form-data`（`FormData`），字段 `model`（`request.model ?? 默认模型`）、`prompt`、`size`（默认 `"1024x1024"`）、`image`（Blob 文件名为 `"image"`）。POST `${baseUrl}/images/edits`，header 带 `authorization: Bearer <apiKey>`（`content-type` 由浏览器/Node fetch 自动生成 boundary）。非 ok 抛 `LiteError("LITE_IMAGE_PROVIDER_FAILED", ...)`（429 message 为 `image provider rate limit`，其他为 `image provider request failed`）；只接受响应 JSON `data[0].b64_json`（拒绝 URL 形式结果），返回 `{ dataBase64, mediaType: "image/png", revisedPrompt? }`。
- CLI 环境模式下模型不可单独传参，默认取 `ASTRARRAY_LITE_IMAGE_MODEL` ?? `"gpt-image-1"`（`image_edit` 工具的 inputSchema 里也没有 `model` 字段，只传给 `imageProvider.edit` 的 request 不含 model，因此始终用 `OpenAiImageProvider` 构造时的默认模型）。

### `FakeProvider`（无网络测试 provider）

构造：`new FakeProvider(responses: readonly LiteProviderResponse[], options?: { beforeRespond?: (request: LiteProviderRequest) => Promise<void> })`。公开成员：

- `providerId` = `"fake"`、`modelIdentifier` = `"fake-model"`（只读属性）；
- `requests: LiteProviderRequest[]`：累计收到的请求（记录时浅拷贝 `messages` 与 `tools` 数组）；
- `enqueue(response)`：追加一个脚本响应到队列尾部；
- `getPendingResponseCount()`：剩余未消费的响应条数；
- `complete(request)`：记录请求、执行可选 `beforeRespond` 回调，然后 `shift()` 弹出响应返回；队列已空时返回 `{ kind: "error", code: "LITE_PROVIDER_REQUEST_FAILED", message: "fake provider has no scripted response left", isRetryable: false }`。

`FakeProvider` 非常适合作教程和嵌入测试：它让 `createProductKernel` 的完整工具/权限/恢复链路真实运行，只是模型输出由测试脚本确定（见 [教程 02](../tutorials/02-approval-and-recovery.md)）。

---

## 7. 配置与凭据 API 速查

| 导出符号 | 签名 / 行为要点 |
|---|---|
| `CredentialStore`（interface） | `{ get(reference): Promise<string \| undefined>; set(reference, secret): Promise<void>; delete(reference): Promise<void> }` |
| `EnvironmentCredentialStore` | 构造 `new EnvironmentCredentialStore(env?: Readonly<Record<string, string \| undefined>>)`（默认 `process.env`）；`get` 对 `undefined`/`""` 返回 `undefined`；`set`/`delete` 抛 `LITE_INVALID_ARGUMENT`（只读凭据源） |
| `InMemoryCredentialStore` | 内存 Map；`set` 时 `secret === ""` 抛 `LITE_INVALID_ARGUMENT` |
| `WindowsDpapiCredentialStore` | 构造 `new WindowsDpapiCredentialStore({ directory: string, protect?: (secret) => Promise<string>, unprotect?: (blob) => Promise<string> })`。默认用 Windows DPAPI（CurrentUser，PowerShell 子进程 + 临时文件，仅 `process.platform === "win32"` 可用，非 Windows 调用默认加解密抛 `LITE_INVALID_ARGUMENT`）。文件名为 `<sha256Hex(reference)>.dpapi`（写盘 mode `0o700`/`0o600`）。读取解密失败抛 `LITE_INVALID_ARGUMENT`（`credential could not be decrypted`）。也可注入自定义 `protect`/`unprotect` 跨平台测试 |
| `createProviderFromCredential` | `(store: CredentialStore, config: { reference: string; baseUrl: string; modelIdentifier: string; providerId?: string; timeoutMilliseconds?: number }): Promise<OpenAiCompatibleProvider>`；取不到 key 抛 `LITE_PROVIDER_AUTH_FAILED`，否则 `new OpenAiCompatibleProvider(...)` |
| `LITE_PROVIDER_PRESETS` | `readonly LiteProviderPreset[]`（22 项）：每项 `{ id, name, baseUrl, model, docsUrl, keyUrl, requiresKey }`（完整表见 [tools-and-modules.md](tools-and-modules.md) 或配置指南） |
| `parseProductConfig` / `loadProductConfig` / `saveProductConfig` / `createProductKernelFromConfig` | 详见 [config-and-state-schema.md](config-and-state-schema.md) 第 1 节 |

## 8. 编程式运行 CLI API

`runCommand` 与 `runLiteCommand` 签名见 [reference/cli.md](cli.md) 第 1 节。嵌入宿主若想在自己的进程里模拟 CLI 但不影响全局 `process.argv`，直接调用 `await runLiteCommand(["run", "--kernel", "lite", "--json", "..."], { cwd: workspace, provider: myProvider })` 即可，返回 `{ exitCode, output, errorCode? }`。注意每次调用都会完整创建并 `stop()` 一个 `ProductKernel`（执行模式）或临时内存 facade（`--enqueue`），调用间不会共享 `PermissionService` 的会话授权，但会共享磁盘上的 `inbox/journal.jsonl`、`runs/run-1/transcript.jsonl` 与 `permissions.json`。
