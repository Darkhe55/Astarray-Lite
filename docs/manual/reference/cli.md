# CLI 命令与参数参考

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

核实来源：`package.json`（`bin` 与 `scripts`）、`src/cli/main.ts`、`src/cli/lite-command.ts`，并在终端实测运行结果。

## 1. 入口与启动方式

| 方式 | 命令 | 说明 |
|---|---|---|
| 源码仓库内（推荐调试） | `node dist/cli/main.js --kernel lite ...` | 先执行 `npm run build` 生成 `dist/cli/main.js` |
| npm 包 `bin` 链接 | `astarray-lite --kernel lite ...`（Windows 为 `astarray-lite.cmd`） | `package.json` 的 `"bin": { "astarray-lite": "./dist/cli/main.js" }`；tarball 安装脚本 `packaging/install.ps1` 会生成自己的 `bin/astarray-lite.cmd` 包装器 |
| 编程式调用 | `runCommand(argv, options?)` 或 `runLiteCommand(argv, options?)` | 从包根 `astarray-lite` 导出，返回 `Promise<CliResult>`（`{ exitCode, output, errorCode? }`），不直接写 stdout |

编程式签名（`src/cli/lite-command.ts`）：

```ts
interface CliResult {
  readonly exitCode: number;
  readonly output: string;   // main.ts 只在非空时写 stdout，并追加一个 \n
  readonly errorCode?: string;
}

interface LiteCommandOptions {
  readonly cwd?: string;                  // 工作区根，默认 "."（process.cwd()）
  readonly sessionId?: string;            // 默认 "cli-session"
  readonly provider?: LiteProvider;       // 注入 provider 后不需要 ASTRARRAY_LITE_API_KEY（仅在无 --config 分支生效）
  readonly credentialStore?: CredentialStore; // 仅在 --config 分支生效，默认 EnvironmentCredentialStore
}

runLiteCommand(argv: readonly string[], options?: LiteCommandOptions): Promise<CliResult>
runCommand(argv: readonly string[], options?: LiteCommandOptions): Promise<CliResult>
```

## 2. 命令总表

必须让第一个 `--kernel` 的值等于 `"lite"`（通常写 `--kernel lite`），否则 `runCommand` 直接返回退出码 `0` 与 `core kernel is not provided by the astarray-lite package`。`runLiteCommand` 内部也会复查 `parsed.kernel !== "lite"` 并返回同样的提示与 `0`。

| 子命令（`command`） | 作用 | 是否需要 API Key | 是否获取内核锁 | 默认写磁盘位置（相对于当前目录/`cwd`） |
|---|---|---|---|---|
| `run`（默认执行模式，不带 `--enqueue`） | 用 `createProductKernel`（或 `createProductKernelFromConfig`）创建内核、`start()`、提交一条用户消息、执行一次 `runOnce()`，最后 `stop()` | 需要（无 `--config` 时读 `ASTRARRAY_LITE_API_KEY`；有 `--config` 时读 `credentialReference` 对应的凭据） | 是（`start()` 加锁、`finally` 中 `stop()` 释放） | `<cwd>/.astarray-lite/`（状态目录固定 `.astarray-lite`） |
| `run --enqueue` | 调用 `createLiteApplication` 的内存 facade `submitTask`，返回 `status: "queued"` 的结果 | 不需要 | 否 | **不落盘**（不创建 `.astarray-lite`，进程结束即丢失） |
| `goals` | 用 `TaskStore` 读取 `<cwd>/.astarray-lite` 下的 `sequence.json` 与 `tasks/records.json`，调用 `projectGoals(tasks.list())` | 不需要 | 否 | 只读（`sequence.json` 与 `tasks/records.json` 都不存在时返回空列表，不创建目录） |
| `diagnostics` | 读取 `state.json`（带 `.bak` 回退）与 `sequence.json` 的 pending 任务数，生成脱敏诊断包 JSON | 不需要 | 否 | 默认 `<cwd>/.astarray-lite/diagnostics.json`；原子写（已存在旧文件时生成 `.bak`） |
| 其他命令、或缺省命令 | 返回 `LITE_INVALID_ARGUMENT` 错误 | — | 否 | 退出码 `2` |

## 3. 全部参数表

参数解析器（`parseOptions`）按顺序扫描 `argv`：

- **参数位置灵活**：选项可以出现在子命令前、子命令后或位置参数之间。第一个不以 `--` 开头的非选项 token 是 `command`，其余非选项 token 进入 `positionals`（`run` 时以空格 `join(" ")` 拼成 prompt）。`run` 不接受“多个位置参数各自成任务”，只会拼成一句话。
- **只识别空格分隔的 `--` 长选项**：不识别 `--kernel=lite`、`--config=file.json` 这种等号（`=`）写法（`--kernel=lite` 不等于 `"--kernel"`，也不会被 `runCommand` 的 `indexOf("--kernel")` 预检查发现，结果是直接按未传 `--kernel` 处理并返回退出码 `0` 的 core 提示；其他 `--xxx=yyy` 形式会落入未知选项报错）。也不识别 `-h` 等短横线选项，没有 `--` 结束选项标记（`--` 本身会触发 `unknown option: --`）。`-h` 会被当作位置参数。
- **重复选项**：后出现的值覆盖先出现的值（布尔开关重复传幂等）。例外：`runCommand` 预检查只看 `argv.indexOf("--kernel")`（第一个 `--kernel`）决定要不要进入 Lite 分支，进入后再由 `parseOptions` 取最后一个值；直接调用 `runLiteCommand` 则只看 `parseOptions` 结果。
- **缺值行为不一致**（实测核实）：

| 参数 | 类型 / 可选值 | 默认值 | 适用命令 | 生效条件与实际行为（含缺值处理） |
|---|---|---|---|---|
| `--kernel <name>` | string | `"core"` | 所有（Lite 分支） | 只有值恰好为 `"lite"` 才执行 Lite 逻辑；缺值时 `parseOptions` 取 `""`（若它是第一个 `--kernel` 则预检查也不会进 Lite 分支），其他值返回退出码 `0` 与 core kernel 提示（即使加了 `--json` 也是纯文本提示） |
| `--json` | boolean flag | `false` | 所有 | 成功与运行期错误输出 JSON；例外：①参数解析阶段的错误固定输出 JSON；②`kernel !== "lite"` 时输出纯文本提示 |
| `--profile <p>` | `safe` \| `balanced` \| `trusted` | `"balanced"` | `run`（仅**非 `--config`** 执行模式） | 在 `parseOptions` 立即校验，非法值抛 `LITE_INVALID_ARGUMENT`（退出码 `2`）。`run --enqueue` 忽略它；`--config` 模式**忽略它**，使用配置文件里的 `profile`（实测 config `profile: "trusted"` + CLI `--profile safe` 仍按 `trusted` 自动放行写文件） |
| `--yes` | boolean flag | `false` | `run`（执行模式） | 设置固定审批回调：`--yes` 时对所有 `ask` 审批返回 `"allow-session"`，不传时返回 `"deny"`。不会把 `deny` 画像项改成 `ask`（如 `safe` profile 下 `fs.write` 是 `deny`，加 `--yes` 仍然直接拒绝，不会触发回调）。`--enqueue`、`goals`、`diagnostics` 忽略 |
| `--enqueue` | boolean flag | `false` | `run` | 走内存 facade 入队分支，不创建 provider、不执行 `runOnce`、不写磁盘、不检查锁；与 `--profile`、`--config`、`--yes` 的模型配置无关 |
| `--idempotency <key>` | string | `undefined` | 仅 `run --enqueue` | 仅在 `--enqueue` 分支传给内存 facade 的 `submitTask`。由于 CLI 每次调用都新建一个内存 facade，跨两次 CLI 调用（甚至同进程两次 `runLiteCommand`）都不会去重；执行模式 `run` 完全忽略此参数（`submitUserMessage({ text: prompt })` 未传 `idempotencyKey`）。缺值时 `undefined`，不报错 |
| `--task-id <id>` | string | `"cli-task"`（仅 `--enqueue`） | 仅 `run --enqueue` | 只作为 `--enqueue` 内存结果的 `taskIdentifier` 返回；执行模式 `run` 完全忽略它（模型执行的真实任务 ID 由任务工具或 inbox `messageId` 决定）。缺值时 `undefined`（`?? "cli-task"` 回退默认） |
| `--config <file>` | string（文件路径） | `undefined`（走环境变量 provider） | `run`（执行模式） | 相对路径用 `path.resolve(cwd, configPath)` 解析为绝对路径（绝对路径原样使用）。设置后改用 `createProductKernelFromConfig`，忽略 `ASTRARRAY_LITE_API_KEY` 直连逻辑和 `--profile`。缺值（`--config` 放末尾）时 `undefined` 被当成“未传 `--config`”，静默回退到环境变量模式 |
| `--out <file>` | string（文件路径） | `<cwd>/.astarray-lite/diagnostics.json` | `diagnostics` | 输出路径经 `path.resolve(cwd, parsed.outPath ?? 默认路径)` 计算（相对路径相对工作区根解析，**不限制必须在工作区内**）。缺值（末尾 `--out`）时 `undefined`，静默回退到默认路径并正常退出 `0`（已实测） |

### 不存在的常用 CLI 选项

代码中**没有** `--help`（或 `-h`）、`--version`、`-V`、`--state-dir`、`--session-id`、`--project-id`、`--model`、`--base-url`、`--api-key`、`--timeout` 参数。核实结果：

- `node dist/cli/main.js --help`（未带 `--kernel lite`）：命中默认 core 分支，输出 `core kernel is not provided...`，退出码 `0`（实测）。
- `node dist/cli/main.js --kernel lite --help`：`--help` 落入未知选项，输出 `LITE_INVALID_ARGUMENT` JSON 错误，退出码 `2`。
- 想查看帮助/版本：阅读本手册，或在编程接口中读取导出的 `LITE_PACKAGE_VERSION` 常量。

## 4. 输出与错误格式契约

所有 CLI 输出（包括错误信息）都由 `src/cli/main.ts` 写入 **`process.stdout`**（非空时追加 `\n`），`process.stderr` 在 CLI 正常代码路径中不使用；`process.exitCode` 设为 `result.exitCode`。

| 场景 | 是否 `--json` | stdout 内容 | 退出码 |
|---|---|---|---|
| 未传 `--kernel lite` 或 `--kernel` 非 `lite` | 任意 | `core kernel is not provided by the astarray-lite package` | `0` |
| `run` 执行成功（`outcome` 非 `"error"`） | 否 | `result.text`；若文本为空字符串则输出 `(<outcome>)`（例如 `(completed)`、`(max-iterations)`） | `0` |
| `run` 执行成功 | 是 | `{"ok":true,"kernel":"lite","command":"run","mode":"execute","outcome":"completed","text":"...","toolCallCount":0}` | `0` |
| `run --enqueue` 成功 | 否 | `queued <taskIdentifier> (<status>)`（如 `queued cli-task (queued)`） | `0` |
| `run --enqueue` 成功 | 是 | `{"ok":true,"kernel":"lite","command":"run","mode":"enqueue","result":{"taskIdentifier":"...","missionIdentifier":null,"status":"queued","summaryPreview":"<prompt 前200字符>"}}` | `0` |
| `goals` 无目标 | 否 | `(no goals)` | `0` |
| `goals` 有目标 | 否 | 每行 `<goalState>\t<title>\t<goalTaskId>`（Tab 分隔） | `0` |
| `goals` | 是 | `{"ok":true,"kernel":"lite","command":"goals","goals":[LiteGoalProjection...]}` | `0` |
| `diagnostics` 成功 | 否 | 输出文件的绝对路径（单行） | `0` |
| `diagnostics` 成功 | 是 | `{"ok":true,"kernel":"lite","command":"diagnostics","path":"<绝对路径>"}` | `0` |
| 参数解析错误（未知 `--xxx`、非法 `--profile`） | **任意**（固定 JSON） | `{"ok":false,"kernel":"lite","error":{"code":"LITE_INVALID_ARGUMENT","message":"..."}}` | `2` |
| 运行期业务错误 | 否 | `error: <code>: <message>` | 见退出码映射 |
| 运行期业务错误 | 是 | `{"ok":false,"kernel":"lite","error":{"code":"<code>","message":"<message>"}}` | 见退出码映射 |

已知文案/消息细节（实测）：

- 空 prompt（`run` 无位置参数或只有空白字符串）在检查 API Key **之前**报错：`LITE_USER_MESSAGE_EMPTY`（`prompt must be non-empty`），退出码 `2`。
- 非 OpenAI 兼容接口 401/403 或本地无 key 时：缺 key 消息为 `set ASTRARRAY_LITE_API_KEY (and optionally ASTRARRAY_LITE_BASE_URL/ASTRARRAY_LITE_MODEL)`；HTTP 401/403 时 provider 返回 `code: "LITE_PROVIDER_AUTH_FAILED"`，但 `LiteKernelRuntime` 丢弃了 `errorMessage`、CLI 又把 `result.errorCode` 当 message 传入，因此最终 JSON 的 `error.message` 变成字面量 `"LITE_PROVIDER_AUTH_FAILED"`（实测如此），而不是 `"provider authentication failed"`。
- 非法命令或漏写命令时报错 message 固定为 `command must be run or goals`（尽管 `diagnostics` 受支持）。

## 5. 退出码表（CLI 层面）

映射函数 `exitCodeFor(code)`（`src/cli/lite-command.ts:100-112`）只看错误码字符串，与具体子命令无关：

| 退出码 | 触发条件（错误码） | 常见场景与实测表现 | 处理建议 |
|---|---|---|---|
| `0` | 无错误；或 `--kernel` 非 `"lite"`；或 `runOnce()` 返回的 `outcome` 不是 `"error"`（包括 `"completed"`、`"max-iterations"` 等） | 任务执行完成；`goals`/`diagnostics` 成功；未传 `--kernel lite` 提前退出；**工具审批被拒但模型随后给了文本回复**（工具结果带 `permission denied`） | 不要只看退出码判断工具是否写入成功：用 `--json` 检查 `outcome`，或查看模型回复与工具记录；确认目标文件状态 |
| `1` | `LITE_INTERNAL_ERROR`、所有未被下方特判的 `LiteError.code`（如 `LITE_LOCK_HELD`、`LITE_STATE_CORRUPT`、`LITE_RECOVERY_REQUIRED`、`LITE_SCHEMA_UNSUPPORTED`、`LITE_PROVIDER_REQUEST_FAILED`、`LITE_PROVIDER_RATE_LIMITED`、`LITE_TURN_BUDGET_EXHAUSTED` 等）；或 provider turn `outcome === "error"` 但 `errorCode` 不在特判集合中 | 状态目录被另一个内核锁住（`LITE_LOCK_HELD`）；`state.json`/`records.json` 损坏且 `.bak` 不可用；provider 返回 429/500 或网络失败（`LITE_PROVIDER_REQUEST_FAILED`）；`sequence.json` schema 不兼容 | 锁冲突先确认没有其他进程在运行；provider 429/5xx 稍后重试（CLI 单次运行内部不做 HTTP 自动重试）；状态损坏按 [持久化与恢复设计](../explanation/persistence-and-recovery.md) 排查 `.bak` |
| `2` | `LITE_INVALID_ARGUMENT` 或 `LITE_USER_MESSAGE_EMPTY` | 未知 `--flag`、非法 `--profile`、`--profile` 缺值、空 prompt、未知子命令、漏写子命令 | 检查参数拼写与取值范围，给 `run` 传非空 prompt |
| `3` | `LITE_TASK_NOT_FOUND` | `exitCodeFor` 中保留了该映射，但当前 CLI 三个受支持的子命令在执行路径中没有按 `--task-id` 查找任务的逻辑，正常 CLI 调用基本不会触发 `3`（`--task-id` 只在 `--enqueue` 回显） | 若编程式封装把自定义 `LiteError("LITE_TASK_NOT_FOUND")` 传入同一映射会得 `3`；检查任务 ID 是否存在 |
| `4` | `LITE_PERMISSION_DENIED`、`LITE_PERMISSION_TIMEOUT`、`LITE_PROVIDER_AUTH_FAILED` 作为**顶层错误**或 `runOnce()` `outcome: "error"` 的 `errorCode` 返回 | 未设置 `ASTRARRAY_LITE_API_KEY`（非 `--config`）；HTTP 401/403；`--config` 的 `credentialReference` 指向的环境变量未配置或为空；provider 轮次因权限错误中断 | 检查环境变量名拼写、Key 是否有效、`credentialReference` 指向的变量是否非空；确认凭据已注入到运行 CLI 的同一进程环境 |

退出码与错误的完整关系（含工具级 errorCode 不冒泡为退出码的原因）见 [errors-and-exit-codes.md](errors-and-exit-codes.md)。
