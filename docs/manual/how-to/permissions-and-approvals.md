# 操作指南：审批与权限模式切换

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

核实来源：`src/permissions/capabilities.ts`、`src/permissions/permission-service.ts`、`src/product/product-kernel.ts`、`src/cli/lite-command.ts`、`src/product/approval-broker.ts`、`src/product/gui-adapter.ts`，并实测了关键分支。

审批链路的完整内部原理见 [explanation/approval-pipeline.md](../explanation/approval-pipeline.md)，本篇聚焦“怎么配、怎么切、怎么在 UI 里弹窗裁决”。

## 1. 三档权限画像的真实默认矩阵（与根 README 有出入，以此表为准）

`LITE_PROFILE_MATRIX`（`src/permissions/capabilities.ts`）定义 10 种 `LiteCapabilityId` 在三档 profile 下的默认决策：

| capability（能力类别） | `safe` | `balanced`（默认） | `trusted` | 默认内置工具对应关系 |
|---|---|---|---|---|
| `fs.read` | `allow` | `allow` | `allow` | `read_file`、`list_directory`、`read_document`、`read_image` |
| `fs.write` | **`deny`** | **`ask`** | `allow` | `write_file`、`replace_in_file`、`write_document`、可选的 `image_edit` |
| `fs.delete` | `deny` | `deny` | `allow` | 默认 17 个内置工具中没有 `fs.delete` 工具（仅宿主自定义工具映射到此能力时相关） |
| `process.shell` | `deny` | `ask` | `allow` | `shell`（MCP 非只读工具默认也映射到此能力） |
| `network.read` | `deny` | `ask` | `allow` | 默认内置工具没有映射到它（自定义/MCP 工具显式指定 capability 时相关） |
| `monitor.create` | `deny` | `ask` | `allow` | 默认未注册 monitor 工具，映射表预留 |
| `monitor.control` | `deny` | `allow` | `allow` | 同上，映射表预留 |
| `task.manage` | **`allow`** | `allow` | `allow` | 所有任务工具（`task_insert`/`task_update`/`task_complete` 等）和回复工具 `reply_user`/`mark_user_message` |
| `tool.install` | `deny` | `deny` | `deny` | 属于 `USER_ONLY_CAPABILITIES`：模型来源调用时**无条件 `deny`**（`source: "user-only"`），profile 或 `setToolPermission` 都救不了 |
| `tool.delete` | `deny` | `deny` | `deny` | 同上，模型不可调用 |

需要特别注意的三点（均与直觉或旧 README 不同）：

1. `safe` 档下写入和 shell 是 **`deny`（直接拒绝）**，**不是**“询问后放行”。实测 `run --profile safe --yes` 让模型写文件，权限回调根本不会被触发，工具直接返回 `permission denied`（作为工具结果给模型，模型解释后退出码仍为 `0`）。
2. `balanced` 档下普通写文件（`fs.write`）也是 `ask`，并非 README 说的“常见读写放行”。想让写文件不用每次问，要么用参数规则允许特定目录，要么用 `setToolPermission` 覆盖，要么在宿主审批 UI 里选 `allow-session`（只豁免相同参数）或 `setToolPermission("write_file", "allow")`（对 write_file 整个工具豁免）。
3. `task.manage` 在三档里全是 `allow`，所以即使在 `safe` 档，模型仍可自由插入任务、修改任务、写 `reply_user` 回复用户。`reply_user` 的 `toolClass` 标为 `readonly` 也会主动触发权限回调吗？不会——`task.manage` 为 `allow` 时直接执行，不进入审批。

## 2. 通过 CLI 使用权限画像

### 不带 `--config` 的 `run`

```powershell
# 默认 balanced：写文件和 shell 会进入 ask，没有 --yes 则审批回调直接返回 deny
node dist/cli/main.js --kernel lite run "新建 a.txt 内容 hi"

# 加 --yes：ask 项的审批回调返回 allow-session，文件能写入（balanced 下实测成功）
node dist/cli/main.js --kernel lite run --yes --profile balanced "新建 a.txt 内容 hi"

# safe 档：写文件画像为 deny，--yes 也无效（实测文件未创建，模型最终回复中包含 permission denied）
node dist/cli/main.js --kernel lite run --yes --profile safe "新建 a.txt 内容 hi"
```

CLI 里持久化权限覆盖文件 `.astarray-lite/permissions.json` **也会生效**：因为 CLI 调 `createProductKernel` 时 `PermissionService` 会 `load()` 同一工作区下的 `permissions.json`。如果你之前用嵌入代码对该项目写过 `setToolPermission("write_file", "allow")`，之后在这个目录跑 CLI `run` 时 `write_file` 会按 `allow` 直接放行（无需 `--yes`）——排查“为什么这次没问就执行了”时记得检查该文件。

### 带 `--config` 的 `run`

```powershell
node dist/cli/main.js --kernel lite run --config product.json --yes "你的指令"
```

- 权限画像完全由 `product.json` 的 `profile` 字段决定，**`--profile` 命令行参数在这里被忽略**（实测：config 写 `trusted`，CLI 传 `--profile safe`，仍然按 `trusted` 自动放行写文件）。
- `--yes` 依然生效（`--config` 分支也传入了同一个 `approvalHandler`：有 `--yes` 返回 `allow-session`，没有返回 `deny`）。

## 3. 在嵌入宿主中切换权限模式与细粒度规则

### 3.1 切换 profile 的方式与限制

- **创建时指定**：`createProductKernel({ ..., profile: "safe" })`（不传默认 `balanced`）。
- **运行时切换**：`ProductKernel` 接口**没有 `setProfile()` 方法**（底层 `PermissionService` 有 `setProfile`，但 `ProductKernelImpl` 没有转发暴露它）。因此用 `ProductKernel` 时如需切换档位：
  - 方案 A（推荐用于显式模式切换按钮）：先 `await kernel.stop()` 释放当前实例锁和运行态，再用**同一个** `stateDirectory`/`workspaceRootPath` 和新的 `profile` 调 `createProductKernel` 重新创建并 `start()`（inbox 队列、任务队列、持久化 `permissions.json` 都会保留；内存中的 pending 审批和 session grants 会清空）。不要同时 `start` 两个实例（第二个会拿锁失败 `LITE_LOCK_HELD`）。
  - 方案 B（无重启热切单个行为）：用下面 3.2 的 `setToolPermission` / `setToolArgumentRules` 覆盖具体工具决策。`queryPermissionCapabilities().profile` 仍会显示创建时的原始 profile 名，但每个工具的 `decision` 和 `decisionSource` 会反映覆盖结果。

### 3.2 单工具决策覆盖（`setToolPermission`）

```js
// 让 write_file 不再需要询问（持久化到 permissions.json，跨重启生效）
await kernel.setToolPermission("write_file", "allow");

// 把 shell 设为无论画像如何都直接拒绝（tool 显式 deny 优先级高于参数规则和 profile）
await kernel.setToolPermission("shell", "deny");

// 恢复为跟随 profile 默认矩阵
await kernel.setToolPermission("write_file", null);
```

工具决策的完整优先级（`PermissionService.evaluate`）：

1. 工具未注册（`unknown-tool`）或 capability 无法映射（`unmapped`）→ `deny`；
2. 模型调用 `tool.install` / `tool.delete`（`user-only`）→ `deny`（不可覆盖）；
3. 该工具的持久化 `decision === "deny"` → `deny`；
4. **参数规则**（见 3.3，多条命中取最严 `deny > ask > allow`）；
5. 该工具的持久化 `decision`（`allow` 或 `ask`，覆盖画像）→ 否则用 `profile` 矩阵；
6. 最终决策若是 `ask`：先查 session grant（相同 capability + 规范化参数 sha256 + 相同 `policyVersion`，默认 10 分钟内未过期则直接放行），未命中才真正发起审批。

**生效副作用**：每次调用 `setToolPermission` 或 `setToolArgumentRules` 都会让 `revision` +1（`policyVersion` 变为 `pv-<新revision>`），并**作废所有当前 pending 审批**（返回给 UI 的 `decidePermissionApproval` 状态为 `stale`），同时**清空全部 session grants**。这是防止旧规则下批准的请求在新规则下继续执行的安全设计，UI 收到 `stale` 时应提示“策略已变更，请重新发起审批”。

### 3.3 参数规则（`setToolArgumentRules`）：只放行安全子集

不想把整个 `write_file` 放开，只想自动放行写入 `docs/` 目录下的文件，其他路径仍询问：

```js
await kernel.setToolArgumentRules("write_file", [
  {
    ruleId: "allow-docs-dir",
    argument: "path",             // write_file schema 顶层参数名
    operator: "path-under",       // 路径必须在 value 目录之下
    value: "docs",                // 工作区相对目录（不能是绝对路径或 ..）
    decision: "allow",
  },
  {
    ruleId: "deny-backup-files",
    argument: "path",
    operator: "pattern",          // 字符串正则匹配（u 标志）
    value: "\\.bak$",
    decision: "deny",
  },
]);
```

要点：

- 规则校验针对**真实注册工具的 JSON schema**：`argument` 必须是该工具 `properties` 里的顶层字段，不存在的字段、嵌套字段（含 `.` 或 `/`）、不支持的类型组合会抛 `LITE_PERMISSION_RULE_UNSUPPORTED`；值类型/正则/`ruleId` 重复等问题抛 `LITE_PERMISSION_RULE_INVALID`。
- **多条匹配取最严**（`deny > ask > allow`），与数组先后顺序无关（只有同严格度平局才保留先写的规则）。所以同时命中 `allow` 和 `deny` 时 `deny` 胜出。
- `path-under` 在 Windows 上路径比较不区分大小写（规范化时转小写），且拒绝 `..` 和绝对路径，安全地限制在目录前缀内（`docs` 匹配 `docs` 本身和 `docs/...`，不会误匹配 `docs-secret/x`）。
- 工具未注册时调用 `setToolArgumentRules` 抛 `LITE_TOOL_NOT_FOUND`。

### 3.4 权限配置损坏时的兜底

`permissions.json` 被手工改坏（非法 JSON 且 `.bak` 也坏、ruleId 重复等）时，内核启动**不会崩**，`PermissionConfigStore` 会回退为 `{ tools: {} }` 空配置——也就是所有工具退回 `profile` 默认矩阵。嵌入宿主启动后务必检查一次：

```js
const snap = kernel.queryPermissionCapabilities();
if (snap.configStatus === "corrupt") {
  console.warn("permissions.json 损坏，已回退为权限画像默认矩阵。revision =", snap.revision);
}
```

可用状态值：`"ok"`（正常）、`"missing"`（从未写过，按 profile 默认）、`"recovered-from-backup"`（主文件损坏，从 `.bak` 恢复读取）、`"corrupt"`（回退空配置）。调用一次成功的 `setToolPermission` / `setToolArgumentRules` 会重写有效文件并把状态恢复为 `"ok"`。

## 4. 在宿主/UI 中实现交互式审批

下面两种方式二选一（不要混用两边的 ID）。完整可运行的验证脚本见 [教程 02](../tutorials/02-approval-and-recovery.md)。

### 方式 A：直接用 `PermissionService` 内置队列（无需额外类）

不传 `approvalHandler` 给 `createProductKernel`。工具需要 `ask` 时，`runOnce()` 的 Promise 会一直挂起等待，直到你裁决或超时（默认 300 秒，`ProductKernelOptions.approvalTimeoutMilliseconds` 可调）。

```js
// 伪代码模式（教程 02 有完整可运行版本）
const kernel = await createProductKernel({
  workspaceRootPath,
  sessionId: "s1",
  projectIdentifier: "p1",
  provider,
  profile: "balanced",
  approvalTimeoutMilliseconds: 120_000,
  // 不传 approvalHandler
});

await kernel.start();
await kernel.submitUserMessage({ text: "帮我写个文件" });
const turnPromise = kernel.runOnce();

// 在另一个 UI 轮询/触发器中：
const pending = kernel.listPermissionApprovals();
if (pending.length > 0) {
  const req = pending[0];
  // req: { requestId: "ask_...", toolName, capability, safePreview, argumentsDigest, scope, policyVersion, expiresAtIso, ... }
  // 展示 req.toolName 与 req.safePreview，用户点击按钮后：
  const result = kernel.decidePermissionApproval(req.requestId, "allow-once"); // 或 "allow-session" / "deny"
  // result.status: "approved" | "denied" | "already-decided" | "expired" | "stale" | "unknown"
}

const turn = await turnPromise;
```

轮询间隔建议 100–500 ms（或者在 UI 渲染帧/定时器里检查 `listPermissionApprovals().length`）。`listPermissionApprovals` 是纯同步内存读取，开销很小。

### 方式 B：用 `ApprovalBroker` + `ProductGuiAdapter`（适合桌面 GUI 端口）

适合宿主 UI 只认 `ProductGuiPort` 接口的场景。优点是自带 `subscribe` 列表变更推送和超时管理：

```js
import {
  ApprovalBroker,
  ProductGuiAdapter,
  createProductKernel,
} from "astarray-lite";

const broker = new ApprovalBroker({ timeoutMilliseconds: 120_000 }); // 传 0 表示永不超时
const kernel = await createProductKernel({
  workspaceRootPath,
  sessionId: "s1",
  projectIdentifier: "p1",
  provider,
  profile: "balanced",
  approvalHandler: broker.handler, // 关键：把 broker.handler 接进来
});
const gui = new ProductGuiAdapter({ kernel, approvals: broker });

await kernel.start();

// UI 订阅审批列表变化（订阅时先手动读一次初始列表）
let currentApprovals = broker.list();
const sub = broker.subscribe((list) => {
  currentApprovals = list;
  renderApprovalCards(list); // 自定义 UI 函数
});

// 用户在弹窗点击“允许一次”时：
// broker 的 id 是 UUID，通过 gui.resolveApproval 或 broker.resolve 裁决
gui.resolveApproval(approvalId, "allow-once");

// 关闭窗口/卸载页面时：
sub.unsubscribe();
// 停止内核时（或宿主退出前）清理未决审批，避免 Promise 悬挂：
broker.clear();
await kernel.stop();
```

**为什么不要混用两套列表**：使用 `broker.handler` 时，`PermissionService` 内部也会生成一条 `ask_...` pending 项（`gui.listPermissionApprovals()` 能看到），同时 `ApprovalBroker` 里有一条 UUID 项（`gui.queryApprovals()` 能看到）。它们的 ID 不一样！如果你把两边都展示出来，用户会看到两条重复审批卡；如果用户在 `gui.listPermissionApprovals()` 上用 `decidePermissionApproval` 把内部 `ask_...` 项批了，**`ApprovalBroker` 里那条 UUID 卡片并不会消失**（因为 broker 的 Promise 还在等 `broker.resolve` 调用，最终由 broker 的超时兜底成 deny）。所以一定要选定一种队列从头到尾操作：

- 选 `ApprovalBroker`：展示 `queryApprovals()`/`broker.subscribe`，裁决只调 `resolveApproval(id, decision)` / `broker.resolve`。
- 选内置队列：不要把 `broker.handler` 传给 `approvalHandler`，展示 `listPermissionApprovals()`，裁决只调 `decidePermissionApproval(requestId, decision)`。

### 超时与 `LITE_PERMISSION_TIMEOUT` 的实际表现

在 `PermissionService` 链路（上述 A/B 两方式底层都是它）中：

- 审批超过 `approvalTimeoutMilliseconds`（默认 300,000 ms）未裁决时，请求被标记 `expired`，`requestApproval` Promise 以 **`false`** resolve（不 reject）。
- `ToolExecutor` 拿到 `false` 后生成 B 层工具结果 `errorCode: "LITE_PERMISSION_DENIED"`、`errorMessage: "permission denied by user"`，回喂给模型——所以超时拒绝和人工点拒绝在工具错误码上是一样的，都在工具层不直接让 CLI 非零退出。
- `LITE_PERMISSION_TIMEOUT`（对应退出码 4 若冒泡到顶层）只在 `ToolExecutor` 的 `requestApproval` 钩子抛异常/reject，或独立旧组件 `PermissionAskStore.resolve` 手动裁决已过期条目时出现。
- 若 `kernel.stop()` 被调用（如宿主关闭窗口或取消内核），`permissions.cancelPending()` 会把所有 pending 审批置为 `stale`（`source: "policy"`）并 `resolve(false)`，挂起的工具调用随即收到拒绝反馈结束。

## 5. 审批安全建议

1. **谨慎使用 `allow-session`**：它的含义是“相同能力 + 完全相同的规范化参数摘要（sha256）在 10 分钟内不再问”，并不是“本次会话内这个工具随便用”。但因为参数摘要包含 `content` 全文，对 `write_file` 选 `allow-session` 后模型换写 `a.txt` 的其它内容仍需要重新审批。若你想减少弹窗疲劳，写权限规则（限定目录 `path-under` 或扩展名 `pattern`）通常比 `allow-session` 更符合预期。
2. **`safePreview` 的展示与保密**：它已经把常见 API Key 模式替换为 `[REDACTED]`，并把 `C:\...` 绝对路径替换为 `[path]`、长度截断到 500 字符，适合弹窗展示。但其中仍包含相对路径和模型要写入的文件内容、shell 命令全文——不要把它无条件打进公开日志或发给第三方。
3. **自定义工具务必显式写 `capability`**：写文件类设 `"fs.write"`、只读类设 `"fs.read"`、执行命令类设 `"process.shell"`。不设 `capability` 又不在 `DEFAULT_TOOL_CAPABILITY` 名字表里的自定义工具会被 `PermissionService` 以 `unmapped` 直接 `deny`，表现很像“怎么审批通过都执行不了”。
