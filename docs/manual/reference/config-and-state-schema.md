# 配置文件与状态文件 Schema

> 最后核实日期 2026-12-25 ｜ git HEAD `a2c95ef`

核实来源：`src/product/config.ts`、`src/permissions/permission-config-store.ts`、`src/permissions/argument-rules.ts`、`src/persistence/`、`src/tasks/`、`src/monitors/monitor-registry.ts` 与 `schemas/task-record.schema.json`。`schemas/` 目录里只有 `task-record.schema.json` 一个 JSON Schema 文件，产品配置与权限配置都没有独立的 `.schema.json` 文件，而是由 TypeScript 解析函数做运行时校验。

另外注意：`package.json` 的 `"files"` 只有 `["dist"]`，`scripts/verify-package.mjs` 明确禁止打包产物里出现 `schemas/`，因此 **`schemas/task-record.schema.json` 只存在于源码仓库中，不会随 `npm pack` tarball 安装到消费方**。

## 1. 产品配置文件：`ProductConfigV1`（`--config` / `createProductKernelFromConfig`）

代码中没有默认配置文件路径（CLI 不会自动去找 `.astarray-lite/config.json` 或 `product.json`）：只有显式传 `--config FILE` 或调用 `createProductKernelFromConfig({ configPath, ... })` 时才读取。

### 完整 JSON 示例（可直接使用）

```json
{
  "schemaVersion": 1,
  "provider": {
    "providerId": "openai",
    "baseUrl": "https://api.openai.com/v1",
    "modelIdentifier": "gpt-4.1-mini",
    "timeoutMilliseconds": 120000
  },
  "credentialReference": "ASTRARRAY_LITE_API_KEY",
  "profile": "balanced",
  "maxOutputTokens": 4096,
  "image": {
    "modelIdentifier": "gpt-image-1"
  },
  "telemetry": "off"
}
```

`credentialReference` 的值是**凭据标识**，在使用默认 `EnvironmentCredentialStore` 的 CLI 模式下就是环境变量名（上例等价于读取 `process.env.ASTRARRAY_LITE_API_KEY`，但也可以改成 `"MY_PROVIDER_KEY"` 读取任意环境变量）。配置文件里**严禁写入明文 `apiKey` 字段**。

### 字段 Schema 表（`parseProductConfig` 精确规则）

| 字段路径 | 类型 | 必填 | 默认值 / 约束 | 违规错误码与处理建议 |
|---|---|---|---|---|
| `schemaVersion` | number，字面量 `1` | 是 | 严格等于 `1`（`!==` 判断，字符串 `"1"` 不通过） | 不等于 1 抛 `LITE_SCHEMA_UNSUPPORTED`（CLI 退出码 `1`）。改为数字 `1` |
| `apiKey`（顶层） | — | 禁止存在 | 只要键存在（`!== undefined`）即拒绝 | 抛 `LITE_INVALID_ARGUMENT`（退出码 `2`）：`config must not contain apiKey; use credentialReference`。把密钥放进环境变量并填 `credentialReference` |
| `provider.apiKey` | — | 禁止存在 | 同上 | 抛 `LITE_INVALID_ARGUMENT`（`provider must not contain apiKey; use credentialReference`） |
| `provider` | object（非 null、非数组） | 是 | 内部字段会被裁剪重组：未声明的额外字段不会保留到解析结果里 | 非对象抛 `LITE_INVALID_ARGUMENT`（`provider must be an object`） |
| `provider.providerId` | string | 否 | 非空且 trim 后非空字符串；缺省时不传给 provider，`OpenAiCompatibleProvider` 默认用 `"openai"` | 空字符串抛 `LITE_INVALID_ARGUMENT` |
| `provider.baseUrl` | string | 是 | 非空字符串；OpenAI 兼容基础地址，provider 自动去尾部 `/` 后拼 `/chat/completions` | 缺失/空字符串抛 `LITE_INVALID_ARGUMENT` |
| `provider.modelIdentifier` | string | 是 | 非空字符串（供应商模型 ID） | 缺失/空字符串抛 `LITE_INVALID_ARGUMENT` |
| `provider.timeoutMilliseconds` | number | 否 | 必须是**正整数**（`Number.isInteger(v) && v > 0`）；省略时用 `OpenAiCompatibleProvider` 默认 `120_000` ms | 0、负数、小数、字符串抛 `LITE_INVALID_ARGUMENT`（`timeoutMilliseconds must be positive`） |
| `credentialReference` | string | 是 | 非空字符串；在 `CredentialStore.get(reference)` 中查询密钥。环境变量模式下 `undefined` 或 `""` 视为缺失（纯空格字符串会被当成有效值） | 缺失/空串抛 `LITE_INVALID_ARGUMENT`；若字段合法但凭据在 store 中取不到则抛 `LITE_PROVIDER_AUTH_FAILED`（`credential <reference> is not configured`，CLI 退出码 `4`） |
| `profile` | string | 是 | 只能是 `"safe"`、`"balanced"`、`"trusted"`；CLI `--config` 模式下优先于 `--profile` 参数 | 非法值抛 `LITE_INVALID_ARGUMENT`（退出码 `2`） |
| `maxOutputTokens` | number | 否 | 正整数；省略时 `LiteKernelRuntime` 用 `4_096`。作为 HTTP body 的 `max_tokens` 发送 | 非正整数抛 `LITE_INVALID_ARGUMENT`（`maxOutputTokens must be positive`） |
| `image` | object | 否 | 若存在必须是普通对象；提供后内核注册 `image_edit` 工具的前提是能取到密钥：`config.image !== undefined && imageKey !== undefined` | `image` 非对象抛 `LITE_INVALID_ARGUMENT` |
| `image.modelIdentifier` | string | 有 `image` 时必填 | 非空字符串；作为 `OpenAiImageProvider` 默认模型（缺省 baseUrl 用 `config.provider.baseUrl`） | 缺失/空串抛 `LITE_INVALID_ARGUMENT` |
| `image.baseUrl` | string | 否 | 若提供必须非空字符串；缺省用 `config.provider.baseUrl`；调用 `${baseUrl}/images/edits` | 空字符串抛 `LITE_INVALID_ARGUMENT` |
| `telemetry` | string | 否 | 只能是 `"off"` 或 `"anonymous"`，缺省为 `undefined`。**代码现状**：字段通过校验并保留在解析结果中，但 `createProductKernelFromConfig` **完全不使用它**，没有任何遥测开关逻辑被激活 | 非法值抛 `LITE_INVALID_ARGUMENT`（`telemetry must be off or anonymous`） |

其他未列出的顶层或嵌套额外字段（除 `apiKey` 被显式拦截外）在 `parseProductConfig` 中会被**静默忽略并剥离**（返回的新对象只含上表已知字段）。因此拼错字段名（例如把 `baseUrl` 写成 `baseURL`）会表现为必填字段缺失错误，而多余的自定义注释字段不会报错。

### 配置文件读取/保存 API 行为与错误表

| 函数 | 行为 | 触发错误码（CLI 退出码）与处理建议 |
|---|---|---|
| `parseProductConfig(value: unknown): ProductConfigV1` | 纯同步校验并返回剥离多余字段后的新对象，不写盘 | `LITE_INVALID_ARGUMENT`（2）、`LITE_SCHEMA_UNSUPPORTED`（1）。调用方修正字段后重试 |
| `loadProductConfig(filePath: string): Promise<ProductConfigV1>` | `fs.readFile(filePath, "utf8")` → `JSON.parse` → `parseProductConfig` | 文件不存在/不可读：`LITE_INVALID_ARGUMENT`（message `product config file could not be read`，退出码 `2`）；JSON 语法错：`LITE_STATE_CORRUPT`（`product config is not valid JSON`，退出码 `1`）；字段/schema 错：按上表。注意**不会读取 `.bak` 回退**（`loadProductConfig` 直接 `fs.readFile`） |
| `saveProductConfig(filePath, config): Promise<void>` | 先 `parseProductConfig` 校验 → `writeJsonAtomic(filePath, filePath + ".bak", validated)`（若原文件已存在会生成 `.bak`） | 校验失败抛对应 `LiteError`；写盘提交失败抛 `LITE_INTERNAL_ERROR`（`failed to commit ...`） |
| `createProductKernelFromConfig({ workspaceRootPath, configPath, credentialStore, sessionId, projectIdentifier, approvalHandler? })` | 读取并校验配置 → `createProviderFromCredential` 取凭据构造 `OpenAiCompatibleProvider` → 若配了 `image` 且凭据存在则构造 `OpenAiImageProvider` → 调 `createProductKernel` | 凭据缺失抛 `LITE_PROVIDER_AUTH_FAILED`（4）；`configPath` 需调用方解析好路径（CLI 已用 `path.resolve(cwd, configPath)` 解析）。**不会自动把 CLI 的 `--profile` 覆盖进去**，使用配置里的 `profile` |

## 2. 权限配置文件：`.astarray-lite/permissions.json`

由 `ProductKernel` 的 `PermissionService` 通过 `PermissionConfigStore` 读写。正常序列化格式 `LitePermissionConfig`：

```json
{
  "schemaVersion": 1,
  "revision": 2,
  "tools": {
    "write_file": {
      "decision": "ask",
      "rules": [
        {
          "ruleId": "rule_docs_allow",
          "argument": "path",
          "operator": "path-under",
          "value": "docs",
          "decision": "allow"
        }
      ]
    },
    "shell": {
      "decision": null,
      "rules": []
    }
  }
}
```

| 字段 | 类型 | 规则与约束 |
|---|---|---|
| `schemaVersion` | number（可选写入兼容） | 若显式存在且 `!== 1` 抛 `LITE_SCHEMA_UNSUPPORTED`；省略时按 `1` 处理 |
| `revision` | number（可选写入兼容） | 非负整数（`>= 0` 的 integer），省略时默认 `0`；非整数/负数抛 `LITE_PERMISSION_CONFIG_INVALID`。`policyVersion` 格式为 `pv-<revision>` |
| `tools` / `toolOverrides` | `Record<工具名, 工具配置>` | 优先取 `tools`，其次取旧字段 `toolOverrides`；两者都没有且顶层还有其他非 `schemaVersion`/`revision` 的键时，按“裸映射表”解释其余键 |
| `tools.<name>`（工具配置值） | 字符串 或 object | 字符串形式：直接作为 decision（支持旧别名 `"enable"` → `"allow"`、`"disable"` → `"deny"`，以及 `"allow"`/`"ask"`/`"deny"`；非法字符串抛 `LITE_PERMISSION_CONFIG_INVALID`），`rules` 置 `[]`。对象形式：`decision` 可省略（视为 `null`）或为上述合法值/`null`；`rules` 可省略（视为 `[]`）但若是数组则逐项经 `parseStoredArgumentRule` 解析 |
| 存储态 `rules[]` 元素 | object | 字段名不同于输入：已存规则要求 `ruleId`（必填，匹配 `^[A-Za-z0-9_.:-]{1,64}$`）、`argument`、`operator`（`equals`/`one-of`/`pattern`/`path-under`）、`value`、`decision` 全部合法；注意 `parseStoredArgumentRule` 不会像写入时那样验证 `value` 是否匹配工具 JSON schema（只检查标量类型，one-of 元素只限 string/number/boolean） |

**容错加载策略（与其他状态文件很不同）**：`PermissionConfigStore.load()` 在以下情况**不会阻止内核启动**，而是返回空配置 `{ schemaVersion: 1, revision: 0, tools: {} }` 并给出 `status`：

- 主备文件都不存在 → `configStatus: "missing"`（默认）；
- 主文件 JSON 坏但 `.bak` 好 → 用 `.bak` 解析，`configStatus: "recovered-from-backup"`；
- 主坏备也坏、schemaVersion 不是 1、字段类型非法或 rule 解析抛 `LiteError` → 捕获后 `configStatus: "corrupt"`（`LITE_ERROR_CODES` 对应的 permission config/rule 错误码在此被吞掉转为降级状态，不回退授予额外权限——空配置意味着回退到 profile 默认矩阵，UI 应检查 `queryPermissionCapabilities().configStatus` 提示用户配置降级）。非 `LiteError` 的意外异常（极少见）仍会抛出。

## 3. 内核与任务持久化文件 Schema 汇总

完整默认目录树（均在 `<workspaceRoot>/.astarray-lite/` 下，括号标注是否默认创建）：

```text
.astarray-lite/
├── state.json                  # recoverLiteState 首次启动创建（含 state.json.bak）
├── state.json.bak              # 二次写入后保留上一份
├── sequence.json               # 有任务操作时写入 / recoverLiteState 初始化（含 sequence.json.bak）
├── sequence.json.bak
├── tasks/
│   └── records.json            # TaskStore.persist 写入任务记录数组（无 .bak）
├── inbox/
│   ├── journal.jsonl           # 用户消息事件溯源日志（权威）
│   ├── index.json              # 派生索引（写入失败可忽略；含 index.json.bak）
│   └── index.json.bak
├── permissions.json            # 修改工具权限/规则时写入（含 permissions.json.bak）
├── permissions.json.bak
├── audit.jsonl                 # 每次审批结算追加（best-effort）
├── locks/
│   └── kernel.lock             # start() 创建，正常 stop() 删除
├── runs/
│   └── run-1/                  # 目录名为 runId（默认 "run-1"）
│       ├── transcript.jsonl    # ReplyRecord 回复记录
│       └── model-notes.jsonl   # 供既有 GUI 兼容读取的 ModelNoteRecord
├── file-backups/               # write_file 覆盖/replace_in_file 的 pre-image 备份（非 LitePaths.backupsDirectory）
│   └── <backupId>/
│       ├── snapshot.bin
│       ├── manifest.json
│       └── manifest.json.bak
├── tasks/<taskId>/             # 模型工具 task_complete / mark_task_stale 归档时生成的任务文档目录
└── archive/                    # 归档记录目录（archive/tasks/<taskId>.json、archive/user-messages 等）
```

以下子目录只出现在 `LitePaths` 定义中或由独立模块按需创建，默认 `ProductKernel` 不会主动写入：`memory/`、`monitors/`（及 `monitors/samples/`）、`context/`（及 `context/snapshots/`）、`backups/`（注意与 `file-backups/` 区分：`backups/` 被 `ToolPackageService.delete` 用于存被删工具包副本 `backups/tool-packages/...`）、`tool-packages/`。

### 各文件字段 Schema 表

| 文件 | Schema / 结构要点 | 校验强度与错误码（处理建议） |
|---|---|---|
| `state.json` | `LitePersistedState`：`{ schemaVersion: 1, revision: 正整数(>=1), status: LiteKernelStatus 10 态之一, updatedAtIso: 非空 string }`。新建默认 `status: "booting"` | `recoverLiteState` 调 `validatePersistedState` 强校验；主坏从 `.bak` 恢复，双坏抛 `LITE_RECOVERY_REQUIRED`（cause 为 `LITE_STATE_CORRUPT` 或 `LITE_SCHEMA_UNSUPPORTED`）。CLI `diagnostics` 用 `readJsonWithBackup` 只验 JSON 语法，然后直接取 `.status` 字符串（不验枚举值） |
| `sequence.json` | `LiteTaskSequence`：`{ schemaVersion: 1, revision: 正整数, activeTaskId: string \| null, pendingTaskIds: string[], updatedAtIso: string }` | 读写均调 `validateTaskSequence`：`activeTaskId` 非空字符串且不得出现在 `pendingTaskIds` 内、pending ID 非空且无重复（`LITE_STATE_CORRUPT`）；`schemaVersion !== 1` 抛 `LITE_SCHEMA_UNSUPPORTED`；`revision < 1` 或非整数抛 `LITE_STATE_CORRUPT`。`TaskSequenceStore.read` 主文件坏会读 `.bak`，若 `.bak` 也存在则从备份值返回（但不自动把主文件写回，只有 `recoverLiteState` 会把备份写回主文件） |
| `tasks/records.json` | `LiteTaskRecord[]`（见下方专表） | `TaskStore.load` 只做：JSON.parse 成功 → `Array.isArray` → 每项是非 null 对象且 `taskId` 为 string。不验证其他字段和 status 枚举，也不读 `.bak`；不满足上述条件抛 `LITE_STATE_CORRUPT` |
| `inbox/journal.jsonl` | 每行一个事件：`{ type: "enqueue", message: LiteUserMessage, idempotencyKey? }` \| `{ type: "admit", messageId, atIso }` \| `{ type: "resolve", messageId, disposition, reason?, createdTaskIds?, turnId?, atIso }` \| `{ type: "withdraw", messageId, atIso }` | 任一行 JSON.parse 失败抛 `LITE_STATE_CORRUPT`（`details.line` 给行号）；引用不存在 messageId 抛 `LITE_STATE_CORRUPT`；若消息状态流转非法（如对 resolved 再 admit）抛 `LITE_USER_MESSAGE_ALREADY_RESOLVED` 等。在 `recoverLiteState` 里全部包装为 `LITE_RECOVERY_REQUIRED` |
| `inbox/index.json` | `{ schemaVersion: 1, revision: number, updatedAtIso: string, messages: LiteUserMessage[] }` | 纯派生快照；启动加载不读它（只重放 journal 后重写它）。损坏不影响恢复 |
| `locks/kernel.lock` | `LiteLockRecord`：`{ schemaVersion: 1, token: 非空 string(UUID), pid: 正整数, hostname: 非空 string, startedAtIso: string, heartbeatAtIso: string, kernelVersion: string }` | `readHolder` 严格校验以上字段；`schemaVersion` 非 1 抛 `LITE_SCHEMA_UNSUPPORTED`，其余结构问题抛 `LITE_STATE_CORRUPT`。损坏锁文件不会被静默接管 |
| `runs/<runId>/transcript.jsonl` | 每行 `ReplyRecord`：`{ schemaVersion: 1, kind: "reply", replyId: "msg_...", runId: string, text: string(<=32768), attachments: {path,sizeBytes}[], resolvesActiveUserMessage: boolean, createdAtIso: string }` | JSONL 坏行抛 `LITE_STATE_CORRUPT`。`queryHistory` 只筛 `kind === "reply"` |
| `runs/<runId>/model-notes.jsonl` | 每行 `{ schemaVersion: 1, kind: "model-note", replyId, runId, text, createdAtIso }` | 供外部既有 GUI 日志阅读器兼容使用；`queryHistory` 不读它 |
| `audit.jsonl` | `{ schemaVersion: 1, atIso, requestId, toolName, capability, scope, policyVersion, argumentsDigest, status: "approved"\|"denied"\|"expired"\|"stale", decision: "allow-once"\|"allow-session"\|"deny"\|null, decisionSource: "user"\|"external"\|"policy"\|"timeout"\|null }` | 只写不读（内核启动不加载它）；写失败忽略 |
| `monitors/definitions.json` | `{ schemaVersion: 1, revision: number, updatedAtIso: string, monitors: LiteMonitorSpec[] }` | 仅在使用 `MonitorRegistry` 时读写；`load()` 要求 schemaVersion 1 且 `monitors` 是数组（否则 `LITE_STATE_CORRUPT`），数量不超 24/12 且每个 spec 通过 `validateMonitorSpec` |

### `LiteTaskRecord` 字段与 `schemas/task-record.schema.json`

`LiteTaskRecord` 仓库 schema 文件 `schemas/task-record.schema.json`（draft 2020-12，`$id: "https://astarray.dev/schemas/lite-task-record.json"`）要点如下（运行时 `src/tasks/task-record.ts` 是 TypeScript 接口，JSON schema 是其文档化镜像）：

| 字段 | 类型 / 枚举 / 约束 | 必填（schema） | 说明 |
|---|---|---|---|
| `schemaVersion` | `const: 1` | 是 | 固定 1 |
| `taskId` | string，minLength 1 | 是 | `createTaskRecord` 默认生成 `tsk_<26位 Crockford base32>` |
| `revision` | integer，minimum 1 | 是 | 每次 patch/状态变更 +1 |
| `title` / `objective` | string，minLength 1 | 是 | `createTaskRecord` 会 trim 校验非空 |
| `constraints` / `acceptanceCriteria` | string[] | 是 | 默认 `[]`；验收标准非空时 `task_complete` 的 `criteriaResults` 必须逐项覆盖 |
| `status` | enum：`pending` \| `active` \| `running` \| `blocked` \| `done` \| `stale` \| `cancelled` | 是 | 初始 `pending`；终态为后三者 |
| `taskKind` | enum：`normal` \| `goal` | 是 | 默认 `normal` |
| `parentGoalId` | string，minLength 1 | 否 | 所属父目标 ID |
| `goal` | object（`additionalProperties: false`），字段见下 | `taskKind === "goal"` 时必填 | `goalState`: `pursuing`/`waiting`/`achieved`/`abandoned`；`situation`（非空）；`successCriteria`（`minItems: 1`、元素非空）；`childTaskIds`（唯一字符串数组）；`reviewPolicy`（`{ trigger: "after-children"\|"interval"\|"manual", intervalSeconds?: 正整数 }`，`additionalProperties: false`）；`reviewRequested` boolean；`reviewCount` / `noProgressReviewCount`（非负整数）；可选 `lastReviewedAtIso`、`nextReviewAtIso`、`achievedAtIso`、`abandonedAtIso`（date-time） |
| `createdAtIso` / `updatedAtIso` | string（schema 标 `date-time`） | 是 | ISO 时间 |
| `source` | object（`additionalProperties: false`）：`kind` 为 `user`/`agent`/`system`，可选 `messageId`、`parentTaskId` | 是 | 默认 `{ kind: "agent" }` |
| `detailDocumentPath` | string，minLength 1 | 是 | 默认 `tasks/<taskId>/task.md` |
| `progressNotes` | `{ atIso, turnId, note }[]`（`additionalProperties: false`） | 是 | 默认 `[]` |
| `evidence` | `{ kind: "file"\|"command"\|"url"\|"note", reference, summary, contentHash? }[]`（`additionalProperties: false`） | 是 | 默认 `[]`；注意工具 `task_complete` 写入 `TaskStore` 的 evidence 只保留 `kind`/`reference`/`summary` 三个字段（`summary` 缺省转成 `""`） |
| `blockedReason` | string | 否 | 非阻断状态清除需传 `patch.blockedReason: null`（`applyTaskPatch` 中 `null` 映射为 `undefined`；TS 接口是 `string \| undefined`） |
| `attempts` | integer，minimum 0 | 是 | 默认 `0`（代码未见自动递增逻辑） |
| `followUpTaskIds` | string[] | 是 | 默认 `[]` |
| `reviewOfTaskId` | string | 否 | `completion-verifier` 创建复查任务时写入原任务 ID |
| `completedAtIso` / `archivedAtIso` / `archiveReason` | string | 否 | 终态归档信息（`status: "done"` 时同时写 `completedAtIso` 与 `archivedAtIso`） |

Schema 顶层没有设置 `"additionalProperties": false`，允许携带额外属性，但 TypeScript 接口与 `createTaskRecord` 固定按上表字段构造。

## 4. 配置文件 Schema 问题排查速查

| 症状 | 最可能原因 | 处理 |
|---|---|---|
| `run --config cfg.json` 退出码 2，报 `product config file could not be read` | `--config` 相对路径相对 `process.cwd()`（而非 `dist/` 或脚本所在目录）解析；或文件名拼错 | 打印/确认当前终端目录，或传 `--config` 绝对路径 |
| 退出码 1，报 `product config is not valid JSON` | JSON 文件里有尾随逗号或注释（`JSON.parse` 不支持 JSONC/注释） | 移除注释和尾随逗号；不要给配置文件加 `.jsonc` 语法 |
| 退出码 1，报 `unsupported product config schema` | `schemaVersion` 写成了 `"1"` 或缺字段 | 改成数字 `1` |
| 退出码 4，报 `credential XXX is not configured` | 配置文件 `credentialReference` 是环境变量名，但该环境变量未设置或值为空串 `""`（纯空格不算空） | 检查 `$env:XXX` 是否与 `credentialReference` 字符串完全一致 |
| 修改 `permissions.json` 后没生效，`configStatus` 显示 `corrupt` | 手工写入了不在工具 `properties` 里的规则字段、非法 operator 或非法 revision；加载器已回退为空配置（用 profile 默认矩阵） | 用 `kernel.setToolPermission` / `setToolArgumentRules` 写入（带 schema 校验），并检查 `queryPermissionCapabilities().configStatus === "ok"` |
