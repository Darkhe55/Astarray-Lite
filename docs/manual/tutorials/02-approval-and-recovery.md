# 教程 02：审批交互与恢复中断任务

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

本教程用两个**完全离线、无需真实 API Key、可在本地重复运行验证**的脚本带你走通：

1. 交互式审批：模型想写文件时被权限层挂起 → 宿主查询 pending 审批列表 → 分别演示“允许一次（allow-once）”和“拒绝（deny）”两种裁决及工具反馈。
2. 中断任务恢复：子进程模拟崩溃（不执行 `kernel.stop()` 直接退出，留下锁文件和已持久化但未执行的用户消息）→ 新内核实例接管陈旧锁、执行启动恢复（重放 inbox journal）→ 继续处理崩溃前的消息；外加 `state.json` 损坏后从 `.bak` 自动还原。

两个脚本都使用包根导出的 `FakeProvider` 提供确定性模型响应，但**权限拦截、文件工具、审批 Promise、inbox journal、锁接管、备份恢复全部是真实的内核实现**。跑通后把 `FakeProvider` 换成 `OpenAiCompatibleProvider` 即可用于真实模型场景。

## 前置准备

确认你已经按 [教程 01](01-install-and-first-task.md) 第 1 节在 Lite 仓库根目录跑过 `npm run build`，且当前终端位于 **Lite 仓库根目录**。

两个脚本都会放在已 gitignore 的 `.tmp/manual-tutorial/` 下运行：

```powershell
New-Item -ItemType Directory -Force -Path .tmp\manual-tutorial | Out-Null
```

（bash 对应：`mkdir -p .tmp/manual-tutorial`。）

---

## 第 1 部分：交互式审批

### 原理速览

当权限画像判定某次工具调用为 `ask`（默认 `balanced` 下的 `write_file`）时：

1. 如果你不传 `approvalHandler`（或者回调本身不替你立即给出最终结果），`PermissionService` 会把请求放进**进程内** `pending` 队列，`runOnce()` 的 Promise 挂起等待。
2. 宿主用 `kernel.listPermissionApprovals()` 查出待审批项（拿到 `requestId`，形如 `ask_...`），把工具名和脱敏预览 `safePreview` 展示给用户。
3. 用户点击按钮后，宿主调用 `kernel.decidePermissionApproval(requestId, decision)`（`decision` 为 `"allow-once"`、`"allow-session"` 或 `"deny"`），模型轮次随即继续。

默认审批超时是 300 秒（`approvalTimeoutMilliseconds` 可改）。超时后按拒绝处理（工具收到 `permission denied by user`）。

### 实操：保存并运行审批脚本

新建文件 `.tmp/manual-tutorial/approval-demo.mjs`，写入以下完整内容：

```js
import { access, mkdir, mkdtemp, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
await mkdir(path.join(root, ".tmp"), { recursive: true });
const { createProductKernel, FakeProvider } = await import(
  pathToFileURL(path.join(root, "dist", "index.js")).href
);

const workspace = await mkdtemp(path.join(root, ".tmp", "lite-approval-"));

const writeToolCall = (callId, filePath, content) => ({
  kind: "tool-calls",
  calls: [
    {
      callId,
      toolName: "write_file",
      argumentsJson: JSON.stringify({ path: filePath, content }),
    },
  ],
});

const provider = new FakeProvider([
  writeToolCall("c-allow", "notes/a.txt", "approved content"), // 第 1 轮模型请求
  { kind: "text", text: "a.txt 写入成功" },                      // 第 1 轮工具结果回喂后模型总结
  writeToolCall("c-deny", "notes/b.txt", "must be blocked"),   // 第 2 轮模型请求
  { kind: "text", text: "b.txt 被拒绝了，我没有写入它" },         // 第 2 轮工具结果回喂后模型总结
]);

async function waitForApproval(kernel, label) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const pending = kernel.listPermissionApprovals();
    if (pending.length > 0) return pending[0];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for pending approval: " + label);
}

const kernel = await createProductKernel({
  workspaceRootPath: workspace,
  sessionId: "approval-tutorial",
  projectIdentifier: "approval-project",
  provider,
  profile: "balanced",
  approvalTimeoutMilliseconds: 10_000,
  // 故意不传 approvalHandler：审批完全交给下面的宿主裁决代码
});

await kernel.start();
try {
  // —— 场景 1：批准 allow-once ——
  await kernel.submitUserMessage({ text: "写入 notes/a.txt" });
  const turnAPromise = kernel.runOnce(); // 不立即 await，让它在等待审批处挂起

  const reqA = await waitForApproval(kernel, "A");
  console.log("场景 1 待审批：", {
    requestId: reqA.requestId,
    toolName: reqA.toolName,
    capability: reqA.capability,
    safePreview: reqA.safePreview,
  });

  const decisionA = kernel.decidePermissionApproval(reqA.requestId, "allow-once");
  const turnA = await turnAPromise;
  const contentA = await readFile(path.join(workspace, "notes", "a.txt"), "utf8");
  console.log("场景 1 裁决与结果：", {
    decisionStatus: decisionA.status,
    outcome: turnA.outcome,
    text: turnA.text,
    fileContent: contentA,
  });

  // —— 场景 2：拒绝 deny ——
  await kernel.submitUserMessage({ text: "写入 notes/b.txt" });
  const turnBPromise = kernel.runOnce();

  const reqB = await waitForApproval(kernel, "B");
  const decisionB = kernel.decidePermissionApproval(reqB.requestId, "deny");
  const turnB = await turnBPromise;
  const existsB = await access(path.join(workspace, "notes", "b.txt")).then(
    () => true,
    () => false,
  );
  console.log("场景 2 裁决与结果：", {
    decisionStatus: decisionB.status,
    outcome: turnB.outcome, // 注意仍然是 completed，因为模型收到了拒绝反馈并给出了文本回复
    toolCalls: turnB.toolCalls,
    bFileExists: existsB,
    text: turnB.text,
  });
} finally {
  await kernel.stop();
}
```

在 Lite 仓库根目录运行：

```powershell
node .tmp/manual-tutorial/approval-demo.mjs
```

实测（`requestId` 与时间每次不同）会得到这样的结果：

- **场景 1**：打印待审批对象（`requestId` 以 `ask_` 开头，`safePreview` 形如 `write_file {"content":"approved content","path":"notes/a.txt"}`），随后 `decisionStatus` 为 `"approved"`、`outcome` 为 `"completed"`，`notes/a.txt` 文件真实写入，内容 `"approved content"`。
- **场景 2**：`decisionStatus` 为 `"denied"`，`b.txt` **没有生成**（`bFileExists: false`），但 `turnB.outcome` 是 `"completed"`！同时 `toolCalls[0]` 里能看到：

  ```json
  {
    "toolName": "write_file",
    "argumentsJson": "{\"path\":\"notes/b.txt\",\"content\":\"must be blocked\"}",
    "outputText": "permission denied by user",
    "isError": true
  }
  ```

**从这个输出记住两个核心结论**：

1. **拒绝的工具结果会反馈给模型**：模型随后给了文本回复，所以 `turn.outcome` 是 `"completed"`、进程退出码也是 `0`。宿主 UI 如果需要知道“用户拒绝了某次写入”，应检查 `turn.toolCalls` 里 `isError: true` 的记录（或在 `turn.finished` 事件里订阅），不要只检查 `outcome`。
2. **`allow-session` 与 `allow-once` 的区别**：本例用的是 `allow-once`，下一次相同工具+参数仍会请求审批。若传 `"allow-session"`，只有**参数摘要（规范化后的参数 sha256）完全相同**的后续调用才在默认 10 分钟内免问（换个文件路径或内容都会重新触发审批）；持久化改动权限可用 `kernel.setToolPermission("write_file", "allow")` 或参数规则（见 [权限与审批指南](../how-to/permissions-and-approvals.md)）。

### 如果你的桌面 UI 想用 `ApprovalBroker` 弹窗订阅模式

上面例子没有传 `approvalHandler`，如果你用了 `ApprovalBroker`，写法变成：

- 创建 `const broker = new ApprovalBroker({ timeoutMilliseconds: 60_000 });`
- `createProductKernel` 时传 `approvalHandler: broker.handler`；
- 创建 `const gui = new ProductGuiAdapter({ kernel, approvals: broker })`；
- UI 订阅 `broker.subscribe((list) => ...)` 渲染 `list` 中的卡片（每项的 `id` 是 UUID，不是 `ask_...`），用户点按钮时调 `gui.resolveApproval(id, "allow-once")`。

用这种方式时**不要再把 `listPermissionApprovals()` 里的 `ask_...` 项画成另一组卡片**——那是内部队列对应的同一次请求，混用两套 ID 会导致重复弹窗或点了按钮卡片不消失（原理见 [审批链路](../explanation/approval-pipeline.md) 第 4 节）。`ApprovalBroker` 路径我们也已实际运行验证（批准 `shell` 执行后 `turn.outcome` 为 `"completed"`）。

---

## 第 2 部分：恢复中断的任务（含进程崩溃与锁残留）

### 原理速览

Lite 的用户消息队列是**事件溯源（event-sourced）**持久化的：

- 每次 `submitUserMessage` 会先向 `.astarray-lite/inbox/journal.jsonl` 追加一条 `enqueue` 事件并 fsync 落盘。如果进程随后被杀掉，这条消息**不会丢**。
- 重启新内核实例时 `start()` 默认执行 `recoverLiteState`：
  1. 修复/校验 `state.json`（主文件损坏时可从 `.bak` 恢复）；
  2. 修复/校验 `sequence.json`（任务队列）；
  3. 重放 `inbox/journal.jsonl` 重建内存消息列表与 `index.json`。
- 下一次 `runOnce()` 时，内核先找 `admitted`（已准入但未解决）的消息，找不到就找队首 `queued` 消息并准入执行——于是崩溃前的用户消息被自动捡起来继续跑。

需要注意锁：崩溃的进程不会执行 `stop()` 释放 `locks/kernel.lock`，新实例需要等锁“过期变陈旧”（默认 30 秒）后才能接管。本教程为了几秒内跑完，把演示用的 `lockStaleAfterMilliseconds` 故意设为 `50` ms 并等待 100 ms；正式环境不建议把阈值设得这么短。

### 实操：保存并运行恢复脚本

新建文件 `.tmp/manual-tutorial/recovery-demo.mjs`，写入以下内容：

```js
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
await mkdir(path.join(root, ".tmp"), { recursive: true });
const distUrl = pathToFileURL(path.join(root, "dist", "index.js")).href;
const { createProductKernel, FakeProvider, recoverLiteState, resolveLitePaths, writeJsonAtomic } =
  await import(distUrl);

const workspace = await mkdtemp(path.join(root, ".tmp", "lite-recovery-"));

// 1. 写一个“会崩溃的子进程”脚本：start + submitUserMessage 后不 stop 直接 process.exit(1)
const childScript = path.join(workspace, "crasher-child.mjs");
await writeFile(
  childScript,
  `import { pathToFileURL } from "node:url";
const [distUrl, workspace] = process.argv.slice(2);
const { createProductKernel, FakeProvider } = await import(distUrl);
const kernel = await createProductKernel({
  workspaceRootPath: workspace,
  sessionId: "crash-session",
  projectIdentifier: "crash-project",
  provider: new FakeProvider([{ kind: "text", text: "子进程本不该执行到这里" }]),
});
await kernel.start();
const receipt = await kernel.submitUserMessage({
  text: "崩溃前提交、尚未执行的用户任务",
  idempotencyKey: "recover-me-1",
});
process.stdout.write(JSON.stringify({ queuedMessageId: receipt.messageId, lockPid: process.pid }) + "\\n");
// 故意不调用 kernel.stop()，直接退出，模拟进程崩溃：锁文件和 queued 消息都会留在磁盘上
process.exit(1);
`,
  "utf8",
);

const child = spawnSync(process.execPath, [childScript, distUrl, workspace], {
  encoding: "utf8",
});
if (child.status !== 1 || child.stdout.trim() === "") {
  throw new Error("child did not simulate crash as expected: " + JSON.stringify(child));
}
const childInfo = JSON.parse(child.stdout.trim());
console.log("1. 子进程已模拟崩溃退出，遗留消息 ID：", childInfo.queuedMessageId, "PID：", childInfo.lockPid);

const lockFile = path.join(workspace, ".astarray-lite", "locks", "kernel.lock");
const lockStillExistsAfterCrash = await access(lockFile).then(() => true, () => false);
console.log("   崩溃后锁文件仍残留在磁盘上：", lockStillExistsAfterCrash);

// 2. 稍等 100ms，用很短的 stale 阈值让新实例接管残留锁（正常默认阈值是 30_000ms）
await new Promise((resolve) => setTimeout(resolve, 100));

const kernel2 = await createProductKernel({
  workspaceRootPath: workspace,
  sessionId: "crash-session",
  projectIdentifier: "crash-project",
  provider: new FakeProvider([
    { kind: "text", text: "恢复后的内核已经完成了你崩溃前的任务。" },
  ]),
  lockStaleAfterMilliseconds: 50, // 仅本演示调小，便于立即触发陈旧锁接管
  profile: "safe",               // 本例模型只返回文本，不需要审批
});

await kernel2.start();
try {
  const beforeTurn = await kernel2.getSnapshot();
  const turn = await kernel2.runOnce();
  const history = await kernel2.queryHistory();
  const afterTurn = await kernel2.getSnapshot();
  console.log("2. 新内核恢复后执行结果：", {
    statusAfterStart: beforeTurn.status,
    outcome: turn.outcome,
    reply: turn.text,
    historyCount: history.length,
    activeMessageIdAfter: afterTurn.activeUserMessageId,
  });
} finally {
  await kernel2.stop(); // 正常 stop 会释放当前内核持有的锁
}

const lockExistsAfterCleanStop = await access(lockFile).then(() => true, () => false);
console.log("3. kernel2.stop() 后锁文件已正常清理（false 表示已删除）：", lockExistsAfterCleanStop);

// 4. 演示 state.json 主文件损坏后从 .bak 恢复
const paths = resolveLitePaths({
  stateDirectory: ".astarray-lite",
  workspaceRootPath: workspace,
});
// 用 writeJsonAtomic 再写一次有效 state.json（revision 2）：它发现旧文件已存在，
// 会先把被覆盖前的旧版本（此时磁盘上是 recoverLiteState 默认创建的 revision 1）备份为 state.json.bak
const validState = {
  schemaVersion: 1,
  revision: 2,
  status: "idle",
  updatedAtIso: new Date().toISOString(),
};
await writeJsonAtomic(paths.stateFile, paths.stateBackupFile, validState);

// 人为破坏主 state.json（写成非法 JSON），.bak 保存的是上一份（revision 1）有效备份
await writeFile(paths.stateFile, "{ this is broken json", "utf8");

const report = await recoverLiteState({ paths });
const restoredContent = JSON.parse(await readFile(paths.stateFile, "utf8"));
console.log("4. 主 state.json 损坏后的 recoverLiteState 报告：", {
  healthy: report.healthy,
  stateAction: report.actions.find((a) => a.target === "state"),
  restoredRevision: restoredContent.revision,
});
```

运行命令（Lite 仓库根目录）：

```powershell
node .tmp/manual-tutorial/recovery-demo.mjs
```

预期输出要点（消息 ID、PID 和目录名每次不同，其余结构稳定）：

1. 子进程退出码为 `1`（模拟非零异常退出），打印遗留的 `queuedMessageId`（`msg_...`）；父进程确认 `kernel.lock` **仍残留在磁盘上**（`true`）。
2. 新内核 `kernel2.start()` 成功接管陈旧锁（若阈值未到且未过期，这里本会抛 `LITE_LOCK_HELD`）并执行恢复。`statusAfterStart` 为 `"idle"`；`runOnce()` 返回 `outcome: "completed"`、`reply` 为 `"恢复后的内核已经完成了你崩溃前的任务。"`；`historyCount` 为 `1`（从 `runs/run-1/transcript.jsonl` 读到了落盘回复）；`activeMessageIdAfter` 为 `null`（这条用户消息已被解决并从活动槽释放）。
3. `kernel2.stop()` 正常释放锁后，锁文件已删除（`lockExistsAfterCleanStop` 为 `false`）。
4. 人为破坏 `state.json` 后调用 `recoverLiteState`，`report.healthy` 为 `true`，`state` 阶段的 action 为 `restored-from-backup`（详情 `primary state was corrupt; backup restored`），主文件内容被恢复成 `revision: 1` 的有效状态。**注意 `restoredRevision` 实测是 `1` 而不是 `2`**：因为 `writeJsonAtomic` 的 `.bak` 语义是“本次覆盖前的上一版本”——在写 `revision: 2` 之前磁盘上的主文件还是 `recoverLiteState` 默认创建的 `revision: 1`，所以 `.bak` 里备份的是那份 `revision: 1`。`.bak` 总是落后主文件一代，这是设计使然（保证主文件写坏时有一份最近可读的旧状态兜底）。

### 真实中断场景的注意事项（必读）

上面的恢复演示是一条只返回文本的消息，重放是干净的。如果你的任务在崩溃前已经**执行过副作用工具**（例如已经写了半个目录的文件、调用过外部 webhook），当前 Lite 版本的恢复机制有以下边界：

1. **重放粒度是整条用户消息，不是断点工具级续跑**：只要这条消息在 inbox 里还是 `admitted`（已准入但未写 `resolve` 事件），重启后 `runOnce` 会把这条消息从头重新发给模型跑一遍。内核不会自动跳过“上次已经执行成功的某个工具”。
2. **预留了但尚未触发的非幂等保护码**：`LITE_ERROR_CODES` 里有 `LITE_NON_IDEMPOTENT_OUTCOME_UNKNOWN`，但源码里没有任何地方抛出或返回它。所以如果你担心重复执行不可重做的外部动作（如发邮件、扣款、下单）：
   - 在宿主自定义工具 handler 内部实现业务幂等键（例如记录已处理过的 `callId`/业务订单号到外部事务存储，重复执行直接返回上次结果）；
   - 或对该类工具维持权限 `ask` 并在规则/审批时人工确认；
   - 不要指望内核自动阻止重复副作用。
3. **恢复不等于续写 `state.json` 的实时状态**：`recoverLiteState` 修的是 `state.json` 文件的 JSON/schema 完整性与默认值，而 `LiteKernelRuntime` 运行时状态保存在内存里，`getSnapshot().status` 才是当前真实状态（`state.json` 磁盘文件可能一直是 `"booting"`）。
4. **journal 损坏是 fail closed**：如果 `inbox/journal.jsonl` 中出现某一行残缺 JSON（例如崩溃恰好发生在写半个字符的极端情况下，正常实现里 `append` 做了 fsync 且有单写串行队列已大幅降低概率），`recoverLiteState` 会抛出 `LITE_RECOVERY_REQUIRED`（`details.cause` 提示 `journal contains an invalid JSON line`），而不是静默忽略坏行。此时应：
   - 不要反复重启碰运气；
   - 先备份整个 `.astarray-lite` 目录留档；
   - 用文本编辑器检查报错中 `details.line` 对应的最后一行残缺记录——若确认只是最后一行未写完且其后没有任何行，可在备份后删掉那一行残行再重启，让它重放到上一条完整记录为止（删行操作属于人工修复手段，务必先备份并只处理最后一行残行；中间行损坏说明日志发生了乱序/空洞，不宜简单跳过）。

## 清理练习文件（可选）

教程的所有脚本、子进程工作区和练习产物都在仓库的 `.tmp/` 下（`.gitignore` 已忽略，不影响 `git status`）。如果想彻底清掉它们：

```powershell
Remove-Item -Recurse -Force .tmp\manual-tutorial, .tmp\lite-practice, .tmp\lite-first-task-*, .tmp\lite-approval-*, .tmp\lite-recovery- -ErrorAction SilentlyContinue
```

## 下一步

- 嵌入到 Electron/桌面后端：读 [how-to/embed-kernel.md](../how-to/embed-kernel.md) 了解 `ProductGuiAdapter`、外置状态目录和自定义工具注册。
- 需要查询每个选项默认值和错误码：查 [reference/kernel-api.md](../reference/kernel-api.md) 与 [reference/errors-and-exit-codes.md](../reference/errors-and-exit-codes.md)。
