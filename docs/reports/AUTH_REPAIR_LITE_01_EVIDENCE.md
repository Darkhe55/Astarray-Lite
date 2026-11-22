# AUTH-LITE-01 完成证据

任务卡：`docs/tasks/AUTH_REPAIR_LITE_01.md`
日期：2026-11-22
版本：`astarray-lite 0.1.0-alpha.1`
环境：Windows 10（10.0.19045），Node.js v26.13.1，npm 11.20.0

## 交付摘要

1. **只读能力查询**：`PermissionService.describe()` / `ProductKernel.queryPermissionCapabilities()` 返回版本化快照，来自当前实例真实注册表：每个工具的名称、摘要、能力、是否可执行、动作（`invoke`）、整工具决定与来源、输入 schema、参数规则；同时声明 `availability.toolDecisions / argumentRules / approvalRead / approvalWrite`、支持的规则类型、`policyVersion`、`revision`、`configStatus` 与 `approvalPersistence: "memory"`。未注册但仍有旧设置的条目进入 `staleToolSettings`。
2. **持久化三态与参数规则**：`permissions.json`（原子写 + `.bak`）保存按规范工具名的 `allow/ask/deny/null` 与规则；兼容旧 `enable/disable`（`toolOverrides`、`tools` 字符串与裸字符串映射）。规则按真实 schema 校验：`equals`、`one-of`、`pattern`、`path-under`；整工具 deny 优先，合法命中按 `deny > ask > allow` 取最严，未命中回退工具决定/能力/画像。非法值、嵌套路径、非字符串 pattern、绝对路径与 `..` 均被拒绝并给出可区分的错误码。
3. **执行器接线**：产品构造的 `ToolExecutor` 使用同一 `PermissionService` 的钩子。审批绑定工具、规范化参数摘要、项目作用域与 `policyVersion`；配置变更会立即作废待审批并清空会话授权。待审批、拒绝、超时、无裁决都保证受控工具未执行。审批只存在于进程内，重启后旧批准全部失效；配置持久化在项目状态目录。
4. **公开审批服务**：`listPermissionApprovals()` 列出同一实例的待审批（稳定 `ask_...` ID、脱敏摘要、参数摘要、作用域、策略版本、过期时间）；`decidePermissionApproval()` 支持 `allow-once/allow-session/deny`；`queryApproval()` 区分 `pending/approved/denied/expired/stale/already-decided/unknown`。重复或并发决定只生效一次；决定与来源写入 `audit.jsonl`（脱敏，仅摘要）。

## 公开入口

- `PermissionService`（`src/permissions/permission-service.ts`）
- `ProductKernel.queryPermissionCapabilities / listPermissionApprovals / decidePermissionApproval / evaluatePermission / setToolPermission / setToolArgumentRules`
- `ProductGuiAdapter` 同名转发方法
- 类型与契约：`LitePermissionCapabilitySnapshot`、`LitePermissionEvaluation`、`LitePendingApproval`、`LiteApprovalDecisionResult`、`LiteArgumentRule`、`LitePermissionConfig`
- 新错误码：`LITE_PERMISSION_RULE_INVALID`、`LITE_PERMISSION_RULE_UNSUPPORTED`、`LITE_PERMISSION_CONFIG_INVALID`

## 规则语义

| 操作符 | 适用参数类型 | 值 | 匹配 |
|---|---|---|---|
| `equals` | string / number / integer / boolean | 标量，且满足参数 schema（枚举、范围、长度等） | 规范 JSON 相等 |
| `one-of` | 同上 | 非空标量数组（≤50） | 任一相等 |
| `pattern` | string | 可编译正则（≤500） | 正则命中 |
| `path-under` | 路径类参数（`path`、`cwd`、`targetPath` 等） | 工作区相对路径 | `/` 规范化、Windows 不分大小写、拒绝绝对路径与 `..` |

## 验收矩阵

| 任务卡要求 | 证据 |
|---|---|
| 能力查询来自真实注册表、版本化、声明可用性 | `tests/permissions/permission-service.test.ts`（describe 用例） |
| 未实现/非法规则在查询与写入明确报告 | `tests/permissions/argument-rules.test.ts`（unsupported/invalid 用例）、service 用例 |
| 三态持久化、旧 enable/disable 兼容 | `tests/permissions/permission-config-store.test.ts`、`tests/product/permission-product.test.ts`（legacy 用例） |
| 整工具 deny 优先、规则最严、未命中回退 | `tests/permissions/argument-rules.test.ts`（precedence）、service 用例 |
| 同名参数按工具隔离 | `tests/permissions/argument-rules.test.ts`（isolates same-named arguments） |
| 非法值、路径规范化、工具移除后的旧设置 | 上述三个测试文件对应用例 |
| 产品执行器接入；询问/拒绝/超时/重复执行次数 | `tests/product/permission-product.test.ts`（5 个执行用例） |
| 待审批列表、批准/拒绝、重复提交、过期、来源记录 | service 用例（lists/denies/times out/invalidates）、审计断言 |
| 独立实例隔离 | service 与 product 用例各一处 |
| 重启后旧批准失效、配置保留 | product `persists decisions across restart`、service 重载用例 |
| 每类参数规则正反例 | argument-rules 用例（equals/one-of/pattern/path-under） |

## 命令与结果

```text
npm run typecheck        通过
npm test                 79 个文件通过 / 1 个 live 用例跳过；381 用例通过 / 382
npm run build            通过
npm run verify:pack      通过：396 个 dist 文件，无源码泄漏
npm run check            以上四步串联，退出码 0
```

## 构建产物公开查询（dist）

用 `dist/index.js` 的真实构建产物创建内核、注册计数工具后调用公开查询：

```json
{
  "packageVersion": "0.1.0-alpha.1",
  "bootstrap": {
    "schemaVersion": 1,
    "kernel": "lite",
    "policyVersion": "pv-0",
    "configStatus": "missing",
    "approvalPersistence": "memory",
    "availability": { "toolDecisions": true, "argumentRules": true, "approvalRead": true, "approvalWrite": true },
    "ruleTypes": ["equals", "one-of", "pattern", "path-under"],
    "tool": { "toolName": "evidence_tool", "capability": "fs.write", "executable": true, "decision": "ask", "decisionSource": "profile", "toolDecision": null, "actions": ["invoke"] },
    "pendingApprovals": 0
  },
  "evaluationBefore": { "decision": "ask", "source": "profile" },
  "ruleEvaluation": { "decision": "deny", "source": "rule" },
  "toolEvaluation": { "decision": "deny", "source": "tool" },
  "executions": 0
}
```

## 未覆盖与限制

- 审批队列只在本进程内有效（`approvalPersistence: "memory"`）；重启后旧请求不可恢复，符合任务卡的失效要求。
- 路径大小写折叠仅 Windows 生效；其他平台的路径语义按原样比较。
- UI 端适配与展示属于 `AUTH-UI-01`，不在本卡范围；本卡只提供内核公开服务与类型。
- 未提供面向最终用户的 CLI 权限命令；CLI 仍走画像与 `--yes`，本卡验收以产品入口与执行器为准。
