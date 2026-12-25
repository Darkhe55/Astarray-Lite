# 持久化与恢复设计

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

## 1. 状态目录位置规则（`resolveLitePaths`）

`createProductKernel` 默认把工作区状态放在 `<workspaceRootPath>/.astarray-lite/`（`stateDirectory` 默认 `".astarray-lite"`）。`resolveLitePaths({ stateDirectory, workspaceRootPath, allowExternalStateDirectory })` 的路径规则（`src/persistence/lite-paths.ts`）：

| 情况 | 行为 |
|---|---|
| `stateDirectory` 是相对路径 | 总是相对 `workspaceRootPath` 解析（即使 `allowExternalStateDirectory: true` 也不会把相对路径解析到工作区外） |
| `stateRoot === workspaceRoot`（状态目录等于工作区根） | 一律抛 `LITE_PATH_OUT_OF_WORKSPACE`（必须是严格子目录或合法外部目录） |
| `stateDirectory` 是绝对路径且在工作区之外，未传 `allowExternalStateDirectory: true` | 抛 `LITE_PATH_OUT_OF_WORKSPACE` |
| `allowExternalStateDirectory: true` 且为工作区外的绝对路径 | 允许，但 `stateDirectory` **不能包含/等于工作区根**（即工作区不能在 stateDirectory 内部），否则抛 `LITE_PATH_OUT_OF_WORKSPACE` |

`createLiteApplication`（轻量 facade）走 `createLiteFacadeApplication` → `validateLiteApplicationOptions` → `new LiteFacadeApplication`，**不调用** `resolveLitePaths`。因此 `LiteApplicationOptions.stateDirectory` 只做非空字符串校验，不受工作区子目录约束，也不会创建目录。`createProductKernel` 会把 `stateDirectory`（默认 `".astarray-lite"`）与 `allowExternalStateDirectory` 传给 `resolveLitePaths`，并把解析后的 `LitePaths` 对象交给内部运行时和各存储组件使用。

## 2. 原子写与备份文件（`.bak`）协议

权威 JSON 状态文件通过 `writeJsonAtomic(filePath, backupPath, value, options?)`（`src/persistence/state-store.ts`）写入：

1. 先 `JSON.stringify(value, null, 2) + "\n"` 序列化；不可序列化（循环引用、BigInt 等）抛 `LITE_INVALID_ARGUMENT`。
2. 在目标同目录写临时文件 `.<basename>.<pid>.<uuid>.tmp`（`wx` 独占创建），`writeFile` 后调用 `handle.sync()` fsync 落盘并关闭。
3. 若目标文件已存在，先 `copyFile(filePath, backupPath)` 把旧版本复制为 `.bak`（这一步失败且非 ENOENT 则中止写入，目标保持原样）。
4. 执行可选的 `beforeCommit` 异步钩子（例如锁心跳在提交前再次核对 lock token 是否仍属于自己；抛错则删除临时文件并中止）。
5. `rename` 临时文件覆盖目标；对 Windows 常见的 `EPERM`/`EBUSY`/`EACCES` 最多重试 7 次，退避延迟依次为 `25, 50, 100, 200, 400, 800, 800` ms。彻底失败时清理临时文件并抛 `LITE_INTERNAL_ERROR`。

读取用 `readJsonWithBackup(filePath, backupPath)`：

- 主文件存在且 JSON 合法 → `{ value, source: "primary" }`（**注意：该函数本身只检查 JSON 语法，不检查业务 schema**，schema 校验由调用方如 `recoverLiteState` / `TaskSequenceStore` 再做）；
- 主文件 JSON 语法损坏（抛 `LITE_STATE_CORRUPT`）→ 尝试读 `.bak`：`.bak` 存在且合法则返回 `{ value, source: "backup" }`；
- 主文件损坏且 `.bak` 不存在或也损坏 → 抛 `LITE_STATE_CORRUPT`（错误消息区分 `"state file and backup are unreadable"` 与 `"state file is corrupt and no backup exists"`）；两者都不存在返回 `null`。

**两个例外**：
- `tasks/records.json`（`TaskStore.persist`）不走 `writeJsonAtomic`：它直接写 `<recordsFile>.<pid>.tmp` 再 `rename`，**没有 `.bak` 备份**。
- JSONL journal（`LiteJournal`，`src/persistence/journal.ts`）：进程内串行链 `append` → 打开文件 `"a"` 模式追加一行 JSON → `handle.sync()` fsync 后才 resolve。读取 `readAll` 时按行 `JSON.parse`，**任何一行格式损坏立即抛 `LITE_STATE_CORRUPT`（fail closed，绝不跳过坏行继续）**，错误 `details.line` 记录 1-based 行号。写索引失败（如 inbox `index.json`）会被 `.catch(() => undefined)` 吞掉，因为 journal 已经成功落盘。

## 3. `.astarray-lite/` 内各文件的权威性与写入时机

| 路径（相对 `stateRoot`） | 写入者与时机 | 权威性 / 恢复依据 |
|---|---|---|
| `state.json`（+ `.bak`） | `recoverLiteState`：首次启动不存在时创建默认 `{ schemaVersion: 1, revision: 1, status: "booting", updatedAtIso }`；或主文件损坏用 `.bak` 恢复时重写 | **运行时状态标签文件**。`LiteKernelRuntime` 后续运行**从不更新它**（不会写成 `idle`/`running`），所以 `recoverLiteState` 的 `state.json` 状态验证主要保护 schema 完整性 |
| `sequence.json`（+ `.bak`） | `TaskStore.persist`（经 `TaskSequenceStore.write`）在每次任务插入、激活、更新、排序、删除、完成时写入 | **任务顺序与 active/pending 归属的权威来源**，带完整结构校验（schemaVersion、revision、ID 唯一性、active 与 pending 互斥） |
| `tasks/records.json` | `TaskStore.persist` 与 `sequence.json` 先后写入（先写 sequence 再写 records） | 任务详情 `LiteTaskRecord[]` 数组（包含已完成的任务记录，尽管 `list()` 只展示 active+pending）。**无 `.bak`**；若 JSON 损坏或不是数组，`TaskStore.load()` 抛 `LITE_STATE_CORRUPT` |
| `inbox/journal.jsonl` | `UserInbox.commit`：每次 `enqueue`、`admit`、`resolve`、`withdraw` 先 append 并 fsync 到 journal，再改内存、再写 index | **用户收件箱的权威来源**（event-sourced） |
| `inbox/index.json`（+ `.bak`） | `UserInbox` 每次提交后由当前内存快照生成（写失败忽略） | **派生缓存**，可随时由 `journal.jsonl` 重放重建；加载时根本不读它，而是重放 journal 后重写它 |
| `permissions.json`（+ `.bak`） | `PermissionConfigStore.save`（工具 decision 或 rules 变更时） | 工具级权限覆盖与参数规则的持久化存储；损坏时启动不崩，回退为空配置并在 `queryPermissionCapabilities().configStatus` 标 `"corrupt"`（从 `.bak` 读出时标 `"recovered-from-backup"`） |
| `audit.jsonl` | `PermissionService` 每次审批结算后 best-effort 追加 | 审批审计流水（只追加，读取方需自行解析 JSONL） |
| `runs/<runId>/transcript.jsonl` 与 `model-notes.jsonl` | `ReplyStore.appendReply`：每次回复同时追加到 transcript journal 和 model-note journal | 回复历史。`runId` 默认为 `"run-1"`（`ProductKernelOptions.runId` 可改），所以未自定义 `runId` 的多次 CLI `run` 与重启后的内核都写同一个 `runs/run-1/`。`queryHistory` 读取当前实例 `runId` 对应的 `transcript.jsonl` |
| `file-backups/<backupId>/snapshot.bin`、`manifest.json`（+ `.bak`） | `FileBackupStore.backupExistingFile`（`write_file` 覆盖旧文件、`replace_in_file` 写入前、以及 `restoreBackup` 覆盖前） | 文件 pre-image 备份与内容哈希清单。`listBackups` 按 manifest 的 `createdAtIso` 倒序排列（坏 manifest 目录跳过） |
| `archive/tasks/<taskId>.json`、`tasks/<taskId>/...` 文档目录 | 模型工具 `task_complete` / `mark_task_stale` 调用 `writeTaskDocuments` 与 `archiveTask` | 任务归档包（含 `taskMarkdown`、`completion` 快照、`tokenUsage` 等）。注意 `ProductKernel.cancelActiveTask()` 只调 `TaskStore.finishActive`，不写这里 |
| `locks/kernel.lock`（+ `.bak` 在心跳写时） | `LiteLock.acquire` / `heartbeat` | 单写者咨询性锁（见下节） |
| `monitors/definitions.json`、`tool-packages/...`、`context/snapshots/` 等 | 仅当宿主显式使用对应独立模块（`MonitorRegistry`、`ToolPackageService` 等）时写入 | `LitePaths` 预留了路径，但 `createProductKernel` 默认流程不创建/不维护监视器和工具包数据 |

## 4. 单写者锁（`LiteLock`）与陈旧接管

- 锁记录 `LiteLockRecord` 字段：`schemaVersion: 1`、`token`（UUID，所有权凭据）、`pid`、`hostname`、`startedAtIso`、`heartbeatAtIso`、`kernelVersion`（默认 `LITE_PACKAGE_VERSION`）。
- 获取锁：先尝试 `fs.open(lockFile, "wx")` 排他创建并 fsync；若已存在则读取记录，判断是否陈旧：当前时间减 `heartbeatAtIso` **大于** `staleAfterMilliseconds`（默认 `30_000` ms，可通过 `ProductKernelOptions.lockStaleAfterMilliseconds` 修改）。陈旧且 `allowStaleTakeover` 为 `true`（`LiteLock.acquire` 默认 true，`ProductKernel.start()` 固定传 `true`）时，删除旧锁文件并再次尝试 `wx` 创建；返回结果带 `wasStaleTakeover: true` 可供审计（`ProductKernel.start` 内部丢弃该 flag 不对外返回）。
- 未获取到锁时，`ProductKernel.start()` 抛出 `LITE_LOCK_HELD`（消息附持有者 PID），`CLI` 将其映射为退出码 `1`。
- **重要实现细节：`ProductKernel` 不会周期性调用 `lock.heartbeat()`**。`LiteLock` 类本身有 `heartbeat()` 方法（核对 token 后用 `writeJsonAtomic` 刷新 `heartbeatAtIso` 并在 `beforeCommit` 二次检查 token，所有权丢失返回 `false`），但 `ProductKernelImpl` 的 `start()`、`runLoop()` 都没调用它。这意味着：如果宿主进程长期持有 `ProductKernel` 超过 30 秒（默认阈值）没有主动 `kernel` 层面续锁（目前也没有公开方法转发到私有 `lock` 字段），另一进程以 `allowStaleTakeover: true` 启动时会把它的锁当陈旧锁接管！
  - 缓解办法：嵌入长驻宿主时把 `lockStaleAfterMilliseconds` 调大（例如设为宿主预期的最长会话时长或数小时），或者由宿主自行持有 `LiteLock` 外层协调，不要仅靠默认值保护长驻桌面应用。
- `stop()` 释放锁时也会核对文件内 `token` 是否等于本实例 token：一致才删除文件，不一致返回 `false`（避免误删接管者的新锁）。
- 锁文件本身若是非法 JSON 或 schema 不符（`LiteLock.parseLockRecord`），`acquire` 不会静默清除，而是抛 `LITE_STATE_CORRUPT` 或 `LITE_SCHEMA_UNSUPPORTED`（fail closed，需人工核查后删除损坏锁文件）。

## 5. 启动时恢复（`recoverLiteState`）与消息重放

`ProductKernel.start()` 顺序（`src/product/product-kernel.ts`）：

1. `lock.acquire({ allowStaleTakeover: true })`——失败抛 `LITE_LOCK_HELD`。
2. 若 `recoverOnStart !== false`（默认 `true`）：调用 `recoverLiteState({ paths, now? })`，然后 `await taskStore.load()` 重新加载序列与任务记录。
   - 如果传了 `recoverOnStart: false`：`createProductKernel` 工厂函数体内**仍然已经在构造时执行过一次 `await taskStore.load()`**（`product-kernel.ts:352`），所以任务存储仍会加载已存在的 `sequence.json` 和 `tasks/records.json`；跳过的只是 `recoverLiteState` 的修复逻辑（不补建缺失的 `state.json`/`sequence.json`、不从 `.bak` 覆盖损坏主文件、不重建 inbox 索引）。若 `start()` 中途任一步失败，会 `lock.release()` 释放锁后再抛出异常。
3. `runtime.start()`（内部状态 `booting` → `idle`，发 `kernel.started` 事件）并 `listener.start()`。

`recoverLiteState({ paths, now?, isDryRun? })` 按顺序执行三个独立 try/catch 块（任一失败包装为对应 `LITE_RECOVERY_REQUIRED` 抛出，`details.cause` 保留原始原因；传 `isDryRun: true` 时只做读取检查、不写任何文件，actions 里记为 `skipped-dry-run`）：

| 阶段 | `target` | 具体动作（非 dry-run 时 action 值） | 失败错误码 |
|---|---|---|---|
| 1. 内核状态文件 | `"state"` | 主备均缺失 → 写默认 `state.json`（`created`）；读到有效主文件 → `unchanged`；主坏备良 → 把 `.bak` 内容写回主文件（`restored-from-backup`） | 外层捕获（含 `LITE_STATE_CORRUPT`、`LITE_SCHEMA_UNSUPPORTED` 或非正整数 revision）→ 抛 `LITE_RECOVERY_REQUIRED`（`"state recovery failed"`） |
| 2. 任务顺序 | `"sequence"` | `sequence.json` 与 `.bak` 均缺失 → 初始化空序列（`created`）；主坏备良 → 用 `TaskSequenceStore.write` 恢复主文件（`restored-from-backup`）；有效 → `unchanged` | `LITE_TASK_REVISION_CONFLICT` 不会出现，这里是结构校验错误/`LITE_STATE_CORRUPT` → 抛 `LITE_RECOVERY_REQUIRED`（`"task sequence recovery failed"`） |
| 3. 用户收件箱 | `"inbox"` | 新建 `UserInbox` 并 `load()`：重放全部 `inbox/journal.jsonl` 事件重算消息 Map 与 `idempotencyIndex`，再写回 `index.json` | journal 坏行或事件引用不存在的消息 → 抛 `LITE_RECOVERY_REQUIRED`（`"user inbox recovery failed"`，`details.cause` 为 `journal contains an invalid JSON line` 或 `journal references missing message`） |

返回 `RecoveryReport`：`{ healthy: warnings.length === 0, actions: RecoveryAction[], warnings: string[] }`（当前实现 `warnings` 恒为空数组，所以只要成功返回 `healthy` 就为 `true`）。

### 中断的用户消息如何恢复（实测已验证）

`inbox/journal.jsonl` 会把 `enqueue`、`admit`、`resolve`、`withdraw` 事件全部持久化：

- 进程在消息仅 `queued`（还没开始跑）时退出：journal 最后一笔是 `enqueue`。重启后 `UserInbox.load` 重放后该消息仍为 `queued`；下次 `runOnce()` 时 `admitNext()` 准入并执行。
- 进程在消息已经 `admitted`（例如正在等待模型响应或审批，尚未写出 `resolve` 事件）时崩溃退出：journal 最后一笔涉及该消息的是 `admit`。重启后重放它仍是 `admitted`（`getActive()` 能直接找到它）；下次 `runOnce()` 里 `messageSlot.getActive()` 不为 null，于是**直接拿这条 `admitted` 消息重新跑完整模型轮次**，不再重新 `admit`。

**必须理解的恢复语义边界（重要）**：

- 内核**没有工具级事务日志或断点续跑检查点**。一条 `admitted` 消息在崩溃前如果已经成功执行了 3 个工具（例如已写入某个文件），重启后会从头重新调用一次模型跑整条消息，模型可能再次发起写文件等非幂等工具调用。
- 契约和 `LITE_ERROR_CODES` 中虽然预留了 `LITE_NON_IDEMPOTENT_OUTCOME_UNKNOWN`（“非幂等工具结果未知”），但它在 `src/` 业务代码里**没有任何引用**——当前版本不会检测或拦截这种重做，也不会抛出该错误码让宿主介入。因此 `ToolSpec.isIdempotent` 字段目前在 `ToolExecutor` 流水线中也不做去重裁决，只是工具元数据。宿主对不可重做的外部副作用（如付款、发送邮件）应通过权限规则保持 `ask` 并在工具 handler 内自行做幂等键去重。
- 已发出的 `reply` 在 `ReplyStore` 中以 `appendReply` 追加，崩溃重跑可能导致同一逻辑回复重复出现在 `transcript.jsonl`（如果上次已 `appendReply` 成功但在 `inbox.resolve` 前崩溃）。读取侧如需严格去重可按 `replyId` 或时间窗口处理。

### 哪些恢复行为没有内置

- 正在等待审批的 pending 请求：纯内存，崩溃后消失。重启后重跑消息时模型再次调用该工具才会产生新的审批请求。
- 正在运行的 shell 子进程：父进程崩溃后子进程是否存活取决于操作系统和父进程退出方式（超时/abort 杀进程树的逻辑只在进程活着且收到信号/定时器时执行）。`ProductKernel` 没有重启后扫描孤儿 shell 的机制。
- 状态文件以外的损坏（如 `tasks/records.json` 损坏）：`recoverLiteState` 不检查 `tasks/records.json`；随后的 `taskStore.load()` 会抛 `LITE_STATE_CORRUPT`，`ProductKernel.start()` 捕获后释放锁并原样抛出该错误（不会包装成 `LITE_RECOVERY_REQUIRED`）。
