# Astarray Lite

[简体中文](README.md) | English

A single-agent task kernel. The Lite edition is designed for desktop/CLI embedding: one kernel, one active task, one active user message, with built-in tools, approvals, persistence, and recovery.

- Version: `0.1.0-alpha.1` (unsigned internal beta)
- Node.js: >= 20
- Runtime dependencies: 0 (devDependencies only)
- User manual: [docs/manual/README.md](docs/manual/README.md) (Chinese, organized by Diátaxis).

## Quick start

```powershell
npm ci
npm run build
node dist/cli/main.js --kernel lite run "Hello"
```

Without an API key, the CLI exits with `LITE_PROVIDER_AUTH_FAILED` (exit code 4). A real model call requires:

```powershell
$env:ASTRARRAY_LITE_API_KEY = "sk-..."
$env:ASTRARRAY_LITE_BASE_URL = "https://api.openai.com/v1"   # optional
$env:ASTRARRAY_LITE_MODEL = "gpt-4.1-mini"                   # optional
node dist/cli/main.js --kernel lite run "List the current directory"
```

## CLI

```text
astarray-lite run  [--json] [--yes] [--enqueue] [--profile safe|balanced|trusted]
                   [--idempotency KEY] [--task-id ID] [--config FILE] <prompt>
astarray-lite goals [--json]
astarray-lite diagnostics [--json] [--out FILE]
```

| Command | Description |
|---|---|
| `run` | Executes one task turn; `--enqueue` only enqueues without executing |
| `goals` | Reads project state and lists the goal task projection |
| `diagnostics` | Generates a redacted diagnostic bundle (events, metrics, state) |

`--kernel lite` must be passed explicitly. If omitted (or set to another value), the CLI reports that the core kernel is not provided by this package and exits with code `0` without running a task.

Exit codes: `0` success, `2` invalid arguments, `3` task not found, `4` permission/credential failure, `1` other errors.

## Using as a library

```ts
import {
  createLiteApplication,
  createProductKernel,
  OpenAiCompatibleProvider,
} from "astarray-lite";

const app = await createLiteApplication({
  kernel: "lite",
  stateDirectory: ".astarray-lite",
  workspaceRootPath: process.cwd(),
});
await app.submitTask({
  sessionId: "s1",
  taskIdentifier: "t1",
  prompt: "hello",
});
```

`createProductKernel` provides tool registration, permissions, approvals, task persistence, history, and goal projection; `ProductGuiAdapter` is the GUI port adapter layer.

## Data and state

- Default state directory: `.astarray-lite/` under the workspace (task sequences, records, replies, events, locks).
- Passing `allowExternalStateDirectory: true` to `createProductKernel` (or the lower-level `resolveLitePaths`) places state outside the workspace (`LiteApplicationOptions` does not expose this field).
- Pre-image backups are saved before writing files; state files use atomic writes plus `.bak` backups.
- Only one kernel may hold the lock on a given workspace at a time; stale locks from crashed processes can be taken over under the stale-lock policy.
- Crash recovery runs at startup, handling unfinished turns, unknown tool results, and corrupted state.

## Permissions and approvals

Three permission profiles:

| profile | Behavior |
|---|---|
| `safe` | Read-only tools allowed by default; writes/execution require approval |
| `balanced` (default) | Common reads and writes allowed; dangerous operations require approval |
| `trusted` | Automatically allowed within the session, still bounded by the capability table |

Approvals go through the `approvalHandler` callback (implemented separately by desktop/CLI) and support `allow-once` / `allow-session` / `deny`. Path safety, sensitive file, and prompt injection scans run before tool execution.

## Model providers

- Any OpenAI-compatible endpoint (`/chat/completions`).
- 22 built-in presets (`LITE_PROVIDER_PRESETS`): iFlytek Spark (xfyun), OpenAI, DeepSeek, Moonshot / Kimi, Zhipu GLM, Alibaba Cloud Model Studio / Qwen, SiliconFlow, OpenRouter, Groq, Mistral AI, xAI Grok, Together AI, Google Gemini, Volcengine Ark / Doubao, Baidu Qianfan, MiniMax, Tencent Hunyuan, StepFun, Baichuan, Ollama, LM Studio, Custom.
- Credentials can come from environment variables or `CredentialStore`; a Windows DPAPI implementation (per-provider isolation) is included.
- Image generation/editing requires an injected `imageProvider`; document reading has built-in text and `.docx` parsing, and other formats require a `DocumentAdapter`.

## Tools

File read/write, backup and restore, shell (with policy and kernel state directory protection), image, document (docx/text), task tools, reply tools, tool package lifecycle, MCP client, and monitors.

## Limitations (v1)

- Single agent: no cross-agent delegation, no DAG scheduling, no task packages.
- Single active task plus single active user message; user messages take priority over background tasks.
- No explicit Goal Mode control plane (`explicitGoalMode: false`); goals are provided as task goal fields plus projection/scheduling/review helper modules (`goal-task`, `goal-projection`, `goal-scheduler`, `goal-review`).
- No cross-project agent borrowing.

## Tests and checks

```powershell
npm run typecheck
npm test
npm run build
npm run verify:pack
npm run check          # Runs the four steps above in sequence
```

Tests cover the kernel loop, preemption, recovery, fault injection, permissions, tools, MCP, observability, CLI, GUI contracts, and a 21-scenario matrix. `tests/live/openai-live.test.ts` runs only when a real `ASTRARRAY_LITE_API_KEY` is set and is skipped by default.

## Desktop app and GUI

GUI wiring and desktop packaging live in `lite-wiring/` of the private UI repository: the browser wiring page, Electron shell, packaging, and install scripts all reuse this package's `dist`. The desktop app bundles the server, UI, and kernel together and does not depend on a repository checkout.

## Directory layout

```text
src/
  application/    Application facade
  cli/            CLI entry
  contracts/      Public contracts (ports, events, errors, capabilities)
  context/        Context assembly and budgets
  facade/         Projections (goals, history, GUI, tasks)
  inbox/          User message inbox
  kernel/         Kernel loop, state machine, preemption, arbitration
  mcp/            MCP client
  messages/       Message slots, reply store, user turns
  monitors/       Monitor registration and execution
  observability/  Metrics, event log, redaction, diagnostic bundles
  permissions/    Permission and approval stores
  persistence/    Paths, locks, state, recovery
  product/        Product layer (kernel, config, credentials, GUI adapter, presets, update check)
  runtime/        Provider, retry, usage budgets
  security/       Prompt injection scanning
  tasks/          Task records, sequences, goals, completion verification
  testing/        Fault injection and other test helpers
  tools/          Tool registration/execution, built-in tools, tool packages
tests/            vitest tests
packaging/        Tarball install scripts
scripts/          Build / verification / soak scripts
```
