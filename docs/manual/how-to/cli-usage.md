# 操作指南：CLI 的实际用法

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

完整参数表与退出码表见 [reference/cli.md](../reference/cli.md)。本篇讲日常操作中各子命令真正做了什么事，以及容易误判的地方。

## 1. 工作区与状态目录的位置

直接运行 CLI 二进制时，代码里的 `options.cwd` 缺省为 `"."`（即 **shell 当前工作目录**）。CLI 固定把状态目录设为相对路径 `.astarray-lite`，因此所有读写都发生在：

```text
<你当前所在的 shell 目录>/.astarray-lite/
```

这带来两个直接影响：

- 想对哪个项目目录跑任务，先 `cd` 到那个目录再执行 `node /path/to/Astarray-Lite/dist/cli/main.js --kernel lite run "..."`（或在项目目录运行全局/本地链接的 `astarray-lite`）。
- 在项目 A 跑的 `goals` / `diagnostics` 读不到项目 B 的 `.astarray-lite`。CLI **没有** `--state-dir` 或 `-C <dir>` 参数，切换工作区只能通过改变进程 cwd（或编程调用 `runLiteCommand(argv, { cwd: "D:/projects/other" })`）。

## 2. 跑一个任务（`run`）

### 标准执行模式（不带 `--enqueue`）

```powershell
cd D:\work\my-project
$env:ASTRARRAY_LITE_API_KEY = "sk-..."
$env:ASTRARRAY_LITE_BASE_URL = "https://api.openai.com/v1"   # 可省略，默认即此值
$env:ASTRARRAY_LITE_MODEL = "gpt-4.1-mini"                   # 可省略，默认即此值

node C:\path\to\Astarray-Lite\dist\cli\main.js --kernel lite run "列出当前目录下的文件并告诉我有哪些子目录"
```

注意路径中的 `C:\path\to\Astarray-Lite\...` 替换为你本机的实际仓库路径（安装好 `astarray-lite` bin 后可直接写 `astarray-lite --kernel lite run ...`）。

执行顺序（`src/cli/lite-command.ts`）：

1. `prompt = positionals.join(" ")`。空字符串或全空白会立即以 `LITE_USER_MESSAGE_EMPTY`、退出码 `2` 失败（**先于** API Key 检查）。
2. 检查 provider：若传了 `--config` 走配置文件；否则要求 `ASTRARRAY_LITE_API_KEY` 非空，否则以 `LITE_PROVIDER_AUTH_FAILED`、退出码 `4` 失败。
3. `kernel = await createProductKernel(...)`（固定 `sessionId: "cli-session"`、`projectIdentifier: "cli-project"`、状态目录 `.astarray-lite`、权限画像来自 `--profile` 默认 `balanced`；有 `ASTRARRAY_LITE_API_KEY` 时也会同时挂上默认图片编辑 provider，模型 ID 取 `ASTRARRAY_LITE_IMAGE_MODEL` 默认 `gpt-image-1`）。
4. `await kernel.start()`：加工作区锁、跑崩溃恢复、加载任务。如果另一个进程已经在同一工作区运行 Lite 内核且锁未陈旧，会以 `LITE_LOCK_HELD`、退出码 `1` 失败。
5. `await kernel.submitUserMessage({ text: prompt })` 把消息持久化到 inbox journal。
6. `const result = await kernel.runOnce()`：**只调用一次 `runOnce()`**，然后进 `finally` 执行 `await kernel.stop()` 释放锁和挂起审批。

### 一次 `run` 只做一次 `runOnce` 的影响

- **只跑一轮模型 turn（内部最多 12 次模型迭代 / 40 次工具调用）**：如果模型用工具 `task_insert` 把一项工作拆进了 pending 任务队列，这次 `runOnce` 处理完用户消息后就会结束进程，不会继续后台跑任务队列里的任务。后续后台任务需要宿主调用 `runLoop` 或多次 `runOnce` 推进。
- **旧队列消息排在你的新消息前面**：`UserInbox.admitNext()` 总是挑最早的 `queued` 消息。如果上次运行崩溃或模型回复前退出导致 `.astarray-lite` 里还留着未处理的旧消息，这次 `run "新指令"` 提交的“新指令”排在队尾，这一次唯一的 `runOnce()` 执行的可能是**更早的那条旧消息**（返回的文本也是旧消息的回复）。处理方式：
  - 再执行一次 `run`（每次只会推进一个轮次），直到新消息被处理；
  - 或在脚本里查看输出是否对应你的指令；嵌入宿主应使用 `ProductKernel` 循环驱动，而不是每次新建进程只跑一次 `runOnce`。

### 纯文本与 `--json` 模式

- 默认非 JSON 模式：直接把模型的最终回复文本打到 stdout（`result.text` 为空时打印 `(<outcome>)`，例如 `(completed)` 或 `(max-iterations)`）。工具执行细节**不会**打到终端，要看工具细节可加 `--json`（也只有 `toolCallCount` 摘要计数，详细工具列表在 `turn.finished` 事件里）或用诊断 API。
- `--json` 模式：stdout 只有一行紧凑 JSON（末尾一个换行），例如实测：

  ```json
  {"ok":true,"kernel":"lite","command":"run","mode":"execute","outcome":"completed","text":"你好，Lite 已连接","toolCallCount":0}
  ```

  失败时：

  ```json
  {"ok":false,"kernel":"lite","error":{"code":"LITE_PROVIDER_AUTH_FAILED","message":"..."}}
  ```

  **脚本里解析时注意**：
  - 所有输出（包括错误）都在 **stdout**，`stderr` 为空；判断失败要看 `$LASTEXITCODE` / `exitCode` 非 0 或 JSON 的 `ok === false`。
  - 未知 `--flag` 和非法 `--profile` 属于“解析期错误”，即使没加 `--json` 也返回 JSON 字符串（实测确认）。写解析器最稳妥的做法：先按退出码非 0 判断失败，再尝试 `JSON.parse(stdout)`，失败则按纯文本 `error: <code>: <msg>` 处理。
  - 工具调用被审批拒绝时 CLI 仍可能退出 `0` 且 `outcome: "completed"`（模型把“被拒绝”解释成了回复）。如果自动脚本要求“必须真的写文件/跑 shell 成功”，建议加 `--yes`（见下）并在业务侧检查产物文件是否存在，或嵌入内核订阅 `turn.finished` 事件检查 `toolCalls[].isError`。

### 非交互式 CLI 审批行为（`--yes` 与 `--profile`）

Lite CLI 没有交互式 y/n 提示：它构造 `ProductKernel` 时写死了审批回调 `async () => parsed.allowTools ? "allow-session" : "deny"`。也就是：

| 命令参数 | 遇到画像为 `ask` 的工具（如 `balanced` 下的 `write_file`、`shell`） | 遇到画像为 `deny` 的工具（如 `safe` 下的 `write_file`） |
|---|---|---|
| 不传 `--yes`（默认） | 自动返回 `deny`，工具不执行，把拒绝结果反馈给模型 | 权限层直接 `deny`，连审批回调都不会调用 |
| 传 `--yes` | 自动返回 `allow-session`（仅对相同规范化参数在 10 分钟会话授权内免重复问，CLI 单轮通常只执行一次所以等价于放行） | **依然拒绝**（画像 `deny` 不会被 `--yes` 改成放行） |

组合示例（`--yes` 只在非 `--config` 执行时按 `--profile` 组合生效）：

```powershell
# balanced（默认）：允许读取，写入和 shell 会尝试请求审批并被 --yes 放行
node dist/cli/main.js --kernel lite run --yes --profile balanced "新建 hello.txt，内容写 hello"

# safe：写文件在权限矩阵里是 deny，加了 --yes 也写不进去（实测返回模型解释权限被拒，退出码 0）
node dist/cli/main.js --kernel lite run --yes --profile safe "新建 hello.txt"

# trusted：写文件和 shell 在画像层直接 allow，不需要 --yes 也不触发审批
node dist/cli/main.js --kernel lite run --profile trusted "新建 hello.txt"
```

若使用 `--config product.json`，配置文件里的 `profile` 生效，命令行 `--profile` 被忽略（`--yes` 对 `ask` 项仍然有效）。

## 3. `--enqueue`：名字像持久入队，实际是内存占位

```powershell
node dist/cli/main.js --kernel lite run --enqueue --json --task-id my-task --idempotency req-1 "帮我写周报"
```

实测返回：

```json
{"ok":true,"kernel":"lite","command":"run","mode":"enqueue","result":{"taskIdentifier":"my-task","missionIdentifier":null,"status":"queued","summaryPreview":"帮我写周报"}}
```

**代码真实行为**（`lite-command.ts:168-189` + `facade/lite-application-facade.ts`）：

- 它内部调用 `createLiteApplication`（内存 facade）而不是 `createProductKernel`。
- 不检查 API Key、不连接模型、**不创建 `.astarray-lite` 目录、不写任何任务文件或 inbox journal**（在全新空目录中实测运行后，`.astarray-lite` 目录根本不存在）。
- 返回 `status: "queued"` 后该进程立即退出，内存 Map 随之销毁。下一次运行 `astarray-lite --kernel lite goals` 或 `run` 都看不到这个“入队”任务。
- `--idempotency` 和 `--task-id` 也只在这个内存分支里回显：每次 CLI 调用都新建独立 facade 实例，`--idempotency` 不会跨调用去重。

因此需要**真正持久化任务队列**时不要用 `--enqueue`，改用下面的方式之一：

1. 让 `run` 的模型通过工具 `task_insert` 把任务插入持久化任务队列（任务存到 `.astarray-lite/sequence.json` 和 `tasks/records.json`）；或
2. 嵌入宿主用 `createProductKernel` 创建内核并直接操作导出的 `TaskStore` / `TaskSequenceStore`（见 [embed-kernel.md](embed-kernel.md) 与 [tools-and-modules.md](../reference/tools-and-modules.md)）插入任务后，用 `runLoop` 或多次 `runOnce` 推进后台任务。

## 4. 查看目标列表（`goals`）

```powershell
node dist/cli/main.js --kernel lite goals
node dist/cli/main.js --kernel lite goals --json
```

实测空目录输出：

- 非 JSON：`(no goals)`，退出码 `0`（不创建 `.astarray-lite` 目录）。
- `--json`：`{"ok":true,"kernel":"lite","command":"goals","goals":[]}`。

数据源：读取 `<cwd>/.astarray-lite/sequence.json`（主坏尝试 `.bak`）和 `tasks/records.json`（直接 `fs.readFile` JSON.parse，**不读 `.bak`**，若 `records.json` 损坏会抛 `LITE_STATE_CORRUPT` 退出码 `1`），只投影 `taskStore.list()` 里的 active + pending 任务中 `taskKind === "goal"` 的项，按 `updatedAtIso` 倒序。

输出格式与限制：

- 非 JSON 每行是 `goalState<TAB>title<TAB>goalTaskId`（例如 `pursuing\t发布手册\tgoal-1`），不带 `situation` 和验收标准正文（`projectGoals` 故意只给脱敏摘要字段）。
- JSON 每项是 `LiteGoalProjection`：`{ goalTaskId, title, goalState, status, situationSummary, successCriteriaCount, childTaskCount, pendingChildCount, updatedAtIso }`（当没有传 `childStatuses` 给 `projectGoals` 时，`pendingChildCount` 默认等于 `childTaskIds.length`）。
- **已完成的 goal 不会出现在 `goals` 里**：因为 `TaskStore.list()` 只返回 `activeTaskId` 和 `pendingTaskIds` 中的记录。实测把一个 goal `finishActive({ status: "done" })` 完成后，磁盘 `records.json` 里仍有记录，但 `goals` 输出立刻变回 `(no goals)`。

## 5. 生成诊断包（`diagnostics`）

```powershell
# 默认输出到 <当前目录>\.astarray-lite\diagnostics.json
node dist/cli/main.js --kernel lite diagnostics

# 指定输出文件 + JSON 结果
node dist/cli/main.js --kernel lite diagnostics --json --out .\diag.json
```

实测返回：

- 非 JSON：输出目标文件的**绝对路径**单行。
- `--json`：`{"ok":true,"kernel":"lite","command":"diagnostics","path":"<绝对路径>"}`。

`diagnostics` 的具体内容与根 README 的概括有差异（以代码为准）：

| 字段 | CLI `diagnostics` 实际写入的值 |
|---|---|
| `kernelStatus` | 读取 `<cwd>/.astarray-lite/state.json` 的 `status`（若主文件 JSON 语法坏会读 `.bak`；若不存在文件则默认 `"idle"`）。因为内核运行时从不更新 `state.json`，首次启动恢复后它保持 `"booting"`，所以真实 `run` 之后再跑 CLI `diagnostics`，看到的 `kernelStatus` 往往是 `"booting"`（已实测验证） |
| `metrics` | 每次新建一个空 `LiteMetrics`，只设一个 gauge `tasks.pending = sequence.pendingTaskIds.length`，所以 `counters: {}`、`histograms: {}`（**不读取磁盘上的 `metrics.jsonl`**，也没有 `turns` 计数） |
| `recentEvents` | **恒为 `[]`**（代码写死传空数组，不读任何历史事件日志文件） |
| 其他字段 | `schemaVersion: 1`、`generatedAtIso`（当前时间）、`packageName: "astarray-lite"`、`packageVersion`、`sessionId: null`、`projectIdentifier: null`（CLI 没传这两个参数给 `buildDiagnosticBundle`）、`environment: { platform, nodeVersion }` |

整个 bundle 写入前经过 `redactValue` 脱敏（秘钥与绝对路径脱敏、敏感键名替换），输出文件通过 `writeJsonAtomic` 原子写并在覆盖旧文件时保留 `diagnostics.json.bak`。

如果你要**包含真实运行计数器和最近事件**的诊断包，应在嵌入宿主中调用 `await kernel.exportDiagnostics(filePath)`（`ProductKernel` 方法）：它会取运行时内存里累计的 `turns`/`turn.duration.ms` 指标、当前 snapshot status（真实的 `idle`/`running`/`paused`）和内核最近缓存的最多 50 条事件（含 `turn.finished` 的文本与工具调用摘要，经过 `redactValue` 脱敏——注意 `redactValue` 会把键名含 `key`/`token` 的字段整体替换为 `"[REDACTED]"`，且 `turn.finished` 事件的 `text` 是模型回复正文，诊断包分享前仍建议人工过一遍）。
