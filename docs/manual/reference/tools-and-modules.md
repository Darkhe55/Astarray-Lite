# 工具、子系统模块与全部导出索引

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

本篇覆盖 `src/index.ts`（96 个 `export *` 模块、199 个运行时导出值）中除 `ProductKernel` / `LiteApplicationFacade` / GUI 适配 / 基础 Provider 以外的公开 API（后几项见 [kernel-api.md](kernel-api.md)）。

## 1. `createProductKernel` 默认注册的内置工具（17 个 + 可选 1 个）

`createProductKernel` 启动后 `kernel.registry.list()` 实测有 **17 个**工具（下面前 17 行）。若创建时传入了 `imageProvider`，额外注册 `image_edit`（共 18 个）。

默认工具**不含任何监视器工具**（尽管 `DEFAULT_TOOL_CAPABILITY` 常量里写了 `monitor_create` 等映射，代码中并不存在这些工具名的注册函数）。所有内置工具的 `inputSchema` 都有 `additionalProperties: false`（顶层额外参数会被 schema 校验拒绝）。

| 工具名 | capability | toolClass | 主要参数（* 为必填） | 关键限额、默认值与副作用 |
|---|---|---|---|---|
| `read_file` | `fs.read` | readonly | `path*` string、`offset` int>=1、`limit` int 1..2000 | 读取工作区相对路径的 UTF-8 文本，带 6 位行号输出；`offset` 默认 1，`limit` 默认 400、最大 2000 行；单文件最大 **1 MiB**；拒绝二进制（NUL/非 UTF-8）、符号链接、敏感文件与 `.astarray-lite` 状态目录 |
| `list_directory` | `fs.read` | readonly | `path` string | 列一层目录，`path` 默认 `"."`；按名称排序，最多 **1000** 条，每行前缀 `d `（目录）/`f `（文件）/`?`（其他）；拒绝敏感路径和状态目录；**注意目录内符号链接不会单独报错，只会标为 `other`（`?`）** |
| `write_file` | `fs.write` | restricted | `path*`、`content*` string、`createParents` boolean | 原子覆盖/新建文本文件，`createParents` 默认 `true`；content 最大 **1 MiB**；拒绝符号链接、敏感路径、状态目录；**覆盖已存在文件前自动备份**到 `<stateRoot>/file-backups/` 并返回 backupId（新建文件无备份） |
| `replace_in_file` | `fs.write` | restricted | `path*`、`oldText*`（minLength 1）、`newText*`、`expectedReplacements` int>=1、`replaceAll` boolean | 精确子串替换，`replaceAll` 默认 `true`（`false` 只替换第一处）；`oldText` 找不到或次数与 `expectedReplacements` 不符抛 `LITE_REPLACE_COUNT_MISMATCH`；写前经 `readTextFile` 校验 UTF-8/1 MiB 限额，写前自动 pre-image 备份，原子写盘 |
| `read_image` | `fs.read` | readonly | `path*` string | 读取图片**元数据与尺寸**（不把图片像素返回给文本上下文）：返回 `{ path, mediaType, sizeBytes, width, height, contentHash }`；最大 **10 MiB**；支持 PNG/JPEG/GIF/WebP 魔数识别（JPEG 尺寸解析不全或未知块时 width/height 为 `null`） |
| `image_edit`（可选，需 `imageProvider`） | `fs.write` | restricted | `path*`（源图）、`prompt*`、可选 `outputPath`、可选 `size`（枚举：`256x256`/`512x512`/`1024x1024`/`1536x1024`/`1024x1536`） | 调 `imageProvider.edit`（OpenAI 实现走 `/images/edits`），结果写入新文件；默认输出路径为 `` `${path}.edited.png` ``（如 `a.png.edited.png`）；源图与结果大小上限 **10 MiB**；原子 rename 写盘，但**不做 pre-image 备份**（`requiresBackup: true` 标记未接上自动备份钩子） |
| `read_document` | `fs.read` | readonly | `path*` string | 读取文档返回 JSON 字符串 `{ path, extension, sizeBytes, adapter?, text }`：①内置纯文本扩展名 `.md` `.markdown` `.txt` `.csv` `.json` `.jsonc` `.yaml` `.yml` `.log` `.html` `.css` `.ts` `.js`；②`.docx` 始终用内置 `extractDocxText`（无需 adapter，输出 `adapter: "builtin-docx"`）；③`.pdf` `.pptx` `.xlsx` `.odt` 需要注入对应扩展名的 `documentAdapter`；最大 **2 MiB**；不支持扩展名抛 `LITE_FILE_BINARY_UNSUPPORTED` |
| `write_document` | `fs.write` | restricted | `path*`、`content*` string | 只能写上述**纯文本扩展名**（**不能写 `.docx`**——`.docx` 在 converter 扩展名集合里，写它会抛 `LITE_DOCUMENT_ADAPTER_MISSING`；未列出的扩展名抛 `LITE_FILE_BINARY_UNSUPPORTED`）；最大 **2 MiB**；自动建父目录，临时文件 + rename 原子写；**不做 pre-image 备份**；也未调用 `assertNotStatePath`（只检查 `assertNotSensitivePath`） |
| `shell` | `process.shell` | restricted | `command*` string（1..8000 字符）、`workingDirectory` string、`timeoutSeconds` int 1..600、`environmentVariableNames` string[]（最多 50 个） | 在工作区内 cwd 执行非交互 shell（`shell: true`，stdin 关闭），`workingDirectory` 默认 `"."`，`timeoutSeconds` 默认 **120**、上限 600；工具 spec 外层超时 650,000 ms；stdout/stderr 各自上限 32 KiB；返回文本含 `exitCode:`/`stdout:`/`stderr:`，非零退出码时 `isError: true`；保护 `.astarray-lite` 等状态路径与敏感环境变量（规则详见 [approval-pipeline.md](../explanation/approval-pipeline.md) 第 6 节） |
| `reply_user` | `task.manage` | readonly | `text*` string（1..32768 字符）、`resolvesActiveUserMessage` boolean、`attachments` string[]（最多 20 项） | 把 Markdown 回复追加到 `ReplyStore`（transcript + model-notes journal）；`attachments` 为工作区相对文件路径列表，只记录 `{ path, sizeBytes }` 元数据且文件必须存在；`resolvesActiveUserMessage: true` 时立即解决当前活动用户消息（无活动消息时抛 `LITE_USER_MESSAGE_NOT_FOUND`），默认 `false` |
| `mark_user_message` | `task.manage` | readonly | `disposition*` 字面量 `"noise"`、`reason*` string（5..500 字符） | 把当前活动用户消息标记为 `noise` 并解决，reason 不足 5 字符抛错；需当前有 active 消息 |
| `task_read_top` | `task.manage` | readonly | `forceReplace` boolean | 调 `TaskStore.readTop(forceReplace === true)` 将队首提升为 active（已有 active 且 `forceReplace` 未开抛 `LITE_ACTIVE_TASK_PRESENT`；无 pending 抛 `LITE_TASK_QUEUE_EMPTY`）；返回精简任务 JSON `{ taskId, title, status, taskKind, revision, goalState? }` |
| `task_insert` | `task.manage` | restricted | `position*`（`top`/`bottom`/`before`/`after`）、`title*`、`objective*`、`taskId?`（此字段用于 `before`/`after` 锚点，**不是新任务的 ID**）、`constraints`、`acceptanceCriteria`、`taskKind`（`normal`/`goal`）、`parentGoalId`、`sourceMessageId`、`goal`（`{ situation*, successCriteria* }`） | 新任务 ID 由 `createTaskRecord` 自动生成 `tsk_...`（handler 不把 `record.taskId` 传给 `CreateTaskInput.taskId`——`taskId` 参数只给 `positionFrom` 当 before/after 目标用）；`position` 为 `before`/`after` 时 `taskId` 必填锚点；`taskKind: "goal"` 时 `goal.situation` 必填非空、`goal.successCriteria` 为数组（schema required）；传 `sourceMessageId` 时必须是当前活动消息 ID，成功后调用 `userTurn.recordTaskCreation`（若该步失败会回滚 removeTask） |
| `task_update` | `task.manage` | restricted | `taskId*`、`expectedRevision*` int>=1、`patch*` object | patch 可改 `title`、`objective`、`constraints`、`acceptanceCriteria`、`status`（枚举仅允许非终态 `pending`/`active`/`running`/`blocked`）、`blockedReason`（工具 schema 中只列 string，API 层 `TaskPatch` 支持传 `null` 清除）；乐观锁不符抛 `LITE_TASK_REVISION_CONFLICT` |
| `task_reorder` | `task.manage` | restricted | `taskId*`、`toIndex*` int>=0 | 调整 pending 任务顺序索引，返回序列 JSON `{ activeTaskId, pendingTaskIds, revision }` |
| `task_list` | `task.manage` | readonly | `includeCompleted` boolean | **注意：`includeCompleted` 参数被声明在 schema 中，但 handler 完全忽略它**，固定返回 `taskStore.list()` 的精简数组（即只有 active + pending 任务，不含已完成归档任务） |
| `task_complete` | `task.manage` | restricted | `summary*`（minLength 10）、`selfAssessment*`（`good`/`needs-review`/`blocked`）、`evidence` 数组（项 `{ kind: "file"\|"command"\|"url"\|"note", reference*, summary? }`）、`criteriaResults` 数组（项 `{ criterionIndex? int>=0, criterion?, result*: "met"\|"unmet"\|"skipped", evidenceRef? }`） | 完成门槛 `verifyTaskCompletion`：任务须 active/running、摘要 >=10 字符、`pendingToolCallCount` 传死为 0、无 blockedReason 且 `selfAssessment` 非 blocked、所有 `acceptanceCriteria` 都有对应 `criteriaResults`（按 `criterionIndex` 或精确 `criterion` 匹配）、`unmet` 不通过、`met` 项的 `evidenceRef` 必须在 `evidence[].reference` 中存在。通过后 `finishActive(done)` + 写任务文档 + 写 `archive/tasks/<taskId>.json`；若 `selfAssessment === "needs-review"` 自动在队首插入一个 `reviewOfTaskId` 复查任务。校验失败抛 `LITE_COMPLETION_INCOMPLETE`（B 层工具错误） |
| `mark_task_stale` | `task.manage` | restricted | `disposition*`（`"stale"` 或 `"cancelled"`）、`reason*` string（schema minLength 5） | 完成并归档当前 active 任务（状态 `stale` 或 `cancelled`，`archiveReason` 直接用 disposition 字符串，**没有用上 reason 文本**）；写任务 markdown 与 `archive/`；handler 里实际 `requiredString` 只查非空，长度约束靠 schema `minLength: 5`（由 ToolExecutor 前置校验） |

### `DEFAULT_TOOL_CAPABILITY` 回退映射

`src/permissions/capabilities.ts` 导出 `DEFAULT_TOOL_CAPABILITY` 常量。`PermissionService.resolveCapability` 优先读 `spec.capability`；只有自定义工具没写 `spec.capability` 时才查这张表：

`read_file`/`list_directory`/`monitor_list`/`monitor_read` → `fs.read`；`write_file`/`replace_in_file` → `fs.write`；`shell` → `process.shell`；`monitor_create` → `monitor.create`；`monitor_set_enabled` → `monitor.control`；`task_read_top`/`task_insert`/`task_update`/`task_reorder`/`task_list`/`task_complete`/`mark_task_stale`/`reply_user`/`mark_user_message` → `task.manage`。

`read_document`、`write_document`、`read_image`、`image_edit` 因为 `LiteToolSpec` 显式写了 `capability` 字段，所以不靠这张回退表。自定义工具没设 `capability` 且名字不在上表时，`PermissionService.evaluate` 返回 `deny`（`source: "unmapped"`）。

## 2. 工具注册与执行 API

### `LiteToolSpec`（`tools/tool-types.ts`）

继承 `LiteToolDefinition`（`name: string`、`summary: string`、`inputSchema: unknown`、可选 `category`），并增加：

| 字段 | 类型 | 说明 |
|---|---|---|
| `category` | `"basic" \| "task" \| "monitor" \| "installed"` | 默认分类提示（`LiteToolDefinition.category` 可选，`LiteToolSpec` 必填；上下文裁剪时 `installed` 优先被剔除） |
| `toolClass` | `"readonly" \| "restricted"` | 分类标签（审批矩阵实际看 `capability` 与权限配置，不直接按 `toolClass` 决定 allow/ask） |
| `isIdempotent` | boolean | 元数据标记；当前 `ToolExecutor` 与崩溃恢复逻辑**不读取**它做重放保护 |
| `requiresBackup` | boolean | 只有 `ToolExecutor` 配了 `hooks.createBackup` 时才在 handler 前触发；`ProductKernel` 未配该钩子，备份由文件工具内部自管 |
| `capability` | `LiteCapabilityId`（可选） | 权限能力归类；强烈建议显式设置 |
| `handler` | `(argumentsValue: unknown, context: { callId: string; toolName: string; signal: AbortSignal }) => Promise<{ outputText: string; isError?: boolean }>` | 执行函数；handler 内可以读 `context.signal` 响应取消 |
| `timeoutMilliseconds` | number（可选） | 该工具在 `ToolExecutor` 中的单次执行超时；省略时用 `ToolExecutorOptions.timeoutMilliseconds`（默认 30,000 ms）。优先级：spec.timeoutMilliseconds > executor 默认 |

`LiteToolExecutionResult` 字段：`{ ok: boolean, callId: string, toolName: string, outputText: string, errorCode?: string, errorMessage?: string, truncated: boolean, durationMilliseconds: number }`。`ToolExecutor` 内部在 `handler` 返回 `isError: true` 时会返回 `ok: false` 并把 `errorCode` 设为 `"LITE_TOOL_EXECUTION_FAILED"`，但**保留 handler 原始的 `outputText`**（所以 shell 非零退出的 stdout/stderr 文本能保留给模型）。

### `ToolRegistry`

方法：`register(spec): void`（工具名须匹配 `^[A-Za-z][A-Za-z0-9_.:-]{0,127}$`，重复/非法名抛 `LITE_INVALID_ARGUMENT`，`inputSchema` 非对象或 `handler` 非函数抛 `LITE_TOOL_SCHEMA_INVALID`）、`unregister(toolName): boolean`、`enable(toolName)` / `disable(toolName)`（工具须已注册否则抛 `LITE_TOOL_NOT_FOUND`）、`isEnabled(toolName): boolean`、`get(toolName): LiteToolSpec | undefined`（含 disabled）、`require(toolName): LiteToolSpec`（disabled 抛 `LITE_TOOL_DISABLED`）、`list({ includeDisabled? } = {}): readonly LiteToolSpec[]`（默认不含 disabled，按 `name` localeCompare 排序）、`getContextDefinitions(): readonly LiteToolDefinition[]`（只含 enabled，排序后转模型定义）、`getRevision(): number`（任何结构增删/启停/重复注册失败后变更 +1，初始 1）、`getDefinitionsHash(): string`（`sha256:` 前缀的 canonical JSON 哈希）。

### `ToolExecutor` 与 Schema 辅助函数

- `new ToolExecutor({ registry: ToolRegistry, hooks?: ToolExecutionHooks, timeoutMilliseconds?: number, maxOutputCharacters?: number })`：`timeoutMilliseconds`（默认 30,000）与 `maxOutputCharacters`（默认 100,000）要求正整数，否则构造抛 `LITE_INVALID_ARGUMENT`。方法 `execute(request: { callId, toolName, argumentsJson, signal? }): Promise<LiteToolExecutionResult>`。
- `ToolExecutionHooks`：`authorize?(spec, args, request)`、`requestApproval?(spec, args): Promise<boolean>`、`createBackup?(spec, args): Promise<void>`、`onAudit?(record: LiteToolAuditRecord)`（`onAudit` 无论成功失败都会在 `finish` 里尝试调用，异常被忽略；`ProductKernel` 未挂 `onAudit` 文件日志）。
- `validateToolArguments(schema, value): { valid: boolean, issues: { path, message }[] }`：内置自写的轻量 JSON Schema 校验器，支持的关键字仅限：`type`（string 或 string[]，支持 `object`/`array`/`string`/`number`/`integer`/`boolean`/`null`，schema 本身也可为布尔 `true`/`false`）、`enum`（canonical JSON 比较）、`minLength`/`maxLength`/`pattern`（字符串，正则 `u` 标志）、`minimum`/`maximum`（数值）、`items`/`minItems`/`maxItems`（数组，不支持 `uniqueItems` 校验）、`required`/`properties`/`additionalProperties`（仅认 `=== false` 拒绝未声明字段，不支持对象形式的 additionalProperties schema）。**不支持** `$ref`、`oneOf`/`anyOf`、`allOf`、`const`、`format`、`not` 等高级 JSON Schema 关键字（会被静默忽略）。因此给模型写的自定义工具 `inputSchema` 请只用上述受支持子集，否则嵌套复杂约束不会被强制执行。
- `scanToolArguments(value): void`（秘钥与路径参数扫描，失败抛 `LiteError`）、`PATH_ARGUMENT_KEYS`（`Set`：path/filePath/cwd/targetPath/sourcePath/destinationPath/root）、`sanitizeToolOutput(text, maximumCharacters): { text, truncated }`、`toContextToolDefinition(spec)`。

## 3. 权限 API（模块级补充）

`PermissionService`、`PermissionManager`、`PermissionAskStore` 和 `PermissionConfigStore` 均为公开导出，详细规则与错误码见 [approval-pipeline.md](../explanation/approval-pipeline.md) 与 [errors-and-exit-codes.md](errors-and-exit-codes.md)。这里列出方法签名速查：

| 类 | 构造选项与公开方法 |
|---|---|
| `PermissionService` | `new PermissionService(options: { filePath, backupPath, auditFilePath?, registry, scope, profile?, now?, approvalTimeoutMilliseconds?, approvalHandler?, capabilityOverrides?, sessionTtlMilliseconds? })`（注意构造参数需要显式传 `registry` 和 `filePath`/`backupPath`，普通嵌入直接用 `ProductKernel` 更省事）。方法：`load()`、`getPolicyVersion()`、`getConfigStatus()`、`getProfile()`、`setProfile(profile)`（注意：`PermissionService` 自己有 `setProfile`，只是 `ProductKernel` 接口未暴露它）、`describe()`、`evaluate({ toolName, argumentsValue, source? })`、`authorize({ toolName, argumentsValue })`、`requestApproval({ toolName, argumentsValue }): Promise<boolean>`、`listPendingApprovals()`、`queryApproval(requestId)`（`ProductKernel` 未暴露这个查询单条方法，`PermissionService` 本身有）、`decideApproval(requestId, decision, source?: "user" \| "external")`、`setToolDecision`（返回 `Promise<LitePermissionConfig>`）、`setToolArgumentRules`、`getToolExecutionHooks()`、`cancelPending()` |
| `PermissionConfigStore` | `new PermissionConfigStore({ filePath, backupPath })`：`load(): Promise<{ config: LitePermissionConfig, status: "ok"\|"missing"\|"corrupt"\|"recovered-from-backup" }>`、`save(config)`、`exists(): Promise<boolean>`；纯函数 `parsePermissionConfig`、`serializePermissionConfig` |
| `PermissionAskStore` | `new PermissionAskStore({ now?, timeoutMilliseconds? })`（默认 300s，正整数校验）：`create({ capability, toolName, safePreview, explanation })`、`get(requestId)`、`listPending()`、`resolve(requestId, decision)`、`waitForDecision(requestId, signal?)`（返回 Promise<decision>，超时/abort resolve `"deny"`） |
| 参数规则纯函数 | `normalizeWorkspaceRelativePath(value): string \| null`、`validateArgumentRule(input, spec, knownRuleIds?): LiteArgumentRule`、`matchArgumentRule(rule, args): boolean`、`evaluateArgumentRules(rules, args): { decision, ruleId } \| null`、`canonicalizeArguments(args)`、`argumentsDigest(args): string`（`sha256:...`）、`isLiteArgumentRuleOperator(v)`、`parseStoredArgumentRule(v)`；常量 `LITE_ARGUMENT_RULE_OPERATORS`、`LITE_ARGUMENT_RULE_TYPES` |
| 其他权限辅助 | `createSafePreview(toolName, args): string`、`isLiteCapabilityId(v): boolean`；常量 `LITE_CAPABILITY_IDS`（10 项：`fs.read`/`fs.write`/`fs.delete`/`process.shell`/`network.read`/`monitor.create`/`monitor.control`/`task.manage`/`tool.install`/`tool.delete`）、`USER_ONLY_CAPABILITIES`、`LITE_PROFILE_MATRIX`（完整矩阵见 [permissions-and-approvals.md](../how-to/permissions-and-approvals.md)）、`DEFAULT_TOOL_CAPABILITY` |

## 4. 任务、Goal、归档与完成校验 API

### 任务队列与存储

- `TaskSequence` 纯函数（返回**新对象**，不改原对象引用；变更使 `revision + 1`）：
  - `createEmptyTaskSequence(nowIso): LiteTaskSequence`
  - `validateTaskSequence(sequence, taskStatusById?): void`：传了 `taskStatusById` 时还会校验 active/pending ID 都在 Map 里且状态非终态
  - `activateNextTask(sequence, nowIso, isRunnable = () => true)`、`getRunnableTaskId(sequence, isRunnable): string | null`
  - `insertTask(sequence, taskId, position: TaskInsertPosition, nowIso)`、`removeTask(sequence, taskId, nowIso)`、`reorderTask(sequence, taskId, toIndex, nowIso)`、`completeActiveTask(sequence, nowIso)`、`replaceActiveTask(sequence, newTaskId, nowIso)`
  - `isTerminalTaskRecordStatus(status): status is TerminalTaskRecordStatus`
- `TaskSequenceStore`：`new TaskSequenceStore(paths: LitePaths)`；方法 `read(): Promise<LiteTaskSequence>`、`readWithSource(): Promise<{ sequence, source: "primary" | "backup" | "empty" }>`（两者皆无时返回内存默认空序列且 `source: "empty"`，不写盘）、`write(sequence): Promise<void>`（先 validate 再 `writeJsonAtomic`）、`initialize(nowIso): Promise<LiteTaskSequence>`。
- `TaskStore`：`new TaskStore({ sequenceStore?, recordsFile?, now? } = {})`；方法 `load()`、`getSequence()`、`getTask(taskId)`、`list()`（active + pending）、`insertTask(input: CreateTaskInput, position = { kind: "bottom" })`（taskId 重复抛 `LITE_INVALID_ARGUMENT` `task already exists`）、`readTop(forceReplace = false)`、`updateTask({ taskId, patch, expectedRevision })`、`reorderTask(taskId, toIndex)`、`removeTask(taskId)`（移除序列并直接从 `records` Map 删除该任务记录，永久从 `records.json` 消失）、`finishActive({ status, archiveReason, evidence? })`。
- `task-record` 纯函数：`createTaskRecord(input: CreateTaskInput)`（默认 `detailDocumentPath: "tasks/<taskId>/task.md"`）、`applyTaskPatch(record, patch, expectedRevision, nowIso)`；`TaskPatch` 支持 `title`/`objective`/`constraints`/`acceptanceCriteria`/`status`（非终态）/`blockedReason`（string 或 `null` 清除）/`goal`。

### Goal 辅助模块（纯函数，不自动被 `LiteKernelRuntime` 调用）

| 模块 | 导出函数与规则要点 |
|---|---|
| `tasks/goal-task` | `createGoalTask(input: Omit<CreateTaskInput, "taskKind" \| "goal"> & { goal: { situation, successCriteria, ... } }): LiteTaskRecord`（校验 situation/successCriteria，构造 goal 默认 `goalState: "pursuing"`、`reviewPolicy: { trigger: "manual" }`、`reviewRequested: false` 等）；`normalizeGoalFields`、`validateGoalRecord(record)`（非 goal 或无 goal 抛 `LITE_INVALID_ARGUMENT`/`LITE_GOAL_CRITERIA_REQUIRED`，situation/successCriteria 空抛对应码）；`addChildToGoal(goal, childTaskId, nowIso)`（父须为 goal，childId 非空且防重复，revision+1）；`assertChildParentLink(child, parent)`（校验 `child.parentGoalId === parent.taskId` 等，失败抛 `LITE_INVALID_ARGUMENT`）；`isGoalDue(record, { nowIso, childStatuses? }): boolean` |
| `tasks/goal-scheduler` | `isReviewRateLimited(timestampsIso, nowIso, maximumReviewsPerHour = 12): boolean`（统计 `[now - 1h, now]` 闭区间内的有效 ISO 时间数 `>=` 上限即 true）；`planGoalSchedule(input: { sequence, records: Map, nowIso, childStatuses?, reviewTimestampsIso?, maximumReviewsPerHour? }): GoalSchedulePlan`（返回 `{ runnableTaskId, dueGoalIds, skippedGoalIds, idle, rateLimited }`）；`moveGoalAfterChildren(sequence, goalId, childTaskIds, nowIso)`（goal 在 active 时抛 `LITE_INVALID_ARGUMENT`，不在 pending 抛 `LITE_TASK_NOT_FOUND`） |
| `tasks/goal-review` | `applyGoalReview({ record, hadProgress, atIso, nextReviewAtIso?, reviewTimestampsIso?, maximumReviewsPerHour? }): { record, blocked, rateLimited }`（限流命中返回原 record 且 `rateLimited: true`；否则无进展计数 +1，连续达到 3 次无进展则 `blocked: true`、`goalState: "waiting"`、`status: "blocked"`、`blockedReason: "goal made no progress across three reviews"`，否则 `goalState: "pursuing"`；`hadProgress: true` 将计数清零） |
| `facade/goal-projection` | `projectGoal(record, { childStatuses? }?): LiteGoalProjection \| null`（非 goal 返回 null；`situationSummary` 空白折叠后最长 200 字符，超出加 `...`；`pendingChildCount` 在未传 `childStatuses` 时**直接等于 `childIds.length`**）；`projectGoals(records, options?)`（过滤非 null 并按 `updatedAtIso` 降序）；`finalizeGoal({ record, outcome: "achieved" \| "abandoned", atIso, evidence? }): { record, archiveReason }`（achieved 无 evidence 抛 `LITE_GOAL_CRITERIA_MISSING`；纯函数只返回新 record，**持久化与 `archiveTask` 需调用方自行执行**——源码注释明确要求调用方落盘） |

### 任务文档、归档与完成校验

| 模块 | 导出符号与行为要点 |
|---|---|
| `tasks/completion-verifier` | `verifyTaskCompletion(input: { record, summary, evidence, criteriaResults, selfAssessment, pendingToolCallCount, followUpTask? }): CompletionVerification`（成功返回 `{ ok: true, gaps: [], reviewTask? }`，`selfAssessment === "needs-review"` 且未传 `followUpTask` 时附带 `reviewTask`；失败返回 `{ ok: false, code: "LITE_COMPLETION_INCOMPLETE", gaps }`）；`createReviewTask(record): CreateTaskInput`；类型 `CompletionGapKind`（7 种：`status`/`summary`/`criteria`/`evidence`/`unmet`/`pending-tool`/`blocked`）、`CompletionGap`、`CompletionCriterionResult`、`CompletionVerificationInput` |
| `tasks/task-document` | `resolveTaskDocumentPaths(paths: LitePaths, taskId: string): TaskDocumentPaths`（`taskId` 经 `assertSafePathSegment` 校验，返回 `tasks/<taskId>/` 目录与 `task.json`、`task.md`、`context.md` 绝对路径字段 `taskDirectory`/`taskJsonPath`/`taskMarkdownPath`/`contextMarkdownPath`）；`renderTaskMarkdown(record, options?)` 与 `renderContextMarkdown(record, options?)`；`writeTaskDocuments({ paths, record, options? }): Promise<TaskDocumentPaths>`（先 `writeJsonAtomic` 写 `task.json` 与 `.bak`，再用 `<file>.<pid>.tmp` + rename 原子写 `task.md` 与 `context.md`）。`TaskDocumentOptions` 支持 `stateRootLabel`、`sourceExcerpt`、`transcriptPath`、`transcriptLineRange`、`recalledFiles: { path, contentHash }[]`、`decisions`、`openQuestions` |
| `tasks/task-archive` | `TaskArchiveReason = "completed" \| "stale" \| "cancelled"`；`resolveTaskArchivePath(paths, taskId)` → `<archiveTasksDirectory>/<taskId>.json`；`archiveTask({ paths, record, taskMarkdown, archiveReason, archivedAtIso?, completion?, tokenUsage?, reviewChain? }): Promise<TaskArchiveRecord>`（校验 `record.status` 与 `archiveReason` 对应——completed→done、stale→stale、cancelled→cancelled，不符抛 `LITE_INVALID_ARGUMENT`；计算 `durationMilliseconds = max(0, archivedAt - createdAt)`，默认 `tokenUsage` 全 0、`reviewChain: []`，原子写 `<taskId>.json` 及 `.bak`）；`readTaskArchive(paths, taskId): Promise<TaskArchiveRecord \| null>`（带 `.bak` 回退，不存在返回 null）。`TaskArchiveRecord` 含 `taskMarkdown` 字符串快照、`completion` 快照、`tokenUsage`、`reviewChain` 等字段 |

## 5. 上下文、标识、哈希与预算 API

| 领域 | 导出符号与行为细节 |
|---|---|
| 标识符 `contracts/identifiers` | `createLiteIdentifier(prefix: "msg" \| "tsk" \| "mon" \| "trn" \| "pkg" \| "ask", nowMilliseconds = Date.now()): string`：格式 `<prefix>_<10位时间 base32><16位随机 base32>`（Crockford 字母表 `0123456789ABCDEFGHJKMNPQRSTVWXYZ`，总长 `前缀_` 后 26 字符）；`isLiteIdentifier(value, prefix?): boolean`（正则 `^<prefix>_[0-9A-HJKMNP-TV-Z]{26}$`） |
| 哈希 `context/hash` | `sha256Hex(text): string`（**纯 64 位十六进制，无 `sha256:` 前缀**）；`sha256Buffer(buffer: Buffer): string`（**带 `sha256:` 前缀**，输入是 Buffer）；`sha256Digest(text: string): string`（**带 `sha256:` 前缀**，UTF-8 字符串）；`combineHashes(hashes: readonly string[]): string`（对 `hashes.join("\n")` 计算 `sha256:` 哈希） |
| Canonical JSON | `canonicalJsonString(value): string`：对象 key 字典序排序、忽略对象属性中的 `undefined`（但数组元素若是 `undefined`/`function`/`symbol`/`bigint` 会抛 `LITE_INVALID_ARGUMENT`）、拒绝非有限数（NaN/Infinity）、非普通原型对象（如 class 实例/Map/Date——**Date 实例也不接受**，只接受 `Object.prototype` 或 `null` 原型）与循环引用；`-0` 归一为 `0` |
| 上下文组装 `context/context-assembler` | 固定 7 块 ID：`LITE_CONTEXT_BLOCK_IDS = ["system","tools","memory","task","transcript","monitor","user"]`；缓存分类 `LITE_CONTEXT_CACHE_CLASS`：system/tools/memory 为 `"stable"`、task/transcript 为 `"task"`、monitor/user 为 `"volatile"`。`assembleContext(input: LiteContextAssemblyInput): AssembledContext`（`blocks` 按上述顺序输出、空可选块省略、`prefixHash = combineHashes(blockHashes)`；校验 promptVersion/promptText 非空、toolsetRevision >=1 整数、工具名非空不重复） |
| 上下文预算 `context/token-budget` | `DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET = 64_000`；`DEFAULT_CONTEXT_BLOCK_BUDGETS = { system: 1500, tools: 8000, memory: 1000, task: 4000, transcript: 8000, monitor: 1000, user: 2000 }`；`estimateTokens(text)`（按 Unicode code point 数 / 4 向上取整的粗略估算）；`trimContext(input, options?: { totalTokenBudget?, blockBudgets?, countTokens? }): ContextTrimResult`：裁剪顺序依次为 system 超预算直接抛 `LITE_CONTEXT_BUDGET_EXCEEDED` → transcript 保留末 3 轮 → monitor 只留含 `alert\|error\|fail` 的行（没有则留末 1 行）→ task 文档压到 <=2000 字符 → memory 清空 `noteIndex` → user 文本压到 <=8000 → tools 丢弃 `category === "installed"` 的工具；若仍超 `totalTokenBudget` 再做全局压缩（transcript 留末 1 轮 → task <=1000 → user <=4000 → memory profile <=2000 并清空 noteIndex），最终仍超总预算则抛 `LITE_CONTEXT_BUDGET_EXCEEDED` |
| 上下文清单 `context/context-manifest` | `buildContextManifest({ assembled, turnId, createdAtIso, providerId, modelIdentifier, tokenBudget, countTokens, trimmedBlockIds?, originalTokenCounts? }): LiteContextManifest`（校验 `turnId` 非空、`tokenBudget` 为正整数，否则抛 `LITE_INVALID_ARGUMENT`） |
| 用量预算 `runtime/usage-budget` | `DEFAULT_LITE_USAGE_BUDGET_POLICY = { maximumInputTokens: 2_000_000, maximumOutputTokens: 500_000, maximumTotalTokens: 2_000_000, maximumRequests: 10_000 }`；`new LiteUsageBudget(policy?)`：`recordUsage(usage, requestCount = 1)`、`canMakeRequest()`、`assertCanMakeRequest()`（超预算抛 `LITE_TURN_BUDGET_EXHAUSTED`）、`getSnapshot()`、`getPolicy()`。纯记账组件，未自动接入内核 |
| 重试策略 `runtime/retry-policy` | `ProviderRetryPolicy({ maxAttempts = 3, baseDelayMilliseconds = 1000, maximumDelayMilliseconds = 8000, jitter?, sleep? })`（maxAttempts 需 >=1 整数否则抛普通 `Error`）：`decide({ attempt, code, isRetryable }): { shouldRetry, attempt, delayMilliseconds, reason }`（不可重试码或 `!isRetryable` 或 `attempt >= maxAttempts` 时 `shouldRetry: false`；否则 `base * 2^(attempt-1)` 封顶后乘 `0.8 + 0.4 * jitter()` 四舍五入）；`waitForRetry(decision)`、`getMaxAttempts()`。未接入默认 runner |

## 6. 内核循环独立组件与 `LiteKernelRuntime`

- `KernelStateMachine` / `KERNEL_TRANSITIONS` / `canTransitionKernelStatus` / `assertKernelTransition` / `isTerminalKernelStatus`：详见 [single-kernel-model-and-state-machine.md](../explanation/single-kernel-model-and-state-machine.md) 第 4 节。
- `TurnArbiter`：`decide({ hasActiveUserMessage, hasRunnableTask, isPaused, isStopping }): LiteTurnDecision`（`stopping`/`paused`/`turn-in-flight`/`no-work` 返回 idle 原因，否则返回 `{ kind: "user" }` 或 `{ kind: "task" }`）；`beginTurn()`（单飞 guard）、`endTurn()`、`hasTurnInFlight()`。
- `TaskLoop`：`new TaskLoop(arbiter = new TurnArbiter())`；`runOnce({ ...arbiterInput, runUserTurn, runTaskTurn }): Promise<LiteTurnDecision>`（一次只执行一个选中的轮次并在 `finally` 释放 single-flight）；`getArbiter()`。
- `PreemptionController`：`new PreemptionController({ maximumIncompleteTurns = 20 })`（须 >=1 整数，否则抛 `LITE_INVALID_ARGUMENT`）；`beginTaskTurn(taskId)`（已 in-flight 抛 `LITE_INTERNAL_ERROR`；已 blocked 抛 `LITE_PERMISSION_DENIED`）、`requestInterrupt()`、`beforeProviderCall()`、`afterProviderResponse(hasToolCalls)`、`afterToolBatch()`、`endTaskTurn(outcome)`（连续未完成达到上限时置 `blocked`）、`resumeTask()`（清 blocked 与计数）、`isBlocked()`、`getSnapshot()`；常量 `RESUME_PROMPT`；纯函数 `markTaskActiveAfterPreemption(record, nowIso)`（要求 record.status 为 running 或 active，否则 `LITE_INVALID_ARGUMENT`）、`appendProgressCheckpoint(record, { note, turnId, atIso })`（note trim 截断到 2000 字符，空则原样返回 record）。
- `ListenerLoop`：`new ListenerLoop(intervalMilliseconds = 3000)`（要求 >=100 整数）；`start()`、`stop()`、`wake()`、`waitForWorkOrTick(): Promise<"tick" | "wake" | "stopped">`（已有 pending wait 再调用抛 `LITE_INVALID_ARGUMENT`；未 start 直接 resolve `"stopped"`；`wake()` 在没 pending wait 时锁存 `hasLatchedWake`，下次 wait 立即以 `"wake"` 返回）、`isActive()`、`getIntervalMilliseconds()`。
- `LiteKernelRuntime`：构造 `new LiteKernelRuntime(options: LiteKernelRuntimeOptions)` 需要宿主自行组装 `paths`、`registry`、`toolExecutor`、`inbox`、`messageSlot`、`userTurn`、`provider`、`sessionId`、`projectIdentifier` 以及可选 `replyStore`/`taskStore` 等（`LiteKernelRuntimeOptions` 继承 `LiteKernelOptions` 并扩展这些字段）。实现 `LiteKernelPort` 并额外有 `runOnce(): Promise<LiteKernelTurnResult>`。日常嵌入建议直接用 `createProductKernel` 而不是手搓十几个内部依赖；它的完整状态与 prompt 组装行为见 [single-kernel-model-and-state-machine.md](../explanation/single-kernel-model-and-state-machine.md) 和 [kernel-api.md](kernel-api.md)。
- `LiteProviderRetryPolicy` / `ProviderTurnRunner`：见上文 `LiteProvider` 与 [kernel-api.md](kernel-api.md) 第 6 节。`ProviderTurnRunner` 构造 `new ProviderTurnRunner({ maxIterations = 12, maxToolCalls = 40 } = {})`（正整数校验失败抛普通 `Error`），方法 `run(input: ProviderTurnInput): Promise<ProviderTurnResult>`（返回含 `usage` 汇总、`toolCalls` 完整 `{ call, result }` 列表、`iterations` 计数）。这是独立可用的轮次循环，支持传入 `signal` 和 `shouldPreempt` 回调（内置 `LiteKernelRuntime` 实例化它时没传自定义 maxIterations/maxToolCalls）。

## 7. MCP、工具包与循环保护 API

### MCP（`mcp/mcp-client.ts`、`tools/mcp-tool-source.ts`）

- `McpClient`：`new McpClient({ transport: McpTransport, timeoutMilliseconds?: number })`（默认 `30_000` ms，正整数校验）。`McpTransport` 接口为 `{ request(payload: unknown, timeoutMilliseconds: number): Promise<unknown>, close?(): void | Promise<void> }`（库内只内置 HTTP transport，未内置 stdio transport——stdio 需要宿主自己实现 `McpTransport` 接口包装子进程 stdio JSON-RPC）。
  - 方法：`initialize()`（发送 JSON-RPC `initialize`，参数含 `protocolVersion: "2024-11-05"`、`capabilities: {}`、`clientInfo: { name: "astarray-lite", version }`，置 `initialized = true`）；`listTools()`（须先初始化，发 `tools/list` 并校验 `result.tools` 为数组）；`callTool(name, argumentsValue)`（须先初始化、name trim 非空，发 `tools/call` 并校验 `result.content` 为数组）；`close()`（调用 `transport.close?.()`）。
  - 错误规则：协议字段/响应 id 不匹配/远端 JSON-RPC `error`/未初始化均抛 `LITE_MCP_PROTOCOL_ERROR`；超时抛 `LITE_MCP_TIMEOUT`；transport reject（非 LiteError）抛 `LITE_MCP_DISCONNECTED`。
- `HttpMcpTransport`：`new HttpMcpTransport({ url: string, headers?: Record<string, string> })`；`request(payload, timeoutMilliseconds)` 用 `fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload), signal })` 发 POST，非 ok HTTP 状态抛 `LITE_MCP_DISCONNECTED`（`message` 为 `MCP HTTP status <code>`）。注意它**只支持返回单个 JSON 对象**的普通 HTTP 响应，不支持 MCP 的 SSE 流式响应解析（`await response.json()` 遇到 SSE 流会解析失败）。
- `McpToolSource` 与桥接函数：
  - `new McpToolSource({ client: McpClient, serverName: string, capability?: LiteCapabilityId })`：`discover(): Promise<LiteToolSpec[]>`（首次自动 `client.initialize()` 后 `listTools`；工具名固定映射为 `mcp__<sanitizedServer>__<sanitizedTool>`，非 `[A-Za-z0-9_.:-]` 字符替换为 `_`，空串回退 `"tool"`；同一批次重名抛 `LITE_INVALID_ARGUMENT`；`inputSchema` 缺省用 `{ type: "object" }`；`category: "installed"`）；`registerInto(registry: ToolRegistry): Promise<LiteToolSpec[]>`（发现后逐个 `registry.register`——**如果注册到一半遇到与现有工具重名，`ToolRegistry.register` 会抛 `LITE_INVALID_ARGUMENT`，已经注册的前几个工具不会自动回滚**，重试前先清理）。
  - `mapMcpCapability(descriptor, explicit?)`：显式 `capability` 优先；否则 `annotations.readOnlyHint === true` → `"fs.read"`，其余一律 → `"process.shell"`。
  - `mcpToolName(serverName, toolName)`：返回 `mcp__...__...` 名称。
  - 生成的 `LiteToolSpec`：`toolClass` 为 `readonly`（readOnlyHint true）或 `restricted`；`isIdempotent` 取 `idempotentHint ?? isReadOnly`；`requiresBackup = (destructiveHint === true)`；执行结果把远端 `content` 数组每项的 `entry.text ?? \`[${entry.type}]\`` 用 `\n` 拼接，空结果返回 `"(empty MCP result)"`；若远端 `isError === true` 则工具结果 `isError: true`（最终经 ToolExecutor 记为 `LITE_TOOL_EXECUTION_FAILED` 但保留输出文本）。

### 工具包（`tools/tool-package-service.ts`）

`ToolPackageService` 管理工具包的清单、哈希、安装文件与启停状态，**不负责把安装文件加载成可执行代码**：`getEnabledToolDefinitions()` 只返回 manifest 里声明的 `{ name, summary, inputSchema, category: "installed" }` 定义描述。要让它们真正可执行，宿主仍需给 `ToolRegistry` 注册对应的 handler。

- 构造：`new ToolPackageService({ paths: LitePaths, now?, maximumFiles?: number（默认 500）, maximumTotalBytes?: number（默认 20 * 1024 * 1024） })`。
- 方法：
  - `preview({ manifestJson: string, files: ReadonlyMap<string, Buffer> }): ToolPackagePreview`：校验 manifest 结构、计算 `packageHash` 比对、逐个核对文件集合/字节数/`sha256Buffer`、检查文件数和总字节上限；返回 `{ manifest, capabilities, warnings, fileCount, totalBytes, requiresAllowOnce: true }`（若工具声明了 `tool.install` 或 `tool.delete` 能力会在 `warnings` 加提示）。
  - `install({ manifestJson, files, approval: "allow-once" | "deny" }): Promise<InstalledToolPackage>`：强制要求 `approval === "allow-once"` 否则抛 `LITE_TOOL_PACKAGE_INSTALL_DENIED`；写入 `<stateRoot>/tool-packages/<packageId>/<version>/` 下的 `manifest.json`、各 `files/...` 文件和 `install.json`，初始 **`isEnabled: false`（安装后默认是禁用状态，需要再 `setEnabled`）**；自增 `lifecycle.json` revision。
  - `listInstalled(): Promise<readonly InstalledToolPackage[]>`（按 `packageId@version` 排序）、`setEnabled(packageId, version, isEnabled)`、`delete(packageId, version, { backup = true } = {})`（内置包 `isBuiltIn: true` 不可删；默认先备份整个目录到 `<stateRoot>/backups/tool-packages/<packageId>/<version>-<timestamp>/`，然后删原目录）。
  - `getToolsetRevision(): Promise<number>`（读 `tool-packages/lifecycle.json`，无文件默认 `1`）、`getEnabledToolDefinitions()`（已启用包间若出现重复 `tool.name` 抛 `LITE_TOOL_PACKAGE_INVALID`）。
- 模块函数：`validateArchivePath(entryPath): void`（相对路径、禁 `..` 逃逸与盘符/UNC）、`computeToolPackageHash(manifestWithoutHash): string`（`sha256:` canonical JSON）、`parseToolPackageManifest(json: string): ToolPackageManifest`。
- `ToolPackageManifest` 字段：`schemaVersion: 1`、`packageId`、`version`、`name`、`description`（string，缺省补 `""`）、`tools: { name, summary, capability, inputSchema }[]`（非空数组）、`files: { path, sha256, sizeBytes }[]`、`packageHash`（`sha256:<64位小写hex>`）、可选 `isBuiltIn?: boolean`。

### 循环保护（`tools/loop-guard.ts`）

`new LoopGuard({ repeatThreshold = 3, maximumHistory = 100 } = {})`（`repeatThreshold` 要求 >=2 整数否则抛普通 `Error`）。方法：`record(toolName, argumentsValue): LoopGuardAction`（记录一条调用签名哈希到历史，历史超 `maximumHistory` 淘汰最旧项；当前签名在历史中出现次数 `>= repeatThreshold` 返回 `"pause"`，最近 3 条构成 A→B→A 且 A≠B 返回 `"cycle"`，否则返回 `"continue"`）、`getHistory(): readonly LoopGuardHistoryEntry[]`、`reset(): void`（清空历史）。它**未接入 `ToolExecutor`**，宿主需要自己调用并决定如何响应 `pause`/`cycle`。

## 8. 监视器（Monitors）API

监视器是独立子系统（支持类型常量与限制如下），`createProductKernel` **不会自动注册监视器、不会自动定时采样，也没有把监视器工具暴露给模型**。嵌入宿主需自行实例化并驱动：

- 常量与类型：`MAXIMUM_MONITOR_DEFINITIONS = 24`、`MAXIMUM_ENABLED_MONITORS = 12`；`LiteMonitorKind` 为 `"command" | "file" | "http" | "process" | "system"`。
- `LiteMonitorSpec` 结构要点：`schemaVersion: 1`、`monitorId`（默认 `mon_...` ULID）、`revision`、`name`（唯一）、`kind`、`isEnabled`（`createMonitorSpec` 默认 `false`）、`intervalSeconds`（默认 `60`，合法范围 **3..3600** 整数）、`timeoutSeconds`（默认 `10`，合法范围 **1..300** 整数）、`config`（联合类型）、`projection`（`{ label: 非空 string, maximumCharacters: 1..2000 整数 }`，默认 `{ label: input.name, maximumCharacters: 200 }`）、可选 `alert`、`createdAtIso`/`updatedAtIso`、可选 `permissionGrantId`。注意 `MonitorRegistry` 持久化的定义文件版本号是**文件级 `revision`**，每个 spec 还有自己的 `revision`（初始 1）。
- 5 种 `LiteMonitorConfig`：
  - `command`：`{ kind: "command", command, workingDirectory, environmentVariableNames: string[] }`
  - `file`：`{ kind: "file", relativePath, watch: "mtime" | "size" | "content-hash" | "regex", pattern? }`（`watch: "regex"` 时 `pattern` 必填非空且能编译为正则）
  - `http`：`{ kind: "http", url: "http:" 或 "https:" 地址, method: "GET" | "HEAD", expectedStatus?（100..599 整数） }`
  - `process`：`{ kind: "process", pid?（>=1 整数）, port?（1..65535 整数）, host? }`（`pid` 和 `port` 至少有一个有效；两者都给时执行器探测语义见 `executeMonitor`）
  - `system`：`{ kind: "system", metric: "queue-depth" | "token-usage" | "active-task-age" }`
- `LiteMonitorAlert`：`kind` 为 `"regex" | "contains" | "threshold" | "exit-code"`；`regex`/`contains` 要求 `pattern` 非空（`regex` 须能编译），`threshold` 要求有限数 `threshold` 与 `comparison`（`gt`/`lt`/`eq`）。

三个核心类/函数及调度器：

| 导出 | 用法与限制 |
|---|---|
| `validateMonitorSpec(spec)` / `createMonitorSpec(input: CreateMonitorInput)` | 纯函数校验 / 构造初始 spec（`isEnabled` 默认 `false`，`revision: 1`） |
| `MonitorRegistry` | `new MonitorRegistry({ paths: LitePaths, now? })`。方法：`load()`（读 `monitors/definitions.json` 及 `.bak`，不存在视为空列表不报错）、`list()`（按 `name` 排序返回）、`get(monitorId)`、`getRevision()`、`create(input)`（超 24/12 上限抛 `LITE_MONITOR_LIMIT_EXCEEDED`，name 重复或字段非法抛 `LITE_INVALID_ARGUMENT`）、`setEnabled(monitorId, isEnabled)`、`update(monitorId, patch: { name?, intervalSeconds?, timeoutSeconds?, projection?, alert?, expectedRevision? })`（`expectedRevision` 不匹配抛 `LITE_TASK_REVISION_CONFLICT`）、`remove(monitorId)`。每次变更原子写文件并递增文件 `revision` 与对应 spec `revision` |
| `MonitorScheduler` | `new MonitorScheduler({ maxConcurrent?: number（默认 2，正整数）, now?, jitterMilliseconds?（默认 0）, maximumBackoffSeconds?（默认 600）, alertDeduplicationMilliseconds?（默认 5 分钟） } = {})`。方法：`sync(definitions)`（增删新定义状态、清理不存在项；新加入定义 `nextDueAt` 默认立即可运行 `now`）、`getDueMonitors(definitions, nowIso?): LiteMonitorSpec[]`（只挑 `isEnabled`、非 in-flight、已到期的项，按到期时间排序并受剩余并发容量截断）、`beginSample(monitorId): boolean`（占位 in-flight 标记）、`completeSample(monitorId, { ok, atIso?, intervalSeconds }): MonitorScheduleState`（失败时 `consecutiveFailures` 递增封顶 3，`multiplier = ok ? 1 : 2 ** consecutiveFailures` 做指数退避，间隔封顶 `maximumBackoffSeconds` 再加非负 jitter；未调 `sync` 注册的 ID 抛 `LITE_MONITOR_NOT_FOUND`）、`markAlert(monitorId, fingerprint, atIso?): boolean`（同 monitor 同 fingerprint 在去重窗口内重复告警返回 `false`，否则记指纹返回 `true`）、`getState(monitorId)`、`getInFlightCount()`。**它是确定性状态机，本身不带 setInterval 后台计时器**，宿主需要自己定时调用 `getDueMonitors` → `beginSample` → `executeMonitor` → `completeSample` |
| `executeMonitor` / `isPrivateHttpTarget` | `executeMonitor(spec, dependencies: { workspaceRoot, shellRunner?, httpProbe?, processProbe?, systemMetrics?, now? }, signal?): Promise<LiteMonitorSample>`：返回样本 `{ schemaVersion: 1, monitorId, sampledAtIso, ok, value（<=1000 字符截断）, numericValue?, errorCode?, durationMilliseconds }`。`command` 跑 shell（受 shell 环境白名单约束）、`file` 检查相对路径文件（1 MiB 上限，校验敏感文件）、`http` 默认 probe 拦截私网/环回地址（`LITE_MONITOR_SSRF_BLOCKED`）且 `redirect: "manual"` 不跟随跳转、`process` 默认用 `process.kill(pid, 0)` 与 `net.connect`（1 秒超时）探测、`system` 默认 `systemMetrics.getMetric` 返回 `undefined`（**未注入自定义 `systemMetrics` 时默认实现拿不到内核队列/token 指标**，宿主必须自己注入 `SystemMetricsProvider` 才有真实值）。`isPrivateHttpTarget(url: URL): boolean` 判断 hostname 是否私网 |

`monitors/monitor-projection` 导出 `projectMonitors(entries: readonly MonitorProjectionEntry[], options: MonitorProjectionOptions = {}): string`：只保留 `entry.spec.isEnabled` 的项，按 `projection.label` 排序，每行格式 `<label>: <sample.value>`（无 sample 时为 `<label>: unavailable`；`sample.ok === false` 时行前加 `[ALERT] `）；行数默认上限 12（超出追加 `\n[truncated: more monitors]`），总字符默认上限 1000（超出截断加 `\n[truncated]`）。配套类型 `MonitorProjectionSample`（`{ ok, value, sampledAtIso }`）、`MonitorProjectionEntry`（`{ spec, sample? }`）、`MonitorProjectionOptions`（`{ maximumLines?, maximumCharacters? }`）。

## 9. 文件/安全/观测/更新检查辅助 API

| 领域 | 导出与关键行为 |
|---|---|
| 路径安全 `tools/builtin/path-safety` | `isSensitiveFilePath(path): boolean`、`isSensitiveFilePath` 常量规则、`resolveWorkspacePath({ workspaceRoot, relativePath }): Promise<string>`（async，realpath 祖先校验）、`assertNotSensitivePath(path): void`、`assertNotStatePath(absPath, stateRoot): void` |
| 文件备份 `tools/builtin/backup-store` | `new FileBackupStore({ stateRoot, now?, maximumBytes?（默认 16 MiB） })`：备份根固定为 `<stateRoot>/file-backups`；`backupExistingFile({ absolutePath, relativePath }): Promise<FileBackupRecord \| null>`（目标 ENOENT 返回 `null`）、`listBackups(limit = 100)`、`restoreBackup({ backupId, workspaceRoot }): Promise<FileBackupRecord>`（还原前会再备份当前文件，校验 sha256） |
| 工具注册函数 | `registerFileTools(registry, { workspaceRoot, stateRoot, maximumReadBytes?, maximumWriteBytes?, now? })`、`registerImageTools(registry, { workspaceRoot, maximumBytes?（默认 10 MiB） })`、`registerDocumentTools(registry, { workspaceRoot, maximumBytes?（默认 2 MiB）, adapter? })`、`registerImageEditTool(registry, { workspaceRoot, imageProvider, maximumBytes? })`、`registerShellTool(registry, { workspaceRoot, runner?, environmentSource?, maximumTimeoutSeconds?（默认 600） })`、`registerReplyTools(registry, { workspaceRoot, replyStore, messageSlot })`、`registerTaskTools(registry, { paths, taskStore, userTurn?, now? })`：都会往传入的 `ToolRegistry` 注册各自固定工具（重复调用同一 registry 会因重名抛 `LITE_INVALID_ARGUMENT`） |
| 文档转换 | `extractDocxText(buffer: Buffer): string`（从 docx zip 中提取 `word/document.xml` 正文文本，结构损坏抛 `LITE_FILE_BINARY_UNSUPPORTED`）；`CommandDocumentAdapter`（构造 `{ readers: Record<扩展名含点如 ".pdf", { command, args: string[] }>, timeoutMilliseconds?（默认 30s） }`，`extensions` 为 `Object.keys(readers)`；`read({ absolutePath, extension }): Promise<string>` 用 `execFile` 无 shell 执行，`args` 中 `" {input}"`——精确字符串 `"{input}"`——会被替换为绝对路径，`maxBuffer` 8 MiB，失败/超时统一抛 `LITE_DOCUMENT_ADAPTER_MISSING`）。也可自己实现 `DocumentAdapter`（`{ extensions: string[], read({ absolutePath, extension }): Promise<string> }`）接口 |
| 图片工具辅助 | `detectImageType(buffer): string \| null`、`readImageDimensions(buffer, mediaType): { width, height }`；`shell-policy` 函数 `assertShellCommandAllowed`、`normalizeShellCommandForAudit(command)`（空白折叠 + 超 500 字符截断加 `[truncated]`）、`buildShellEnvironment`；`shell-tool` 导出 `NodeShellProcessRunner`（实现 `ShellProcessRunner`） |
| Shell 执行器接口 | `ShellProcessRunner` 接口 `{ run(request: { command, cwd, environment: Record<string,string>, timeoutMilliseconds, signal }): Promise<{ stdout, stderr, exitCode, timedOut, wasAborted }> }`。宿主注入自定义 `shellRunner` 给 `createProductKernel` 时可以实现沙箱容器内执行；`shell` 工具 spec 的超时上限 `maximumTimeoutSeconds` 由 `registerShellTool` 选项控制，但 `createProductKernel` 固定不传该选项（默认 600s） |
| Prompt 注入与消息槽 | `scanForPromptInjection(text): { suspect, matches }`、`appendSecurityEvent(journalFile, event: { schemaVersion: 1, kind: "prompt-injection-suspect", atIso, source, matches, excerpt }): Promise<void>`、`scanSecurityJournal(journalFile)`；`MessageSlot`（包装 `UserInbox`：`admitNext`/`getActive`/`resolveActive`/`markNoise`）、`UserTurnController`（方法 `admitNext`/`getActive`/`recordReply`/`recordNoise`（reason >=5 字符）/`recordTaskCreation`/`hasRecordedActions`/`finalize`/`reset`）、`ReplyStore`（构造 `{ paths, runId, now? }`，`appendReply`/`readReplies`/`getRunDirectory`） |
| 脱敏 `observability/redaction` | `redactText(text): string`：秘钥正则（ghp_/AKIA/sk-/xox/PEM 头）替换为 `[REDACTED]`，Windows/UNC 绝对路径与 `/home`、`/Users`、`/var`、`/tmp`、`/opt` 开头的 POSIX 绝对路径替换为 `[PATH]`；`redactValue(value, key?): unknown`：递归遍历对象，**只要键名命中** `/(?:key\|token\|secret\|password\|passwd\|credential\|authorization\|cookie)/iu`（如 `tokenCount`、`monkey`、`keyboard` 这类含 `key`/`token` 子串的普通键名也会误伤被替换成 `"[REDACTED]"`）直接整体替换为 `"[REDACTED]"`，其余字符串走 `redactText`。因此 `DiagnosticBundle` 经 `redactValue` 处理时若指标键名里包含 `key`/`token` 等子串会被脱敏掉（例如 `tasks.token...` gauge 名） |
| 指标 `observability/metrics` | `new LiteMetrics()`：`increment(name, amount = 1)`、`setGauge(name, value)`、`observe(name, value)`（三个写入方法要求数值 finite 否则抛 `LITE_INVALID_ARGUMENT`）、`snapshot(): { counters, gauges, histograms: Record<string, { count, sum, minimum, maximum, average }> }`（键按字典序排序，histogram `average = count === 0 ? null : sum/count`）、`reset()` |
| 事件日志与诊断包 | `EventJournal`：`new EventJournal(filePath)`，`append(event)`（先 `redactValue` 再写 JSONL journal）和 `readAll<T>()`。`buildDiagnosticBundle({ generatedAtIso?, packageVersion, kernelStatus, sessionId?, projectIdentifier?, metrics, recentEvents? }): DiagnosticBundle`（保留末 50 条事件并整体 `redactValue`）；`writeDiagnosticBundle(filePath, bundle)`（`writeJsonAtomic` 到 filePath 和 `.bak`） |
| 更新检查 `product/update-check` | `compareVersions(left, right): number`（支持 `x.y.z` 与 `-prerelease` 后缀的 semver-like，格式不符抛 `LITE_INVALID_ARGUMENT`）；`parseUpdateManifest(value)` 与 `verifyUpdateManifest(manifest, publicKeyPem): boolean`（Ed25519/Node `crypto.verify(null, JSON payload, publicKey, base64 sig)` 签名验证，payload 是 `{ schemaVersion, version, channel, url, sha256 }` 的紧凑 JSON.stringify）；`checkForUpdate({ currentVersion, manifestUrl, publicKeyPem, fetchImpl?, channel? })`（所有 URL 强制 `https://`；若传入 `channel` 且与 manifest.channel 不一致，返回 `{ status: "up-to-date", currentVersion }`）；`downloadUpdate({ manifest, directory, fetchImpl? }): Promise<string>`（强制 https、校验下载字节 `sha256Buffer` 等于 `manifest.sha256`，用文件名临时 `.download` 写盘后 rename，返回保存路径） |

## 10. 22 个内置模型供应商预设（`LITE_PROVIDER_PRESETS`）

这些预设只是给 UI/宿主下拉列表用的静态数据（字段：`id`、`name`、`baseUrl`、`model`、`docsUrl`、`keyUrl`、`requiresKey`），**CLI 没有 `--preset` 参数**，也不会自动按 `id` 应用它们。CLI 直连模式需要手动把 `baseUrl` 和 `model` 填进 `ASTRARRAY_LITE_BASE_URL` / `ASTRARRAY_LITE_MODEL`（或用 `--config` 填 `provider.baseUrl` / `modelIdentifier`）。Gemini 预设走的是 **Google 官方提供的 OpenAI 兼容端点**，不是 Gemini 原生 `generateContent` 格式。

| `id` | `name` | `baseUrl` | 预设 `model` | `requiresKey` | `keyUrl` |
|---|---|---|---|---|---|
| `xfyun` | 讯飞星辰 Spark | `https://maas-api.cn-huabei-1.xf-yun.com/v2` | `spark-x2.6` | `true` | `https://console.xfyun.cn/` |
| `openai` | OpenAI | `https://api.openai.com/v1` | `gpt-4.1-mini` | `true` | `https://platform.openai.com/api-keys` |
| `deepseek` | DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` | `true` | `https://platform.deepseek.com/api_keys` |
| `moonshot` | Moonshot / Kimi | `https://api.moonshot.cn/v1` | `kimi-k2-0711-preview` | `true` | `https://platform.moonshot.cn/console/api-keys` |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4.5` | `true` | `https://open.bigmodel.cn/usercenter/apikeys` |
| `dashscope` | 阿里云百炼 / Qwen | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` | `true` | `https://bailian.console.aliyun.com/` |
| `siliconflow` | 硅基流动 SiliconFlow | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` | `true` | `https://cloud.siliconflow.cn/account/ak` |
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4.1-mini` | `true` | `https://openrouter.ai/keys` |
| `groq` | Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | `true` | `https://console.groq.com/docs`（preset 中的 keyUrl 写的就是 docs 链接） |
| `mistral` | Mistral AI | `https://api.mistral.ai/v1` | `mistral-large-latest` | `true` | `https://console.mistral.ai/api-keys/` |
| `xai` | xAI Grok | `https://api.x.ai/v1` | `grok-3-mini` | `true` | `https://console.x.ai/` |
| `together` | Together AI | `https://api.together.xyz/v1` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | `true` | `https://api.together.xyz/settings/api-keys` |
| `gemini` | Google Gemini (OpenAI 兼容) | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.0-flash` | `true` | `https://aistudio.google.com/app/apikey` |
| `volcengine` | 火山方舟 / 豆包 | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-seed-1-6-250615` | `true` | `https://console.volcengine.com/ark` |
| `qianfan` | 百度千帆 | `https://qianfan.baidubce.com/v2` | `ernie-4.5-turbo-128k` | `true` | `https://console.bce.baidu.com/iam/#/iam/apikey/list` |
| `minimax` | MiniMax | `https://api.minimax.chat/v1` | `MiniMax-Text-01` | `true` | `https://platform.minimaxi.com/user-center/basic-information/interface-key` |
| `hunyuan` | 腾讯混元 | `https://api.hunyuan.cloud.tencent.com/v1` | `hunyuan-turbos-latest` | `true` | `https://console.cloud.tencent.com/hunyuan/api-key` |
| `stepfun` | 阶跃星辰 StepFun | `https://api.stepfun.com/v1` | `step-2-16k` | `true` | `https://platform.stepfun.com/interface-key` |
| `baichuan` | 百川智能 | `https://api.baichuan-ai.com/v1` | `Baichuan4` | `true` | `https://platform.baichuan-ai.com/console/apikey` |
| `ollama` | Ollama（本机） | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | `false` | `https://ollama.com/download` |
| `lmstudio` | LM Studio（本机） | `http://127.0.0.1:1234/v1` | `local-model` | `false` | `https://lmstudio.ai/` |
| `custom` | 自定义供应商 | `""` | `""` | `true` | `""` |

> 注意：预设中的 `model` 字段只是写死在源码里的默认字符串（例如 Gemini 写的是 `gemini-2.0-flash`），不代表服务商当前仍向你的账号提供该模型名；遇到模型不存在错误时以服务商控制台可用模型列表为准调整 `modelIdentifier`。Anthropic **不在** 22 个预设内（代码全文无 Anthropic Messages API 支持）。

## 11. 全部 96 个导出模块索引（`src/index.ts` 实际 `export *` 全量）

下表由脚本解析 `src/index.ts` 与每个被导出 TypeScript 模块的 AST 生成并核对：

- **运行时导出**：能从 `import * as m from "astarray-lite"` 取到的值（函数、类、常量），全包合计 **199 个**（与运行时 `Object.keys` 数量一致）。
- **类型导出**：`interface` / `type`（含模块内 `export type { ... }` 重导出，故原始计数略高于去重后的类型数；其中 `LitePermissionToolConfig` 在 `permission-config-store` 和 `permission-service` 各导出一次，类型相同）。
- **角色列**说明：按**运行时静态 import 图**统计（忽略纯 `import type`）。“ProductKernel 运行时链路”表示该模块的某个运行时代码被 `ProductKernel` 加载链路静态依赖（模块里其他类如 `KernelStateMachine` 本身仍需宿主自己实例化）；“createLiteApplication 门面运行时链路”表示仅属于轻量内存门面链路；“独立导出模块”表示包根导出了它们，但默认 `ProductKernel` 运行时不会替你实例化/驱动（`OpenAiCompatibleProvider`、配置文件工具、`ProductGuiAdapter` 等都属于由宿主传入或组合的正常入口）。

| 模块（相对 `src/`，导入时统一从包根 `astarray-lite` 引） | 运行时导出（199 项） | 类型导出 | 角色 |
|---|---|---|---|
| `contracts/package-version` | `LITE_PACKAGE_NAME`、`LITE_PACKAGE_VERSION` | — | ProductKernel 运行时链路 |
| `contracts/capabilities` | `LITE_CONTRACT_VERSION`、`LITE_CAPABILITIES`、`describeLiteCapabilities` | `LiteCapabilitySupports`、`LiteCapabilityDescriptor` | createLiteApplication 门面运行时链路 |
| `contracts/errors` | `LITE_ERROR_CODES`、`LiteError`、`isLiteError`、`toLiteError` | `LiteErrorCode`、`LiteErrorDetails` | ProductKernel 运行时链路 |
| `contracts/events` | `isLiteEvent` | `LiteKernelStatus`、`LiteTurnKind`、`LiteTurnOutcome`、`LiteTokenUsage`、`LiteEvent`、`LiteEventListener`、`LiteEventSubscription` | 独立导出模块（宿主组合或直接使用） |
| `contracts/facade` | — | `LiteTaskStatus`、`LiteTaskResult`、`LiteSubmitTaskInput`、`LiteApplicationOptions`、`LiteApplicationFacade`、`LiteApplicationFactory` | 独立导出模块（宿主组合或直接使用） |
| `contracts/identifiers` | `createLiteIdentifier`、`isLiteIdentifier` | `LiteIdentifierPrefix` | ProductKernel 运行时链路 |
| `facade/goal-projection` | `projectGoal`、`projectGoals`、`finalizeGoal` | `LiteGoalProjection`、`GoalTerminalOutcome`、`FinalizedGoal` | ProductKernel 运行时链路 |
| `facade/lite-application-facade` | `createLiteFacadeApplication` | — | createLiteApplication 门面运行时链路 |
| `facade/gui-projection` | `projectGuiTasks`、`projectGuiState` | `GuiTaskRow`、`GuiStateProjection` | 独立导出模块（宿主组合或直接使用） |
| `facade/history-projection` | `projectGuiHistory` | `GuiHistoryMessage` | 独立导出模块（宿主组合或直接使用） |
| `contracts/kernel-port` | — | `LiteAttachment`、`LiteUserMessageInput`、`LiteUserMessageReceipt`、`LiteKernelSnapshot`、`LiteKernelOptions`、`LiteKernelPort` | 独立导出模块（宿主组合或直接使用） |
| `application/lite-application` | `createLiteApplication` | — | 独立导出模块（宿主组合或直接使用） |
| `application/options` | `validateLiteApplicationOptions` | — | createLiteApplication 门面运行时链路 |
| `cli/lite-command` | `runLiteCommand`、`runCommand` | `CliResult`、`LiteCommandOptions` | 独立导出模块（宿主组合或直接使用） |
| `product/product-kernel` | `createProductKernel` | `LiteApprovalDecision`、`ProductApprovalRequest`、`ProductKernelOptions`、`ProductKernel` | ProductKernel 运行时链路 |
| `product/credential-store` | `InMemoryCredentialStore`、`EnvironmentCredentialStore`、`createProviderFromCredential` | `CredentialStore`、`CredentialProviderConfig` | 独立导出模块（宿主组合或直接使用） |
| `product/windows-credential-store` | `WindowsDpapiCredentialStore` | `WindowsCredentialStoreOptions` | 独立导出模块（宿主组合或直接使用） |
| `product/config` | `parseProductConfig`、`loadProductConfig`、`saveProductConfig`、`createProductKernelFromConfig` | `ProductProviderConfig`、`ProductImageConfig`、`ProductConfigV1` | 独立导出模块（宿主组合或直接使用） |
| `product/provider-presets` | `LITE_PROVIDER_PRESETS` | `LiteProviderPreset` | 独立导出模块（宿主组合或直接使用） |
| `product/approval-broker` | `ApprovalBroker` | `PendingApproval` | 独立导出模块（宿主组合或直接使用） |
| `product/gui-adapter` | `ProductGuiAdapter` | `GuiTaskInput`、`GuiTaskResult`、`ProductCapabilities`、`ProductGuiPort` | 独立导出模块（宿主组合或直接使用） |
| `product/update-check` | `compareVersions`、`verifyUpdateManifest`、`parseUpdateManifest`、`checkForUpdate`、`downloadUpdate` | `UpdateChannel`、`UpdateManifest`、`UpdateFetchResponse`、`UpdateFetch`、`UpdateDownloadResponse`、`UpdateDownloadFetch`、`UpdateCheckResult` | 独立导出模块（宿主组合或直接使用） |
| `context/canonical-json` | `canonicalJsonString` | — | ProductKernel 运行时链路 |
| `context/context-assembler` | `LITE_CONTEXT_BLOCK_IDS`、`LITE_CONTEXT_CACHE_CLASS`、`assembleContext` | `LiteContextBlockId`、`LiteContextCacheClass`、`LiteToolDefinition`、`LiteMemoryBlockInput`、`LiteTaskContextInput`、`LiteTranscriptTurn`、`LiteMonitorProjectionInput`、`LiteUserContextInput`、`LiteContextAssemblyInput`、`AssembledContextBlock`、`AssembledContext` | ProductKernel 运行时链路 |
| `context/context-manifest` | `buildContextManifest` | `LiteContextManifestBlock`、`LiteContextManifest` | 独立导出模块（宿主组合或直接使用） |
| `context/hash` | `sha256Hex`、`sha256Buffer`、`sha256Digest`、`combineHashes` | — | ProductKernel 运行时链路 |
| `context/token-budget` | `DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET`、`DEFAULT_CONTEXT_BLOCK_BUDGETS`、`estimateTokens`、`trimContext` | `LiteContextBlockBudgets`、`ContextTrimStep`、`ContextTrimResult` | ProductKernel 运行时链路 |
| `persistence/journal` | `LiteJournal` | — | ProductKernel 运行时链路 |
| `persistence/lite-paths` | `resolveLitePaths`、`assertSafePathSegment` | `LitePaths`、`ResolveLitePathsInput` | ProductKernel 运行时链路 |
| `persistence/lock` | `LiteLock` | `LiteLockRecord`、`LiteLockAcquireResult`、`LiteLockOptions` | ProductKernel 运行时链路 |
| `persistence/recovery` | `recoverLiteState` | `LitePersistedState`、`RecoveryAction`、`RecoveryReport` | ProductKernel 运行时链路 |
| `persistence/state-store` | `readJsonWithBackup`、`writeJsonAtomic` | `JsonReadSource`、`JsonReadResult`、`WriteJsonAtomicOptions` | ProductKernel 运行时链路 |
| `kernel/state-machine` | `KERNEL_TRANSITIONS`、`isTerminalKernelStatus`、`canTransitionKernelStatus`、`assertKernelTransition`、`KernelStateMachine` | — | ProductKernel 运行时链路 |
| `kernel/listener-loop` | `ListenerLoop` | `ListenerWakeReason` | ProductKernel 运行时链路 |
| `kernel/task-loop` | `TaskLoop` | `TaskLoopRunInput` | 独立导出模块（宿主组合或直接使用） |
| `kernel/turn-arbiter` | `TurnArbiter` | `LiteTurnDecision`、`TurnArbiterInput` | 独立导出模块（宿主组合或直接使用） |
| `kernel/preemption` | `RESUME_PROMPT`、`PreemptionController`、`markTaskActiveAfterPreemption`、`appendProgressCheckpoint` | `PreemptionPhase`、`PreemptionDecision`、`TaskTurnOutcome`、`PreemptionSnapshot` | 独立导出模块（宿主组合或直接使用） |
| `kernel/lite-kernel` | `LiteKernelRuntime` | `LiteKernelRuntimeOptions`、`LiteKernelToolCall`、`LiteKernelTurnResult` | ProductKernel 运行时链路 |
| `runtime/fake-provider` | `FakeProvider` | — | 独立导出模块（宿主组合或直接使用） |
| `runtime/provider` | — | `LiteProviderImagePart`、`LiteProviderTextPart`、`LiteProviderContentPart`、`LiteProviderMessage`、`LiteToolCall`、`LiteProviderRequest`、`LiteProviderResponse`、`LiteProvider` | 独立导出模块（宿主组合或直接使用） |
| `runtime/provider-turn-runner` | `ProviderTurnRunner` | `LiteToolCallResult`、`LiteToolExecutor`、`ProviderTurnInput`、`LiteToolCallRecord`、`ProviderTurnOutcome`、`ProviderTurnResult` | ProductKernel 运行时链路 |
| `runtime/openai-provider` | `OpenAiCompatibleProvider` | `ProviderFetchResponse`、`ProviderFetch`、`OpenAiCompatibleProviderOptions` | 独立导出模块（宿主组合或直接使用） |
| `runtime/image-provider` | `OpenAiImageProvider` | `ImageEditRequest`、`ImageEditResult`、`ImageFetchResponse`、`ImageFetch`、`OpenAiImageProviderOptions` | 独立导出模块（宿主组合或直接使用） |
| `runtime/retry-policy` | `ProviderRetryPolicy` | `RetryDecision`、`ProviderRetryPolicyOptions` | 独立导出模块（宿主组合或直接使用） |
| `runtime/usage-budget` | `DEFAULT_LITE_USAGE_BUDGET_POLICY`、`LiteUsageBudget` | `LiteUsageBudgetPolicy`、`LiteUsageSnapshot` | 独立导出模块（宿主组合或直接使用） |
| `tools/tool-types` | `toContextToolDefinition` | `LiteToolCategory`、`LiteToolClass`、`LiteToolHandlerContext`、`LiteToolHandlerResult`、`LiteToolHandler`、`LiteToolSpec`、`LiteToolAuditRecord`、`LiteToolExecutionResult` | ProductKernel 运行时链路 |
| `tools/tool-schema` | `validateToolArguments`、`PATH_ARGUMENT_KEYS`、`scanToolArguments`、`sanitizeToolOutput` | `ToolSchemaIssue`、`ToolSchemaValidationResult` | ProductKernel 运行时链路 |
| `tools/tool-registry` | `ToolRegistry` | — | ProductKernel 运行时链路 |
| `tools/tool-executor` | `ToolExecutor` | `ToolAuthorizationDecision`、`ToolExecutionRequest`、`ToolExecutionHooks`、`ToolExecutorOptions` | ProductKernel 运行时链路 |
| `tools/tool-package-service` | `validateArchivePath`、`computeToolPackageHash`、`parseToolPackageManifest`、`ToolPackageService` | `ToolPackageManifestTool`、`ToolPackageManifestFile`、`ToolPackageManifest`、`ToolPackagePreview`、`InstalledToolPackage`、`ToolPackageServiceOptions` | 独立导出模块（宿主组合或直接使用） |
| `tools/mcp-tool-source` | `mapMcpCapability`、`mcpToolName`、`McpToolSource` | `McpToolSourceOptions` | 独立导出模块（宿主组合或直接使用） |
| `tools/loop-guard` | `LoopGuard` | `LoopGuardAction`、`LoopGuardHistoryEntry`、`LoopGuardOptions` | 独立导出模块（宿主组合或直接使用） |
| `security/prompt-injection-scan` | `scanForPromptInjection`、`appendSecurityEvent`、`scanSecurityJournal` | `PromptInjectionScanResult`、`SecurityJournalEvent` | 独立导出模块（宿主组合或直接使用） |
| `observability/redaction` | `redactText`、`redactValue` | — | ProductKernel 运行时链路 |
| `observability/metrics` | `LiteMetrics` | `LiteHistogramSnapshot`、`LiteMetricsSnapshot` | ProductKernel 运行时链路 |
| `observability/event-journal` | `EventJournal` | — | 独立导出模块（宿主组合或直接使用） |
| `observability/diagnostic-bundle` | `buildDiagnosticBundle`、`writeDiagnosticBundle` | `DiagnosticBundle` | ProductKernel 运行时链路 |
| `mcp/mcp-client` | `McpClient`、`HttpMcpTransport` | `McpTransport`、`McpToolDescriptor`、`McpToolCallContent`、`McpToolCallResult` | 独立导出模块（宿主组合或直接使用） |
| `tools/builtin/path-safety` | `isSensitiveFilePath`、`resolveWorkspacePath`、`assertNotSensitivePath`、`assertNotStatePath` | — | ProductKernel 运行时链路 |
| `tools/builtin/backup-store` | `FileBackupStore` | `FileBackupRecord` | ProductKernel 运行时链路 |
| `tools/builtin/file-tools` | `registerFileTools` | `FileToolOptions` | ProductKernel 运行时链路 |
| `tools/builtin/shell-policy` | `assertShellCommandAllowed`、`normalizeShellCommandForAudit`、`buildShellEnvironment` | — | ProductKernel 运行时链路 |
| `tools/builtin/shell-tool` | `NodeShellProcessRunner`、`registerShellTool` | `ShellRunRequest`、`ShellRunResult`、`ShellProcessRunner`、`ShellToolOptions` | ProductKernel 运行时链路 |
| `tools/builtin/reply-tools` | `registerReplyTools` | `ReplyToolOptions` | ProductKernel 运行时链路 |
| `tools/builtin/task-tools` | `registerTaskTools` | `TaskToolOptions` | ProductKernel 运行时链路 |
| `tools/builtin/image-tools` | `detectImageType`、`readImageDimensions`、`registerImageTools` | `ReadImageResult` | ProductKernel 运行时链路 |
| `tools/builtin/document-tools` | `registerDocumentTools` | — | ProductKernel 运行时链路 |
| `tools/builtin/document-adapters` | `CommandDocumentAdapter` | `DocumentAdapterReadInput`、`DocumentAdapter`、`CommandReaderSpec` | 独立导出模块（宿主组合或直接使用） |
| `tools/builtin/docx-text` | `extractDocxText` | — | ProductKernel 运行时链路 |
| `tools/builtin/image-edit-tool` | `registerImageEditTool` | `ImageEditProvider` | ProductKernel 运行时链路 |
| `messages/message-slot` | `MessageSlot` | — | ProductKernel 运行时链路 |
| `messages/reply-store` | `ReplyStore` | `ReplyAttachment`、`ReplyRecord`、`ModelNoteRecord` | ProductKernel 运行时链路 |
| `messages/user-turn` | `UserTurnController` | `LiteUserTurnAction` | ProductKernel 运行时链路 |
| `monitors/monitor-registry` | `MAXIMUM_MONITOR_DEFINITIONS`、`MAXIMUM_ENABLED_MONITORS`、`validateMonitorSpec`、`createMonitorSpec`、`MonitorRegistry` | `LiteMonitorKind`、`LiteMonitorConfig`、`LiteMonitorAlert`、`LiteMonitorSpec`、`CreateMonitorInput` | 独立导出模块（宿主组合或直接使用） |
| `monitors/monitor-executors` | `isPrivateHttpTarget`、`executeMonitor` | `LiteMonitorSample`、`HttpProbeResult`、`HttpProbe`、`ProcessProbe`、`SystemMetricsProvider`、`MonitorExecutorDependencies` | 独立导出模块（宿主组合或直接使用） |
| `monitors/monitor-scheduler` | `MonitorScheduler` | `MonitorScheduleState`、`MonitorSchedulerOptions` | 独立导出模块（宿主组合或直接使用） |
| `monitors/monitor-projection` | `projectMonitors` | `MonitorProjectionSample`、`MonitorProjectionEntry`、`MonitorProjectionOptions` | 独立导出模块（宿主组合或直接使用） |
| `permissions/capabilities` | `LITE_CAPABILITY_IDS`、`USER_ONLY_CAPABILITIES`、`LITE_PROFILE_MATRIX`、`DEFAULT_TOOL_CAPABILITY`、`isLiteCapabilityId` | `LiteCapabilityId`、`LitePermissionProfile`、`LitePermissionDecision` | ProductKernel 运行时链路 |
| `permissions/ask-store` | `PermissionAskStore` | `LitePermissionAskDecision`、`LitePermissionAskStatus`、`LitePermissionAskRequest`、`PermissionAskStoreOptions` | 独立导出模块（宿主组合或直接使用） |
| `permissions/safe-preview` | `createSafePreview` | — | ProductKernel 运行时链路 |
| `permissions/permission-manager` | `PermissionManager` | `LiteToolPermissionOverride`、`PermissionManagerOptions` | 独立导出模块（宿主组合或直接使用） |
| `permissions/argument-rules` | `LITE_ARGUMENT_RULE_OPERATORS`、`LITE_ARGUMENT_RULE_TYPES`、`normalizeWorkspaceRelativePath`、`validateArgumentRule`、`matchArgumentRule`、`evaluateArgumentRules`、`canonicalizeArguments`、`argumentsDigest`、`isLiteArgumentRuleOperator`、`parseStoredArgumentRule` | `LiteArgumentRuleOperator`、`LiteArgumentRuleScalar`、`LiteArgumentRule`、`LiteArgumentRuleInput`、`LiteArgumentRuleTypeDescriptor`、`LiteArgumentRuleMatch` | ProductKernel 运行时链路 |
| `permissions/permission-config-store` | `parsePermissionConfig`、`serializePermissionConfig`、`PermissionConfigStore` | `LitePermissionToolConfig`、`LitePermissionConfig`、`LitePermissionConfigStatus`、`LitePermissionConfigLoadResult` | ProductKernel 运行时链路 |
| `permissions/permission-service` | `PermissionService` | `LitePermissionApprovalDecision`、`PermissionApprovalPrompt`、`LitePermissionDecisionSource`、`LitePermissionEvaluation`、`LitePermissionToolCapability`、`LiteStaleToolSettings`、`LitePermissionCapabilitySnapshot`、`LitePendingApproval`、`LiteApprovalDecisionStatus`、`LiteApprovalDecisionResult`、`PermissionServiceOptions` | ProductKernel 运行时链路 |
| `tasks/task-sequence` | `isTerminalTaskRecordStatus`、`createEmptyTaskSequence`、`validateTaskSequence`、`activateNextTask`、`insertTask`、`removeTask`、`reorderTask`、`completeActiveTask`、`replaceActiveTask`、`getRunnableTaskId` | `LiteTaskKind`、`LiteTaskRecordStatus`、`TerminalTaskRecordStatus`、`LiteTaskSequence`、`TaskInsertPosition` | ProductKernel 运行时链路 |
| `tasks/task-sequence-store` | `TaskSequenceStore` | — | ProductKernel 运行时链路 |
| `tasks/task-record` | `createTaskRecord`、`applyTaskPatch` | `LiteTaskGoal`、`LiteTaskProgressNote`、`LiteTaskEvidence`、`LiteTaskRecord`、`CreateTaskInput`、`TaskPatch` | ProductKernel 运行时链路 |
| `tasks/task-store` | `TaskStore` | `TaskStoreOptions` | ProductKernel 运行时链路 |
| `tasks/task-document` | `renderTaskMarkdown`、`renderContextMarkdown`、`resolveTaskDocumentPaths`、`writeTaskDocuments` | `TaskRecalledFile`、`TaskDocumentOptions`、`TaskDocumentPaths` | ProductKernel 运行时链路 |
| `tasks/task-archive` | `resolveTaskArchivePath`、`archiveTask`、`readTaskArchive` | `TaskArchiveReason`、`TaskCompletionSnapshot`、`TaskArchiveRecord` | ProductKernel 运行时链路 |
| `tasks/completion-verifier` | `createReviewTask`、`verifyTaskCompletion` | `CompletionGapKind`、`CompletionGap`、`CompletionCriterionResult`、`CompletionVerificationInput`、`CompletionVerification` | ProductKernel 运行时链路 |
| `tasks/goal-task` | `normalizeGoalFields`、`createGoalTask`、`validateGoalRecord`、`addChildToGoal`、`assertChildParentLink`、`isGoalDue` | `GoalTaskInput` | 独立导出模块（宿主组合或直接使用） |
| `tasks/goal-scheduler` | `isReviewRateLimited`、`planGoalSchedule`、`moveGoalAfterChildren` | `GoalScheduleInput`、`GoalSchedulePlan` | 独立导出模块（宿主组合或直接使用） |
| `tasks/goal-review` | `applyGoalReview` | `GoalReviewResult` | 独立导出模块（宿主组合或直接使用） |
| `inbox/user-message` | `MAXIMUM_USER_MESSAGE_CHARACTERS`、`createUserMessage`、`admitUserMessage`、`resolveUserMessage`、`withdrawUserMessage` | `LiteUserMessageStatus`、`LiteUserMessageDisposition`、`LiteUserMessageAttachment`、`LiteUserMessage`、`CreateUserMessageInput` | ProductKernel 运行时链路 |
| `inbox/user-inbox` | `UserInbox` | `UserInboxOptions` | ProductKernel 运行时链路 |