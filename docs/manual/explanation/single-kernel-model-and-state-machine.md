# 单内核单任务模型与状态机

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

## 1. “一个内核、一个活动任务、一个活动用户消息”在代码里指什么

这三个约束分别落在三个不同的数据结构上，而不是同一个全局锁里：

| 约束 | 承载结构 | 不变量与来源 |
|---|---|---|
| 一个内核（单写者） | `LiteLock`（`.astarray-lite/locks/kernel.lock`） | `createProductKernel` 的 `start()` 用 `wx` 排他创建锁文件获取所有权；被占用且未过陈旧阈值时抛 `LITE_LOCK_HELD`。锁是跨进程的咨询性文件锁（见 [持久化与恢复设计](persistence-and-recovery.md)） |
| 一个活动任务 | `LiteTaskSequence.activeTaskId`（`.astarray-lite/sequence.json`） | `activeTaskId` 为单个 string 或 `null`，且不允许同时出现在 `pendingTaskIds` 中（`validateTaskSequence` 强校验）。`TaskStore` 负责激活队首、完成归档 |
| 一个活动用户消息 | `UserInbox` 中 `status === "admitted"` 的消息 + `MessageSlot` | `MessageSlot.getActive()` 从 `UserInbox` 内存视图里找第一条 `status === "admitted"` 的消息。`UserInbox` 本身不强制全局只能有一条 `admitted`——它只提供 `getActive()` 取第一条，单活动性依赖宿主**串行驱动**轮次 |

### 宿主必须串行驱动 `runOnce()` / `runLoop()`

这是阅读 `src/kernel/lite-kernel.ts` 得到的关键实现事实：

- `LiteKernelRuntime` 内部**没有** single-flight 互斥锁，也没有调用 `TurnArbiter` 或 `TaskLoop`（后两者虽然从包根导出，但未接入 `LiteKernelRuntime`）。
- 每次 `runOnce()` 的逻辑是：`messageSlot.getActive()` 为 `null` 时调用 `userTurn.admitNext()` 准入一条队首消息，然后执行这一轮 provider/tool 循环。
- 如果宿主**并发**调用多个 `runOnce()`，多个调用可能在彼此尚未写入 `admit` 事件前同时看到“无活动消息”，从而各自准入不同的 queued 消息，破坏“单活动用户消息”。

正确做法（二选一）：

1. 调用一次 `kernel.runLoop(abortSignal)`（内部 `while (!signal.aborted)` 串行执行 `runOnce()`），其余提交只调 `submitUserMessage`；
2. 或在宿主侧用一个串行队列/单消费者循环反复 `await kernel.runOnce()`，绝不并发发起两个 `runOnce()`。

## 2. 一轮用户消息如何执行

`LiteKernelRuntime.runOnce()` 处理用户消息时（`src/kernel/lite-kernel.ts`）：

1. 若运行时状态为 `paused` 或 `stopped`，直接返回 `{ outcome: "idle", text: "", toolCallCount: 0 }`。
2. 没有活动用户消息时，调用 `userTurn.admitNext()` 准入下一条 `queued` 消息；仍然没有则尝试 `runTaskTurnIfReady()` 跑一个后台任务轮次；都没有则返回 `outcome: "idle"`。
3. 有活动消息时：把状态置为 `running`，发 `user-message.admitted` 和 `turn.started`（`kind: "user"`）事件，调用 `assembleContext` 组装上下文并发 `context.assembled` 事件。
4. 交给 `new ProviderTurnRunner()`（固定使用默认上限：`maxIterations: 12`、`maxToolCalls: 40`）执行：

   - 发给 provider 的 `messages` 初始为 **2 条**：`{ role: "system", content: systemPromptText }` 和 `{ role: "user", content: 当前消息文本 }`（如有支持的图片附件则展开为 text + `image_url` 多模态 content parts）。
   - `maxOutputTokens` 取 `ProductKernelOptions.maxOutputTokens` ?? `4096`。
   - 每一轮迭代内模型若返回 `tool-calls`，逐个串行执行工具并把结果作为 `role: "tool"` 消息追加进**本轮内部**消息数组，直到模型返回纯文本（`completed`）、出错（`error`）、超限（`max-iterations`）或被抢占（`preempted`）。
   - `assembleContext` 的结果在本实现中只用于计算 `context.assembled` 事件的 `prefixHash` 与 `tokenCount`；传给 `runner.run()` 的 `messages` 并没有塞入 memory/task/transcript 块，也**不会自动带上历史轮次对话**。跨轮上下文只来自：模型本轮主动调用的工具读取文件/任务，或宿主在 prompt/系统提示里自行提供的信息。

5. 回复落盘与消息解决：

   - 若结果 `result.text.trim() !== ""` 且当前仍有活动消息，内核会调用 `userTurn.recordReply(result.text)` 并向 `ReplyStore` 追加回复，然后 `userTurn.finalize()` 将活动消息标记为 `resolved`，`disposition` 为 `"answered"`，并发出 `user-message.resolved`。
   - 注意两个交互细节：
     - 如果模型在工具循环中调用了 `reply_user`（默认 `resolvesActiveUserMessage` 不传或 `false` 时只写回复记录不解决消息；传 `true` 时工具自己已把活动消息 resolve 掉），或者 `reply_user` 没 resolve 但模型最后还产出了非空文本，内核会再追加一条回复并 finalize（若已被 `reply_user` resolve，则 `messageSlot.getActive()` 返回 null，跳过这段自动回复逻辑）。
     - 如果模型只调用了 `task_insert` 并带上当前 `sourceMessageId`，工具内部会调用 `userTurn.recordTaskCreation(...)`；但若最终 `result.text` 为空且没有其他动作触发 finalize，活动消息可能保持 `admitted`（`UserTurnController` 的注释设计是“无动作则留给下一轮继续”，而内核自动 finalize 分支只在 `result.text.trim() !== ""` 时触发）。实践中可观察 `getSnapshot().activeUserMessageId` 是否为 `null` 来判断消息是否已解决。

6. `finally` 中若状态仍是 `running` 就改回 `idle`。轮次中的未捕获异常会被 `runOnce()` 捕获并转为返回 `{ outcome: "error", text: "", toolCallCount: 0, errorCode }`，同时发 `error` 事件，而不是把异常抛给调用方（顶层参数/状态错误如“内核已停止仍提交消息”在 `submitUserMessage` 中抛出）。

## 3. 用户消息优先与后台任务抢占

后台任务与抢占涉及两套并存代码：

- **实际生效的内置循环（`LiteKernelRuntime`）**：
  - 每轮先看用户消息（已 admitted 优先，其次从 inbox 准入 queued），没有用户消息才进入 `runTaskTurnIfReady()`。
  - 后台任务直接取 `taskStore.list()[0]`；若 `activeTaskId` 为 `null` 则调 `taskStore.readTop()` 激活队首，否则复用当前活动任务。
  - 后台轮次传给 `ProviderTurnRunner` 一个 `shouldPreempt` 回调：当外部在后台任务执行期间调用 `submitUserMessage`，`LiteKernelRuntime` 会把 `taskInterruptRequested = true`（**不会**中途 abort 正在等待的 HTTP 响应，也**不会**中途打断正在执行的那一个工具 handler）。`ProviderTurnRunner` 在“下一次 provider 请求前”和“一整批 tool calls 执行完后”检查该回调，命中则返回 `outcome: "preempted"`（其 `errorCode` 字符串为 `"LITE_TURN_PREEMPTED"`，该字符串不在 `LITE_ERROR_CODES` 常量表里）。
  - 非抢占未完成的轮次有冷却（同一任务 3 秒冷却期，`taskCooldownUntil`），连续 3 次未完成（`outcome` 非 `completed` 且非 `preempted`）会将该活动任务以 `status: "stale"`、`archiveReason: "background task did not complete after three turns"` 归档。

- **独立导出的抢占/仲裁组件（默认未接入 `ProductKernel`）**：`TurnArbiter`（含 `inFlight` 单飞标记，`decide` 依次判断 stopping → paused → turn-in-flight → active user → runnable task）、`TaskLoop`（单次仲裁 + single-flight guard 包装）和 `PreemptionController`（安全点阶段跟踪，默认连续 20 次未完成轮次后 `blocked = true`，提供 `RESUME_PROMPT` 常量与 `appendProgressCheckpoint`）。宿主若自建外层调度器可以直接使用它们。

## 4. 状态机（一）：契约 `LiteKernelStatus` 与 `KernelStateMachine`

`LiteKernelStatus` 联合类型有 10 个值（`src/contracts/events.ts`），对应的转换表 `KERNEL_TRANSITIONS` 与 `KernelStateMachine` 类位于 `src/kernel/state-machine.ts`：

| 当前状态 `from` | 允许迁移到 `to` | 说明 |
|---|---|---|
| `booting` | `recovering`、`idle`、`failed` | 启动初始态；`isTerminalKernelStatus` 只认 `stopped` 和 `failed` |
| `recovering` | `idle`、`blocked`、`failed` | 恢复阶段 |
| `idle` | `listening`、`running`、`paused`、`stopping` | 空闲 |
| `listening` | `running`、`idle` | 监听循环态 |
| `running` | `idle`、`blocked`、`stopping` | 轮次执行中 |
| `blocked` | `idle`、`running`、`paused` | 阻塞（如等待审批） |
| `paused` | `idle`、`stopping` | 暂停 |
| `stopping` | `stopped` | 停止中 |
| `stopped` | （空数组，终态） | 已停止 |
| `failed` | （空数组，终态） | 已失败 |

`KernelStateMachine` 默认初始状态为 `booting`，方法有 `getStatus()`、`canTransitionTo(next)`、`transitionTo(next)`。非法转换抛 `LiteError("LITE_INVALID_ARGUMENT", "invalid kernel transition: ...")` 并在 `details` 携带 `{ from, to }`。

**与运行时的关系（重要差异）**：`KernelStateMachine` 在 `src/` 中**没有被 `LiteKernelRuntime` 使用**（只有 `persistence/recovery.ts` 借用了它的 `KERNEL_TRANSITIONS` key 集合来校验 `state.json` 的 `status` 合法性）。真正驱动 `ProductKernel` 的 `LiteKernelRuntime` 使用的是自己的 `RuntimeStatus` 联合类型：

```ts
type RuntimeStatus = "booting" | "idle" | "running" | "paused" | "stopped";
```

它通过直接赋值切换状态，不走 `assertKernelTransition`：

- 构造后：`booting`
- `start()`：`stopped` 时抛 `LITE_INVALID_ARGUMENT`（`kernel is stopped`），否则置 `idle` 并发 `kernel.started`（已停止的内核实例不能重启，必须新建实例；新建实例可以复用同一状态目录）
- `pause()`：非 `stopped` 时置 `paused`
- `resume()`：仅当 `paused` 时置回 `idle`
- `stop()`：直接置 `stopped` 并发 `kernel.stopped`
- `getSnapshot().status` 原样返回这 5 个值之一

所以 `getSnapshot().status` 实际只会出现 `booting`、`idle`、`running`、`paused`、`stopped`；`recovering`、`listening`、`blocked`、`stopping`、`failed` 只会出现在契约类型、`state.json` 持久化 schema 校验或宿主自行使用 `KernelStateMachine` 时。

## 5. 状态机（二）：用户消息与任务记录

### 用户消息状态（`src/inbox/user-message.ts`）

`LiteUserMessageStatus`：`queued` → `admitted` → `resolved`。

| 操作（模块级纯函数 / `UserInbox` 方法） | 前置条件 | 结果与触发错误 |
|---|---|---|
| `createUserMessage` / `inbox.enqueue` | `text.trim()` 非空且长度 `<= 32_768`（`MAXIMUM_USER_MESSAGE_CHARACTERS`）；附件 path/mediaType 非空、`sizeBytes` 为非负整数 | 生成 `msg_<26位 Crockford base32>` ID，初始 `status: "queued"`、`revision: 1`。空文本抛 `LITE_USER_MESSAGE_EMPTY`，超长抛 `LITE_USER_MESSAGE_TOO_LARGE`。带相同 `idempotencyKey` 重复入队直接返回已有消息，不重复写 journal |
| `admitUserMessage` / `inbox.admitNext()` | `status !== "resolved"`（`admitNext` 只挑第一条 `queued`） | 置为 `admitted`、写 `admittedAtIso`、`revision + 1`。对已 `resolved` 抛 `LITE_USER_MESSAGE_ALREADY_RESOLVED` |
| `withdrawUserMessage` / `inbox.withdraw(id)` | 消息存在且 `status === "queued"` | 置 `status: "resolved"`、`resolutionReason: "withdrawn"`；若消息不存在抛 `LITE_USER_MESSAGE_NOT_FOUND`，若已 `admitted` 或已 `resolved` 返回 `false`（纯函数 `withdrawUserMessage` 直接抛 `LITE_INVALID_ARGUMENT`） |
| `resolveUserMessage` / `inbox.resolve` / `MessageSlot.resolveActive` | `status === "admitted"`；`disposition` 为 `answered` / `noise` / `converted-to-task`；`noise` 要求 `reason` 至少 5 个字符 | 置 `status: "resolved"`、记录 `resolvedAtIso`、`disposition`、`resolutionReason`、`createdTaskIds`。纯函数对已 `resolved` 消息抛 `LITE_USER_MESSAGE_ALREADY_RESOLVED`，对非 admitted（如 `queued`）抛 `LITE_INVALID_ARGUMENT`；`MessageSlot.resolveActive` 在槽内无活动消息时抛 `LITE_USER_MESSAGE_NOT_FOUND` |

### 任务队列与记录状态（`src/tasks/`）

- **顺序结构 `LiteTaskSequence`**：`activeTaskId: string | null` 加上有序 `pendingTaskIds: string[]`，带 `revision`（正整数）和 `updatedAtIso`。插入位置 `TaskInsertPosition` 支持 `{ kind: "top" }`、`{ kind: "bottom" }`、`{ kind: "before", taskId }`、`{ kind: "after", taskId }`。
- **任务记录状态 `LiteTaskRecordStatus`**：`pending`、`active`、`running`、`blocked`、`done`、`stale`、`cancelled`。其中 `done`、`stale`、`cancelled` 为终态（`isTerminalTaskRecordStatus`）。
- **`TaskStore` 行为要点**：
  - `readTop(forceReplace = false)`：无活动任务时把队首 pending 移入 active 并置其状态为 `active`；已有活动任务且队列为空时抛 `LITE_TASK_QUEUE_EMPTY`；已有活动任务且未开 `forceReplace` 时抛 `LITE_ACTIVE_TASK_PRESENT`；`forceReplace = true` 会把原活动任务放回 pending 并提升下一 pending 任务。
  - `updateTask({ taskId, patch, expectedRevision })`：检查乐观锁版本，不一致抛 `LITE_TASK_REVISION_CONFLICT`；任务不存在抛 `LITE_TASK_NOT_FOUND`。
  - `finishActive({ status: "done" | "stale" | "cancelled", archiveReason, evidence? })`：把当前 active 任务移出 `sequence.json` 并更新 `records.json`；没有 active 任务时抛 `LITE_TASK_NOT_FOUND`。注意它**不写归档 Markdown/JSON 文件**——只有模型工具 `task_complete` 和 `mark_task_stale` 会额外调用 `writeTaskDocuments` 和 `archiveTask`（见 [embed-kernel.md](../how-to/embed-kernel.md) 的 `cancelActiveTask` 说明）。
  - `list()` 只按 `[activeTaskId, ...pendingTaskIds]` 顺序返回仍在队列中的记录；已完成/已归档但仍存于 `tasks/records.json` 的记录不会出现在 `list()`、`queryTasks()`、`queryGoals()` 或 CLI `goals` 中。
