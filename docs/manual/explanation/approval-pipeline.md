# 审批链路与安全防线

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

## 1. 工具执行的完整流水线

`ProductKernel` 创建的每个轮次把模型工具调用交给 `ToolExecutor.execute()`（`src/tools/tool-executor.ts`）。顺序固定为：

```text
模型 tool_calls
  │
  ▼
1. registry.require(toolName)         不存在 → LITE_TOOL_NOT_FOUND；已禁用 → LITE_TOOL_DISABLED
  │
  ▼
2. JSON.parse(argumentsJson)          解析失败 → LITE_INVALID_ARGUMENT（"tool arguments are not valid JSON"）
  │
  ▼
3. validateToolArguments(schema, args) 失败 → LITE_TOOL_SCHEMA_INVALID
  │
  ▼
4. scanToolArguments(args)            参数含私钥/sk-/AKIA 等秘钥特征，或路径参数绝对路径/..越界
  │                                   → LITE_SENSITIVE_CONTENT_BLOCKED / LITE_PATH_OUT_OF_WORKSPACE
  ▼
5. PermissionService.authorize()      返回 allow / ask / deny（决策规则见第 2 节）
  │        │
  │        ├─ allow（或命中会话授权）──────────────┐
  │        ├─ deny ──► LITE_PERMISSION_DENIED     │
  │        └─ ask ──► PermissionService.requestApproval()
  │                     ├─ 批准（allow-once / allow-session）──┤
  │                     └─ 拒绝 / 超时 / 回调异常 → LITE_PERMISSION_DENIED
  ▼                                   （注：仅当 requestApproval 钩子本身 reject 时才是 LITE_PERMISSION_TIMEOUT）
6. hooks.createBackup（可选钩子）     ProductKernel 未挂此钩子；文件备份由工具内部完成（见第 6 节）
  │
  ▼
7. 执行 handler（带 AbortController 与超时） 超时（默认 30_000ms，工具 spec 可覆盖）→ LITE_TOOL_EXECUTION_FAILED
  │                                   handler 抛 LiteError → 取其 code；抛其他异常 → LITE_TOOL_EXECUTION_FAILED
  ▼
8. sanitizeToolOutput(outputText)     去 ANSI 转义序列、秘钥正则替换为 [REDACTED]、超长截断（默认 100,000 字符）
  │
  ▼
返回 LiteToolExecutionResult { ok, outputText, errorCode?, errorMessage?, truncated, durationMilliseconds, ... }
```

**最关键的一点**：上面所有“失败”分支（包括权限拒绝）都由 `ToolExecutor` 捕获并包装成 `ok: false` 的结果对象，随后 `LiteKernelRuntime` 把它转成 `{ role: "tool", content: outputText, ... }` 追加给模型。也就是说，工具被拒绝**不会直接终止当前模型轮次**——模型会收到类似 `"permission denied"` 或 `"permission denied by user"` 的工具反馈并决定下一步（通常是向用户解释未能执行）。因此 CLI 看到的 `runOnce()` outcome 仍然可以是 `"completed"`，退出码为 `0`。可通过 `turn.finished` 事件的 `toolCalls[].isError` 或 `runOnce()` 返回值的 `toolCalls` 字段检查具体工具调用是否失败。

## 2. `PermissionService` 的决策优先级

`ProductKernel` 用的是 `PermissionService`（`src/permissions/permission-service.ts`），不是同样导出的 `PermissionManager`（后者见第 7 节）。对模型发起的工具调用（`evaluate` 时 `source` 恒为 `"model"`），优先级从高到低为：

1. **工具是否已注册且显式声明了合法 capability**：`registry.get(toolName)` 不存在 → `deny`（`source: "unknown-tool"`）；`spec.capability` 或 `DEFAULT_TOOL_CAPABILITY[toolName]` 解析不出合法 capability → `deny`（`source: "unmapped"`）。自定义工具若不给 `capability` 且名字不在 `DEFAULT_TOOL_CAPABILITY` 表中，永远被拒绝。
2. **User-only 能力保护**：`capability` 属于 `USER_ONLY_CAPABILITIES`（`tool.install`、`tool.delete`）且来源为模型 → 直接 `deny`（`source: "user-only"`）。此判断在工具覆盖和参数规则之前，因此宿主即使调用 `setToolPermission(toolName, "allow")` 也不能让模型执行 `tool.install` / `tool.delete` 能力的工具。
3. **工具级显式 `deny`**：持久化配置中该工具的 `decision === "deny"` → `deny`（`source: "tool"`）。
4. **参数规则匹配**：对该工具配置的所有 `argument rules` 逐一匹配实际参数值，凡命中的规则中取**最严格**决策：`deny > ask > allow`；同严格度保留最早一条命中的规则。有命中则返回该规则结果（`source: "rule"`，附 `ruleId`）。注意规则检查在 `toolDecision === "allow"` 和 `profile` 之前（仅次于工具的显式 `deny`），因此 `allow` 参数规则可以把默认 `ask` 的工具在特定参数下放行，`deny` 规则也可以在 `balanced` 下拦截危险参数。
5. **基线决策 `baselineDecision`**：
   - 工具配置的 `decision`（`"allow"` / `"ask"` / `"deny"`，非 null）→ 以它为准（`source: "tool"`）；
   - 否则 `PermissionServiceOptions.capabilityOverrides`（构造函数级选项，`ProductKernel` 未向外暴露此参数）；
   - 否则 `LITE_PROFILE_MATRIX[profile][capability]`（`source: "profile"`）。
6. **审批短路（`authorize`）**：基线为 `allow` 直接放行；为 `deny` 直接拒绝；为 `ask` 时先查会话授权（session grant）缓存，命中则返回 `allow`（`authorize` 层面返回 `allow`，`ToolExecutor` 不会再调用 `requestApproval`），未命中才返回 `ask` 进入审批流程。

### 持久化边界

- **落盘**（`.astarray-lite/permissions.json` 及 `.bak`）：只有工具的 `decision`（allow/ask/deny/null）与 `rules` 列表。每次通过 `setToolPermission` 或 `setToolArgumentRules` 修改都会令 `revision` 加 1，并计算新的 `policyVersion`（`pv-<revision>`）。
- **纯内存**（`queryPermissionCapabilities().approvalPersistence === "memory"`）：待审批请求、已决审批记录、会话授权（session grants）都不会持久化，重启或 `kernel.stop()` 后全部消失。

## 3. 审批请求生命周期与两种回调方式

当工具评估结果为 `ask` 时，`PermissionService.requestApproval` 做两件事：

1. 在内部 `pending` `Map` 中创建一条 `LitePendingApproval`：`requestId` 形如 `ask_<ULID>`，绑定 `toolName`、`capability`、`safePreview`、`argumentsDigest`（规范化路径后的参数 canonical JSON 的 sha256）、`scope`（即 `projectIdentifier`）和 `policyVersion`，到期时间 `createdAt + approvalTimeoutMilliseconds`（默认 `300_000` ms，即 5 分钟）。
2. 如果构造时传了 `approvalHandler`，异步调用它并传入 `{ requestId, toolName, capability, safePreview }`（类型签名 `PermissionApprovalPrompt` 含 `requestId`，但 `ProductKernelOptions.approvalHandler` 的外层包装只转发 `{ toolName, capability, safePreview }` 三个字段给宿主回调）。回调 resolve 后调用内部 `decide(requestId, decision, "external")`；若回调 reject，则按 `"deny"` 处理（`source: "policy"`）。

宿主也可以通过**不**传 `approvalHandler`（或让它只通知 UI 而不自行返回决定）的方式，主动查询并裁决：

- 查询：`kernel.listPermissionApprovals()` 返回仍在 `pending` 状态且未过期的列表（读取时会 `pruneExpired()` 清理已过期项）。
- 裁决：`kernel.decidePermissionApproval(requestId, decision)`，返回 `LiteApprovalDecisionResult`，`status` 可能为 `approved` / `denied` / `already-decided` / `expired` / `stale` / `unknown`（`decision` 参数类型仍为 `"allow-once" | "allow-session" | "deny"`）。

内部计时器到期时的行为：`finalize(requestId, "expired", null, "timeout")`，最终对等待中的 Promise 执行 `resolve(false)`。由于 `PermissionService` 的 `requestApproval` 是 `resolve(false)` 而不是 `reject`，`ToolExecutor` 收到 `false` 后生成的错误码是 `LITE_PERMISSION_DENIED`、消息 `"permission denied by user"`（**不是** `LITE_PERMISSION_TIMEOUT`）。`LITE_PERMISSION_TIMEOUT` 只在 `ToolExecutor` 的 `requestApproval` 钩子抛异常/reject 或旧式 `PermissionAskStore` 已过期条目被手动 resolve 时出现。默认 `300_000` ms 的超时计时器调用了 `timer.unref()`，不会阻止 Node 进程退出；`kernel.stop()` 会调用 `permissions.cancelPending()` 把所有仍在 pending 的请求作废为 `stale` 并 `resolve(false)`。

### 三种决策值的真实语义

| 决策值 | 本次调用 | 后续缓存影响 |
|---|---|---|
| `allow-once` | 放行本次工具调用 | 不写入 session grant；下一次相同参数仍需审批（除非另有规则/工具配置） |
| `allow-session` | 放行本次工具调用 | 写入 session grant，key 为 `` `${policyVersion}|${capability}|${argumentsDigest}` ``，默认 TTL 为 `10 * 60 * 1_000` ms（10 分钟，由 `PermissionServiceOptions.sessionTtlMilliseconds` 控制，`ProductKernelOptions` 未暴露此字段） |
| `deny` | 拒绝本次调用 | 不写入任何缓存 |

**`allow-session` 是按“能力 + 规范化后的完整参数摘要”授权的，不是按整个工具或整个 capability 授权**：`write_file` 对 `a.txt` 的批准（含固定 `content`）只对**完全相同的参数**在 10 分钟内免审；换个路径 `b.txt` 或改一个字节的 `content`，`argumentsDigest` 就变了，仍需重新审批。这与 `PermissionManager`（key 为 `capability|toolName|digest`）的实现类似。此外，一旦修改工具权限或规则（`setToolPermission` / `setToolArgumentRules`），`policyVersion` 改变，所有旧 pending 立即变 `stale`，所有 session grants 被清空。

### `safePreview` 展示的是什么

`createSafePreview(toolName, argumentsValue)`（`src/permissions/safe-preview.ts`）输出 `` `${toolName} ${摘要}` ``：

- 对参数做 canonical JSON 序列化；
- 将常见秘钥模式（PEM 私钥头、`ghp_...`、`AKIA...`、`sk-...`（20+ 字符）、`xox...`）替换为 `[REDACTED]`；
- 将 `C:\...` / `\\...` 形式的 Windows 绝对路径替换为 `[path]`（POSIX `/home/...` 路径不在此正则内，但工具参数阶段已经拦截以 `/` 开头的绝对路径参数）；
- 总长度截断到 500 字符（超出部分加 `...[truncated]`）。

注意：`safePreview` **不会**隐去相对文件路径，也**不会**隐去普通的文件 `content` 或 shell `command` 文本（只要在 500 字符内就会明文显示，模型传入的普通业务内容也会展示）。渲染审批弹窗时它适合直接展示，但不要把它当作“已脱敏到零敏感信息”的日志去公开转发。

## 4. `ApprovalBroker` 与 `PermissionService` 双队列（极易混淆）

代码里同时存在两套 pending 队列，ID 体系不同：

| 对比项 | `PermissionService` 内置队列 | `ApprovalBroker`（`src/product/approval-broker.ts`） |
|---|---|---|
| 开启方式 | `ProductKernel` 始终内置 | 宿主 `new ApprovalBroker({ timeoutMilliseconds })` 并把自己的 `broker.handler` 作为 `approvalHandler` 传给 `createProductKernel` |
| ID 形式 | `requestId`：`ask_...`（26 位 ULID） | `id`：`crypto.randomUUID()`（UUID v4） |
| 查询 / 订阅方法 | `kernel.listPermissionApprovals()`（无订阅回调，靠轮询或事件观察） | `broker.list()` / `broker.subscribe(listener)`（列表变化立即推送快照） |
| 裁决方法 | `kernel.decidePermissionApproval(requestId, decision)`（同步返回 `LiteApprovalDecisionResult`） | `broker.resolve(id, decision)`（返回 `boolean`）或 `ProductGuiAdapter.resolveApproval(id, decision)` |
| 超时行为 | 默认 300,000 ms 过期，记审计日志，`resolve(false)` | 默认 300,000 ms 后从列表移除并 resolve `"deny"`；`timeoutMilliseconds: 0` 表示不设超时；`clear()` 或 `kernel.stop()` 时全部以 `"deny"` 结算 |

当你使用 `approvalHandler: broker.handler` 时，每次模型触发 `ask`，**两个队列里会各出现一条记录**（实测：broker 列表有 1 条 UUID 项的同时，`listPermissionApprovals()` 也有 1 条 `ask_...` 项）。宿主应当**只使用其中一条链路展示和裁决**：

- 用 `ApprovalBroker`：UI 订阅 `broker` / `adapter.queryApprovals()`，通过 `adapter.resolveApproval(id, decision)` 裁决。`ApprovalBroker` 的 Promise resolve 后，`broker.handler` 返回给 `PermissionService`，内部那条 `ask_...` 项随之自动关闭。
- 用内置队列：不传 `approvalHandler`（或只把回调当成“有新请求了”的提示），UI 轮询 `listPermissionApprovals()` 并用 `decidePermissionApproval` 裁决，不要把 `adapter.queryApprovals()` 混进同一个列表（没传 `ApprovalBroker` 给 adapter 时它恒为 `[]`，`queryCapabilities().approvals` 为 `false`）。

另外，审批结算后 `PermissionService` 会尝试向 `.astarray-lite/audit.jsonl` 追加一行 JSONL 审计记录（字段：`schemaVersion`、`atIso`、`requestId`、`toolName`、`capability`、`scope`、`policyVersion`、`argumentsDigest`、`status`、`decision`、`decisionSource`）。代码注释明确这是 **best-effort**：写审计失败不会改变审批结果。而 `PermissionService` **不会**发出 `LiteEvent` 中的 `permission.asked` / `permission.decided` 事件——契约里有这两个事件类型，但内置运行时未发送，UI 要感知新审批必须走 `ApprovalBroker.subscribe` 或轮询。

## 5. 参数规则（argument rules）细节

通过 `kernel.setToolArgumentRules(toolName, rules)` 写入（持久化到 `permissions.json`），单条 `LiteArgumentRuleInput` 包含：

- `ruleId?`：可选，格式 `^[A-Za-z0-9_.:-]{1,64}$`；省略时由参数、操作符、值、决策的 canonical JSON sha256 前 16 位自动生成（`rule_<hex>`）。同一工具下重复 `ruleId` 抛 `LITE_PERMISSION_RULE_INVALID`。
- `argument`：必须是该工具 `inputSchema.properties` 中**顶层声明**的字段名；嵌套路径（含 `.` 或 `/`）抛 `LITE_PERMISSION_RULE_UNSUPPORTED`，未声明字段同样抛 `LITE_PERMISSION_RULE_UNSUPPORTED`。
- `operator` 与 `value`：

  | operator | 参数类型要求 | `value` 形状与限制 |
  |---|---|---|
  | `equals` | string / number / integer / boolean | 单个匹配类型的标量，且通过工具该字段的 schema 校验（如 enum） |
  | `one-of` | string / number / integer / boolean | 非空标量数组，最多 50 项，每项都通过 schema 校验 |
  | `pattern` | 仅 string | 非空正则字符串，长度 `<= 500`，必须能被 `new RegExp(value, "u")` 编译；匹配用 `.test()`（子串匹配，需要全匹配请自己加 `^...$`） |
  | `path-under` | string，且参数名在 `PATH_ARGUMENT_KEYS`（`path`、`filePath`、`cwd`、`targetPath`、`sourcePath`、`destinationPath`、`root`）中 | 非空工作区相对路径，规范化分隔符为 `/`、折叠 `.`；拒绝绝对路径、`..`、NUL（Windows 下比较时转小写）。命中条件为相等或以 `value + "/"` 为前缀 |

非法操作符、类型不支持、嵌套参数抛 `LITE_PERMISSION_RULE_UNSUPPORTED`；值类型错误、空数组/超长数组、非法正则、重复 ruleId、非法 decision 等抛 `LITE_PERMISSION_RULE_INVALID`。

## 6. 文件与 Shell 安全边界（代码实际做了什么）

### 文件路径防线

- `scanToolArguments`（所有工具调用前）：对参数里键名属于 `PATH_ARGUMENT_KEYS` 的字符串值，若匹配绝对路径（盘符、`\\`、`/` 开头）或含 `..` 路径段，直接抛 `LITE_PATH_OUT_OF_WORKSPACE`；对任意位置的字符串值检查秘钥正则，命中抛 `LITE_SENSITIVE_CONTENT_BLOCKED`。
- `resolveWorkspacePath`（文件/图片/文档/shell 工作目录工具内部）：拒绝绝对路径、NUL、`..` 段；通过 `fs.realpath` 逐级向上检查**已存在的祖先目录**的真实路径仍在 `workspaceRoot` 的 `realpath` 之内，阻止符号链接/junction 逃逸。
- `assertNotSensitivePath`：拦截 basename 为 `.env`、`.npmrc`、`.git-credentials`、`id_rsa`、`id_ed25519`、以 `.env.` 开头，或扩展名为 `.pem`、`.key`、`.p12`、`.pfx` 的文件（不区分大小写）。
- `assertNotStatePath`：`read_file`、`list_directory`、`write_file`、`replace_in_file` 明确拒绝访问 `stateRoot`（`.astarray-lite`）内的路径。注意 `read_document`、`write_document` 和 `image_edit` 调用了 `assertNotSensitivePath` 与 `resolveWorkspacePath`，但**没有**调用 `assertNotStatePath`（宿主不应依赖文件工具层完全隔离 `.astarray-lite`，模型后台任务提示词中也有禁止访问该目录的软约束，但真正强制的只有部分工具检查与权限规则）。

### 文件 pre-image 备份的真实接线

- `write_file`（覆盖已存在文件时）和 `replace_in_file` 在工具 handler **内部**实例化了 `FileBackupStore`，写入前备份到 `<stateRoot>/file-backups/<backupId>/snapshot.bin` 并写 `manifest.json`（含 sha256 `contentHash`）。可用 `kernel.listBackups()` 列出（按创建时间倒序，默认最多 100 条），用 `kernel.restoreBackup(backupId)` 还原。还原前会再次备份目标文件的当前内容，并校验备份内容的 sha256 哈希与存储目录边界；找不到备份抛 `LITE_BACKUP_NOT_FOUND`，哈希不符抛 `LITE_BACKUP_FAILED`。
- `write_document` 和 `image_edit` 虽然 `LiteToolSpec.requiresBackup` 标记为 `true`，但它们 handler 内部直接临时文件 + `rename` 写盘，且 `ProductKernel` 构造 `ToolExecutor` 时**没有传入 `hooks.createBackup`**（`ProductKernel` 内部创建了 `FileBackupStore` 实例供 `listBackups`/`restoreBackup` 查询使用，没有把它挂进 `ToolExecutor`）。因此这两类工具**不会自动产生 pre-image 备份**，新建文件不受影响，覆盖已有文件前如需可回滚，宿主应自行备份或通过权限规则管控。

### Shell 防线

- `assertShellCommandAllowed`：非空、不含 NUL、长度 `<= 8_000`；正则匹配命令文本中出现 `.astarray-lite`、`state.json`、`sequence.json`、`backups`、`locks` 等受保护词（按分隔符边界匹配）时拒绝并抛 `LITE_PATH_OUT_OF_WORKSPACE`。
- 环境变量白名单：`NodeShellProcessRunner` 子进程只拿到固定 11 个基础变量（`PATH`、`HOME`、`USERPROFILE`、`TEMP`、`TMP`、`SystemRoot`、`ComSpec`、`PATHEXT`、`LANG`、`LC_ALL`、`TERM`）加上模型通过 `environmentVariableNames` 显式请求的变量；请求名必须匹配 `^[A-Za-z_][A-Za-z0-9_]{0,127}$` 且不能命中敏感正则 `(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|ASTRARRAY|STATE)`，命中抛 `LITE_SENSITIVE_CONTENT_BLOCKED`。因此 shell 子进程里默认**拿不到** `ASTRARRAY_LITE_API_KEY`。
- 进程执行与限额：`spawn(command, { shell: true, cwd: 工作区内目录, stdio: ["ignore","pipe","pipe"] })`；stdin 关闭；`stdout` 和 `stderr` 各自上限 `32 * 1024` 字节（超出部分截断并加 `\n[truncated]`）；`timeoutSeconds` 默认 `120`、上限 `600` 秒（`ToolExecutor` 外层 spec 超时为 `650_000` ms）；超时或 abort 时在 Windows 用 `taskkill /pid ... /T /F`、POSIX 用进程组 `SIGKILL` 杀进程树。非零退出码本身不作为异常抛出，而是返回 `isError: true` 和带 `exitCode`/`stdout`/`stderr` 的输出文本。

### Prompt 注入扫描：导出但未自动接入

`scanForPromptInjection(text)`（`src/security/prompt-injection-scan.ts`）内置 8 条中英文常见注入指令正则（如 `ignore previous instructions`、“忽略以上指令”等），返回 `{ suspect: boolean, matches: string[] }` 标签列表；配套 `appendSecurityEvent(journalFile, event)` 与 `scanSecurityJournal(journalFile)` 可把扫描事件写入 JSONL 日志。

**代码事实**：`scanForPromptInjection` 在 `src/` 中没有任何其他模块 import（根 README 所称“工具执行前会做 prompt 注入扫描”与当前实现不符）。它是咨询性（advisory）工具函数，返回结果只用于标记，宿主若需要可在自定义工具包装器或订阅模型输入/工具输出管道时自行调用，它本身不会阻断工具执行。包内工具执行时实际生效的扫描是上面第 1 节的 `scanToolArguments` 和输出端的 `sanitizeToolOutput`（秘钥脱敏 + ANSI 清理 + 长度截断）。

## 7. 另一套权限实现：`PermissionManager` 与 `PermissionAskStore`

包根还导出了 `PermissionManager`（`src/permissions/permission-manager.ts`）和 `PermissionAskStore`（`src/permissions/ask-store.ts`）。它们是较早/更轻量的一套独立组合实现，**不被 `createProductKernel` 使用**：

- `PermissionManager` 支持 `toolOverrides`（值可以是 `"allow" | "ask" | "deny" | "enable" | "disable"`，`enable` 映射为 `allow`、`disable` 映射为 `deny`）、`capabilityOverrides` 和 `profile`，并提供内存 `setToolOverride` / `clearToolOverride`（不落盘）。优先级为：未知/无映射 capability → `deny`（`createAsk` 抛 `LITE_PERMISSION_DENIED`）→ 模型调用 user-only → `deny` → toolOverride → capabilityOverride → profile matrix。注意它**没有** argument rules。
- 它的审批走 `PermissionAskStore`（纯内存 Map，`ask_...` ID，默认 300,000 ms 超时）：`waitForDecision` 超时或外部 `AbortSignal` abort 时 resolve `"deny"`（不抛错）；对已过期条目调用 `resolve` 会置 `expired` 并抛 `LITE_PERMISSION_TIMEOUT`；对不存在的 `requestId` 调用 `resolve` 或 `waitForDecision` 会抛 `LITE_PERMISSION_ASK_PENDING`（错误码字面叫 `ASK_PENDING`，实际触发条件是“找不到该请求 ID”）。会话授权的 key 为 `` `${capability}|${toolName}|${sha256}` ``（不绑定 policyVersion，TTL 默认 10 分钟）。
- 若宿主直接基于 `LiteKernelRuntime` 自行组装工具链，可以选它挂到 `ToolExecutor` 的 `hooks` 上；使用 `createProductKernel` 时默认链路固定是 `PermissionService`。
