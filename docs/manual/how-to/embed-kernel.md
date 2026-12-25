# 操作指南：在桌面版或其他宿主中嵌入内核

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

Lite 是一个进程内（in-process）的 Node.js ESM 库，不是独立守护进程，也不自带 IPC/RPC 服务器（仓库内没有 Express/WebSocket/gRPC 服务代码）。桌面版或 CLI 宿主在自己的 Node/Electron 主进程（或后端服务进程）里 `import` 它并直接调用对象方法。

## 1. 引入包与导入方式

包要求 Node.js `>= 20`，纯 ESM（`"type": "module"`），零运行时依赖。`package.json` 的 `exports` 只开放 `"."`，所以所有导入**只能从包根**写：

```js
// 外部宿主项目（先 npm install <astarray-lite-tarball.tgz> 或 npm install <本地仓库路径>）
import {
  createProductKernel,
  createProductKernelFromConfig,
  OpenAiCompatibleProvider,
  OpenAiImageProvider,
  CommandDocumentAdapter,
  McpClient,
  HttpMcpTransport,
  McpToolSource,
  ApprovalBroker,
  ProductGuiAdapter,
  FakeProvider,
  LITE_PACKAGE_VERSION,
} from "astarray-lite";
```

```ts
// TypeScript 宿主写法（类型声明来自包内 dist/index.d.ts）
import type {
  ProductKernel,
  ProductKernelOptions,
  LiteProvider,
  LiteEvent,
  LiteToolSpec,
} from "astarray-lite";
```

注意事项：

- 宿主项目的 `package.json` 需设 `"type": "module"`（或在 `.mjs` 文件中使用 `import`）。在 CommonJS（`.cjs` / 默认 CJS）文件中不能用 `require("astarray-lite")`——用 `await import("astarray-lite")` 动态导入，或在 Node `require(esm)` 支持的较新 Node 版本中测试，推荐直接走标准 ESM。
- **不支持深层子路径导入**（例如 `import ... from "astarray-lite/dist/product/product-kernel.js"` 会被 `package.json` 的 `exports` 拦截报 `ERR_PACKAGE_PATH_NOT_EXPORTED`）。`src/index.ts` 未导出的内部常量（如 `DEFAULT_LITE_SYSTEM_PROMPT`）和 `src/testing/fault-injection.ts` 也无法从包根导入。
- 本包 `package.json` 标记了 `"private": true`。如果试图发布到公共 npm registry 会被 npm 拒绝；作为内部依赖用本地 tarball（`npm pack` 产物）、私有 registry 或 workspace/file 依赖安装均可以正常安装（我们已实测 `npm pack` 后在独立目录 `npm install <tgz>` 并通过包名 `import` 与 `astarray-lite` bin 使用成功）。本地目录 `file:../Astarray-Lite` 依赖在 `npm install` 时**不会自动执行 build**（包内也没有 `prepare`/`prepack` 脚本），所以用本地目录引用前必须先在 Lite 仓库手动 `npm run build` 生成 `dist`（或使用打包好的 tarball，tarball 内已包含全部 `dist` 产物和类型声明）。tarball 内不包含 `schemas/` 和 `src/`，包含 `dist/`、`README.md`、`README.en.md`、`LICENSE`。

## 2. 完整生命周期骨架（直接可复制修改）

### 模式 A：长驻桌面/后台宿主（推荐 `runLoop`）

后台跑一个 `runLoop(abortController.signal)` 消费循环，界面提交消息和回复各自独立，不用每次等 `submitUserMessage` 后立即同步跑：

```js
import { createProductKernel, OpenAiCompatibleProvider } from "astarray-lite";

const provider = new OpenAiCompatibleProvider({
  baseUrl: process.env.ASTRARRAY_LITE_BASE_URL ?? "https://api.openai.com/v1",
  apiKey: process.env.ASTRARRAY_LITE_API_KEY,
  modelIdentifier: process.env.ASTRARRAY_LITE_MODEL ?? "gpt-4.1-mini",
  timeoutMilliseconds: 120_000,
});

const kernel = await createProductKernel({
  workspaceRootPath: process.cwd(),
  // stateDirectory: ".astarray-lite", // 默认相对 workspaceRootPath
  sessionId: "desktop-session",
  projectIdentifier: "my-project",
  provider,
  profile: "balanced",               // safe | balanced | trusted
  approvalHandler: async (request) => {
    // request: { toolName, capability, safePreview }
    // 简单演示返回 deny；真实弹窗集成见下节 ProductGuiAdapter 或 listPermissionApprovals
    return "deny";
  },
});

const sub = kernel.subscribe((event) => {
  // 监听器内不要抛异常、不要阻塞等待长时间任务（同步 for 循环分发）
  if (event.type === "turn.finished") {
    console.log("轮次结束：", event.outcome, "工具调用数：", event.toolCalls?.length ?? 0);
  }
});

await kernel.start();

// 串行消费循环：runLoop 内部只有一个 while 循环串行 await runOnce()
const ac = new AbortController();
const loopPromise = kernel.runLoop(ac.signal);

try {
  const receipt = await kernel.submitUserMessage({
    text: "你好，请告诉我你现在有哪些能力",
    idempotencyKey: "welcome-1", // 相同内核重启后 idempotencyKey 从 inbox journal 重建索引，也可去重
  });
  console.log("已入队消息：", receipt.messageId);

  // 需要等这一条处理完时，轮询快照直到 activeUserMessageId 清空（或订阅 user-message.resolved 事件）
  // 注意：如果还有其它 queued 消息排在前面，这里等待的是“当前没有活动消息”的瞬间。
  // 对于需要严格对每条消息等结果的场景，模式 B（串行 await runOnce）更直观。
} finally {
  // 关闭顺序：先停外部提交 → 停循环/内核 → 取消订阅
  ac.abort();       // 让 runLoop 在下一次空闲等待后退出（注意：若 runOnce 正在跑 HTTP，abort 不会中断这次 HTTP）
  // kernel.stop() 会让 listener 返回 "stopped"，使 runLoop 结束：
  await kernel.stop();
  await loopPromise;
  sub.unsubscribe();
}
```

**关闭顺序说明**：`kernel.stop()` 会调用 `listener.stop()` 并唤醒正在 `waitForWorkOrTick` 的循环，使其返回 `"stopped"`，所以 `await kernel.stop(); await loopPromise;` 可以干净地结束 `runLoop`（若 `runLoop` 当前正在 `runOnce` 内执行模型 HTTP 调用，仍需等该次 `complete` 返回或超时后才退出）。`ac.abort()` 和 `kernel.stop()` 谁先做都可以配合，但 `stop()` 才是保证唤醒 listener 并释放锁的关键。

### 模式 B：按需驱动（CLI 或“点一次执行一次”）

如果宿主只想在用户点按钮后同步跑完这一轮拿结果，不用 `runLoop`，而是显式串行 `await runOnce()`：

```js
await kernel.start();
try {
  await kernel.submitUserMessage({ text: "读取 README.md 并概括要点" });
  // 每次 runOnce 处理一条用户消息（或在没有用户消息时尝试跑一个后台任务）
  const result = await kernel.runOnce();
  console.log(result.outcome, result.text, result.toolCallCount, result.errorCode);
} finally {
  await kernel.stop();
}
```

**并发纪律（重要）**：`LiteKernelRuntime` 内部没有 `inFlight` 互斥锁（`TurnArbiter` 未接入它）。一个内核实例在任意时刻**只应有一个消费者调用 `runOnce` / `runLoop`**。不要一边在后台跑着 `runLoop` 一边又在按钮点击事件里直接 `await kernel.runOnce()`——应把按钮提交统一走 `submitUserMessage` 交给后台 `runLoop` 去消费，或全部改成由你自己的单线程任务队列串行调用 `runOnce`。

## 3. `start()` 前的准备与选项要点

`ProductKernelOptions` 的全部 21 个字段已在 [kernel-api.md](../reference/kernel-api.md) 第 2 节列成表。嵌入时最常踩的几个坑：

1. **必须先 `start()`**：`createProductKernel` 返回后虽然任务和权限配置已从磁盘加载，但锁还没拿、恢复还没跑。`start()` 失败（如 `LITE_LOCK_HELD`）时会自动释放已抢到的资源并抛错。
2. **工作目录与状态目录**：
   - 默认状态目录 `<workspaceRootPath>/.astarray-lite`。工具（文件/shell）的工作边界是 `workspaceRootPath`。
   - **把状态放到用户数据目录（桌面应用推荐）**：例如 Electron 里把工作区留给用户项目，把 Agent 状态放到 `app.getPath("userData")` 下，这样既不污染用户的 Git 仓库，也不受工作区 `.gitignore` 或 shell 保护规则干扰：

     ```js
     import path from "node:path";
     const kernel = await createProductKernel({
       workspaceRootPath: "/path/to/user/project",
       stateDirectory: path.join(app.getPath("userData"), "agent-state", "project-42"),
       allowExternalStateDirectory: true, // 绝对路径在工作区外时必须显式打开
       // ...其余选项
     });
     ```

     规则：外部路径必须解析在工作区之外、且状态目录不能是工作区的祖先目录；相对 `stateDirectory` 总是相对工作区解析，不会因为你开了 `allowExternalStateDirectory` 就跑出去。
3. **锁的时长陷阱**：`LiteLock` 默认 `staleAfterMilliseconds` 只有 `30_000`（30 秒），而 `ProductKernel` 代码**从不自动调用 `lock.heartbeat()`**。长驻桌面进程如果开超过 30 秒，另一个进程打开同一状态目录时会把你的锁当死锁接管！长驻宿主请显式设置 `lockStaleAfterMilliseconds` 为一个很大的值（例如 `Number.MAX_SAFE_INTEGER` 或数小时对应的毫秒数，如 `6 * 60 * 60 * 1000`），配合进程内保证只开一个内核实例来防止双开。
4. **`sessionId` 与 `projectIdentifier` 要传稳定非空值**：`projectIdentifier` 是权限审批的 `scope`，审批裁决时如果 `scope` 不匹配会被判 `stale`。恢复同一工作区时保持 `sessionId` 稳定便于事件追踪。
5. **`recoverOnStart` 默认 `true`**：正常宿主保持默认即可。只有你自己已在外部调用过 `recoverLiteState` 或有特殊迁移逻辑时才传 `false`（传 `false` 不会跳过工厂阶段的 `taskStore.load()`，所以 `records.json` 损坏仍会直接报错）。

## 4. GUI 端口集成：用 `ProductGuiAdapter` 包真实内核

如果宿主前端已经按 `ProductGuiPort` 编程，推荐组合：

```js
const broker = new ApprovalBroker({ timeoutMilliseconds: 180_000 });
const kernel = await createProductKernel({
  // ...options
  approvalHandler: broker.handler,
});
const gui = new ProductGuiAdapter({ kernel, approvals: broker });
await kernel.start();

// UI 侧调用：
await gui.submitTask({ sessionId: "s1", taskIdentifier: "ui-task-001", prompt: "你好", idempotencyKey: "k1" });
const [caps, snapshot, tasks, goals, history, approvals] = await Promise.all([
  gui.queryCapabilities(),
  gui.querySnapshot(),
  gui.queryTasks(),
  gui.queryGoals(),
  gui.queryHistory(50),
  Promise.resolve(gui.queryApprovals()),
]);
```

`ProductGuiAdapter` 的重要行为边界：

- **任务 ID 映射**：GUI 传的 `taskIdentifier`（如 `"ui-task-001"`）存在 adapter 的内存 Map 里，映射到内核用户消息的真实 `messageId`（`msg_...`）。所以 `gui.querySnapshot().activeUserMessageId` 返回的是 `msg_...`，与 `submitTask` 返回的 `taskIdentifier` 不相等——UI 不能拿 `activeUserMessageId` 直接去比对 `taskIdentifier`。
- **取消语义**：`gui.cancelTask({ sessionId, taskIdentifier })` 调的是 `withdrawUserMessage`（只能撤回**还在队列里 queued** 的消息）。如果消息已经开始执行（admitted），它返回 `false`，**不会中断正在运行的轮次**。对于已经产生的后台任务记录取消，需调用 `kernel.cancelActiveTask()`（但它只改 `sequence.json`/`records.json` 状态为 cancelled，不写归档 markdown，也不打断正在跑的 HTTP）。
- **重复 taskIdentifier**：adapter 用内存 Map 去重——同一进程内重复 `submitTask` 同一个 `taskIdentifier` 会直接返回 `{ taskIdentifier, status: "queued" }` 而不再向内核入队。进程重启后这个 Map 清空，去重需要靠 `idempotencyKey`（`idempotencyKey` 持久化在 inbox journal 索引里，重启后重放恢复）。
- **不要用 `createLiteApplication` 期待真实执行**：如 [总索引](../README.md) 所述，`createLiteApplication` 返回的 facade 只在内存里把任务标记 `queued`，不会调模型也不落盘。桌面 GUI 真正跑任务请用 `createProductKernel`（或 `ProductGuiAdapter`）。

## 5. 接入外部能力的扩展点

### 5.1 自定义工具（模型可调用的函数）

直接在 `kernel.registry` 上注册（`start()` 前后均可；下一轮模型调用时 `getContextDefinitions()` 会包含它）：

```js
kernel.registry.register({
  name: "weather_query",          // 正则 ^[A-Za-z][A-Za-z0-9_.:-]{0,127}$，不能与已有工具重名
  summary: "Query weather by city name", // 给模型看的工具说明（对应 OpenAI tools function.description）
  category: "basic",              // basic | task | monitor | installed
  toolClass: "readonly",          // readonly | restricted（标签）
  isIdempotent: true,             // 元数据（当前内核不做重放保护，但请如实填写）
  requiresBackup: false,
  capability: "network.read",     // 必须显式给合法 capability，否则可能 unmapped → deny
  inputSchema: {
    type: "object",
    properties: {
      city: { type: "string", minLength: 1 },
    },
    required: ["city"],
    additionalProperties: false,
  },
  timeoutMilliseconds: 15_000,    // 可选；覆盖 ToolExecutor 默认 30s
  handler: async (args, context) => {
    // args 已通过 inputSchema 校验（仅支持子集关键字：type/enum/minLength/maxLength/pattern/
    // minimum/maximum/items/minItems/maxItems/required/properties/additionalProperties:false）
    // context: { callId, toolName, signal }
    const res = await fetch(`https://wttr.in/${encodeURIComponent(args.city)}?format=3`, {
      signal: context.signal,
    });
    const text = await res.text();
    return {
      outputText: text,           // 默认最多返回给模型 100,000 字符，会自动脱敏常见秘钥和去 ANSI
      isError: !res.ok,           // true 时 ToolExecutor 标记 ok: false
    };
  },
});
```

- 想让模型不用该工具时可 `kernel.registry.disable("weather_query")`（`enable` 恢复，`unregister` 移除）。
- 工具 handler 里抛 `LiteError` 会把 `code` 放进工具结果的 `errorCode`，抛普通 Error 会统一变成 `LITE_TOOL_EXECUTION_FAILED` 且 message 对外显示 `"tool execution failed"`（不泄露内部堆栈给模型）。
- 自定义工具的权限：如果设了 `capability: "network.read"`，`balanced` 下默认是 `ask`，需要用户在审批弹窗允许（或通过规则/`setToolPermission("weather_query", "allow")` 放行）。

### 5.2 接入 MCP 工具（HTTP JSON-RPC）

`McpClient` + `McpToolSource` 负责发现远端工具并注册进 `ToolRegistry`（不会自动随 `createProductKernel` 发生）：

```js
const mcpClient = new McpClient({
  transport: new HttpMcpTransport({
    url: "http://127.0.0.1:3100/mcp", // 注意：须支持直接 POST JSON 并返回 JSON（不支持 SSE 流解析）
    headers: { authorization: `Bearer ${mcpToken}` },
  }),
  timeoutMilliseconds: 30_000,
});

const source = new McpToolSource({
  client: mcpClient,
  serverName: "local-tools",       // 工具名前缀会转成 mcp__local-tools__<tool>
  // capability: "fs.read",        // 可选：强制统一 capability；不给则按 readOnlyHint 自动映射
});

// 建议在内核 start() 前注册（start 后注册下一轮模型调用也会看到）
await source.registerInto(kernel.registry);
await kernel.start();
// 退出时记得 close：
// await mcpClient.close();
```

MCP 权限与安全注意：

- 远端 `annotations.readOnlyHint === true` 的工具映射到 `fs.read`（`balanced` 默认 `allow`）；其他（包括没写 annotations 的工具）默认映射到 `process.shell`（`balanced` 为 `ask`）。若远端工具实际上是只读网络查询但没标 `readOnlyHint`，会按 shell 权限弹审批，你可以给 `McpToolSource` 传显式 `capability` 或在 `registerInto` 后用 `setToolPermission` 覆盖。
- `HttpMcpTransport` 只解析普通 JSON 响应（`await response.json()`），如果服务端返回 SSE（`text/event-stream`）会报错并映射为 `LITE_MCP_DISCONNECTED` 或协议错误。stdio MCP server 需要你自己实现 `McpTransport`（管理子进程 stdin/stdout 的 JSON-RPC 帧并关联请求 ID）传给 `new McpClient({ transport })`。
- `registerInto` 不做全量回滚：若 MCP 工具与 registry 里已有工具同名，注册到冲突项时会抛 `LITE_INVALID_ARGUMENT`，前面已注册的工具留在 registry 中。建议用带 server 前缀的 `serverName` 并避免重复调用 `registerInto`（同一个 `McpToolSource` 重复调用 `discover()` 会因 `registry` 重名而报错）。

### 5.3 接入文档转换与图片编辑

- **文档转换**：内置 `read_document` 直接支持常见 UTF-8 文本扩展名与 `.docx`（内置 zip/XML 解析）。对于 `.pdf`、`.pptx`、`.xlsx`、`.odt`，给 `createProductKernel` 传 `documentAdapter`：

  ```js
  import { CommandDocumentAdapter } from "astarray-lite";

  const adapter = new CommandDocumentAdapter({
    readers: {
      ".pdf": { command: "pdftotext", args: ["-layout", "{input}", "-"] },
      // 外部命令需自行安装；{input} 会被替换为文件绝对路径，execFile 不走 shell
    },
    timeoutMilliseconds: 30_000,
  });
  // createProductKernel({ ..., documentAdapter: adapter })
  ```

  转换器失败、超时（默认 30 秒）或 stdout 超过 8 MiB 会统一抛 `LITE_DOCUMENT_ADAPTER_MISSING`（注意：这个错误码名字也涵盖“转换命令执行失败”，排查时要看是不是外部转换程序本身失败）。宿主也可以直接实现 `{ extensions: [".pdf"], read: async ({ absolutePath, extension }) => text }` 自定义接口而不走子进程。`write_document` **只写文本类扩展名**，不能用来写 `.docx`/`.pdf`。

- **图片编辑**：给 `createProductKernel` 传 `imageProvider: new OpenAiImageProvider({ baseUrl, apiKey, modelIdentifier })`（或任何实现 `edit(request): Promise<ImageEditResult>` 的对象），就会注册 `image_edit` 工具并令 `describeFeatures().images === true`。模型传入的图片附件（`submitUserMessage` 的 `attachments`）只有 `image/png`、`image/jpeg`、`image/webp`、`image/gif` 四种 MIME 类型且 <= 8 MiB 时会作为 `image_url` 多模态输入发给模型；模型要**理解**附件图片内容还要求你的 `LiteProvider` 模型本身具备视觉能力。

### 5.4 接入监视器与工具包（需宿主驱动）

- **监视器**：`MonitorRegistry`（落盘 `monitors/definitions.json`）+ `MonitorScheduler`（纯内存并发与退避状态机，无内置计时器）+ `executeMonitor`（执行单次采样）都已导出。宿主需要自己写 `setInterval`/`setTimeout` 循环调 `registry.load()` → `scheduler.sync(definitions)` → `scheduler.getDueMonitors()` → `beginSample` → `executeMonitor(spec, deps)` → `completeSample`。`system` 类型监视器默认 `systemMetrics.getMetric` 返回 `undefined`，必须注入自定义 `systemMetrics`（`MonitorExecutorDependencies.systemMetrics`）才能取到队列深度/Token 用量等值（内核 `getSnapshot().tokenUsage` 也恒为 0，所以宿主需自行统计用量）。`createProductKernel` 不会自动把这些监视器结果塞进发给模型的 prompt——需要时可在 `systemPromptText` 或自定义工具里提供投影结果（`projectMonitors` 函数可生成文本摘要）。
- **工具包**：`ToolPackageService` 管理哈希校验、安装目录和 `install.json` 启停标志。`getEnabledToolDefinitions()` 只返回工具 schema 描述（`name`/`summary`/`inputSchema`/`category: "installed"`），**不会执行包里的 JS 文件**。要真正执行已安装工具包的逻辑，宿主必须自己决定代码加载/沙箱机制（如 `import` 验证过的模块或 RPC 到隔离进程），然后把 handler 包装成 `LiteToolSpec` 注册进 `kernel.registry`。

## 6. 嵌入常见异常速查

| 异常 / 现象 | 根因与处理 |
|---|---|
| `Error [ERR_PACKAGE_PATH_NOT_EXPORTED]` | 试图 import 子路径（如 `astarray-lite/dist/...`）。所有符号从 `"astarray-lite"` 包根导入 |
| `LITE_LOCK_HELD (pid ...)` | 同一 `stateDirectory` 已被另一个未过期锁占用。确认前一个内核已 `stop()`；进程崩溃残留锁默认 30 秒后才会被接管（受 `lockStaleAfterMilliseconds` 影响） |
| `kernel is stopped`（`LITE_INVALID_ARGUMENT`） | 对已 `stop()` 过的同一个 `ProductKernel` 实例再次 `start()` 或 `submitUserMessage`。内核实例不可重启，新建实例复用同一状态目录即可 |
| `runOnce()` 立即返回 `{ outcome: "idle" }` | 当前处于 `paused`（先 `resume()`）、已 `stopped`、或 inbox 里没有 `queued`/`admitted` 消息且任务队列无任务（`pendingTaskIds` 为空）。用 `getSnapshot()` 查看 `status`、`activeUserMessageId`、`pendingTaskCount` |
| `runLoop` 一直占着 CPU 不发外部请求或高速循环 | 没有用户消息且有未完成的后台任务时，`runOnce` 非 idle 就会立即继续（有 3 秒任务冷却 `taskCooldownUntil` 间隔同一任务，但若队列里不断有新任务则连续跑）；更常见的是活动用户消息因模型只调工具且最终 `text` 为空导致未 resolve 而反复被跑（见 [single-kernel-model-and-state-machine.md](../explanation/single-kernel-model-and-state-machine.md) 第 2 节）。宿主应监控消息是否及时 resolve，异常时通过 signal/外部循环条件停止 `runLoop` |
| 消息“凭空消失”或 `queryTasks` 少了很多记录 | `queryTasks()` / `task_list` / CLI `goals` 只返回 `TaskStore.list()`（active + pending 队列里的记录），完成/取消的任务从 `sequence.json` 移出后不再出现在列表中；记录本身仍在 `tasks/records.json` 和归档文件中 |
