import { promises as fs } from "node:fs";

import { LiteError } from "../contracts/errors.js";
import { createLiteIdentifier } from "../contracts/identifiers.js";
import {
  USER_ONLY_CAPABILITIES,
  LITE_PROFILE_MATRIX,
  DEFAULT_TOOL_CAPABILITY,
  isLiteCapabilityId,
  type LiteCapabilityId,
  type LitePermissionDecision,
  type LitePermissionProfile,
} from "./capabilities.js";
import {
  argumentsDigest,
  evaluateArgumentRules,
  LITE_ARGUMENT_RULE_TYPES,
  validateArgumentRule,
  type LiteArgumentRule,
  type LiteArgumentRuleInput,
  type LiteArgumentRuleTypeDescriptor,
} from "./argument-rules.js";
import {
  PermissionConfigStore,
  type LitePermissionConfig,
  type LitePermissionConfigStatus,
  type LitePermissionToolConfig,
} from "./permission-config-store.js";
import { createSafePreview } from "./safe-preview.js";
import type { ToolExecutionHooks } from "../tools/tool-executor.js";
import type { ToolRegistry } from "../tools/tool-registry.js";
import type { LiteToolSpec } from "../tools/tool-types.js";

export type LitePermissionApprovalDecision = "allow-once" | "allow-session" | "deny";

export interface PermissionApprovalPrompt {
  readonly toolName: string;
  readonly capability: LiteCapabilityId;
  readonly safePreview: string;
  readonly requestId: string;
}

export type LitePermissionDecisionSource =
  | "tool"
  | "rule"
  | "capability"
  | "profile"
  | "session"
  | "user-only"
  | "unmapped"
  | "unknown-tool";

export interface LitePermissionEvaluation {
  readonly schemaVersion: 1;
  readonly toolName: string;
  readonly capability: LiteCapabilityId | null;
  readonly decision: LitePermissionDecision;
  readonly source: LitePermissionDecisionSource;
  readonly ruleId: string | null;
  readonly policyVersion: string;
  readonly argumentsDigest: string;
}

export interface LitePermissionToolCapability {
  readonly toolName: string;
  readonly summary: string;
  readonly capability: LiteCapabilityId | null;
  readonly registered: true;
  readonly executable: boolean;
  readonly actions: readonly string[];
  readonly toolDecision: LitePermissionDecision | null;
  readonly decision: LitePermissionDecision;
  readonly decisionSource: LitePermissionDecisionSource;
  readonly inputSchema: unknown;
  readonly rules: readonly LiteArgumentRule[];
}

export interface LiteStaleToolSettings {
  readonly toolName: string;
  readonly toolDecision: LitePermissionDecision | null;
  readonly rules: readonly LiteArgumentRule[];
}

export interface LitePermissionCapabilitySnapshot {
  readonly schemaVersion: 1;
  readonly kernel: "lite";
  readonly policyVersion: string;
  readonly revision: number;
  readonly profile: LitePermissionProfile;
  readonly scope: string;
  readonly configStatus: LitePermissionConfigStatus;
  readonly approvalPersistence: "memory";
  readonly availability: {
    readonly toolDecisions: boolean;
    readonly argumentRules: boolean;
    readonly approvalRead: boolean;
    readonly approvalWrite: boolean;
  };
  readonly ruleTypes: readonly LiteArgumentRuleTypeDescriptor[];
  readonly tools: readonly LitePermissionToolCapability[];
  readonly staleToolSettings: readonly LiteStaleToolSettings[];
}

export interface LitePendingApproval {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly status: "pending";
  readonly toolName: string;
  readonly capability: LiteCapabilityId;
  readonly safePreview: string;
  readonly argumentsDigest: string;
  readonly scope: string;
  readonly policyVersion: string;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
}

export type LiteApprovalDecisionStatus =
  | "pending"
  | "approved"
  | "denied"
  | "already-decided"
  | "expired"
  | "stale"
  | "unknown";

export interface LiteApprovalDecisionResult {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly status: LiteApprovalDecisionStatus;
  readonly decision: LitePermissionApprovalDecision | null;
  readonly source: "user" | "external" | "timeout" | "policy" | null;
  readonly decidedAtIso: string | null;
}

interface PendingEntry {
  readonly requestId: string;
  readonly toolName: string;
  readonly capability: LiteCapabilityId;
  readonly safePreview: string;
  readonly argumentsDigest: string;
  readonly scope: string;
  readonly policyVersion: string;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  status: "pending" | "approved" | "denied" | "expired" | "stale";
  decision: LitePermissionApprovalDecision | null;
  decisionSource: "user" | "external" | "timeout" | "policy" | null;
  decidedAtIso: string | null;
  readonly resolve: (allowed: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

export interface PermissionServiceOptions {
  readonly filePath: string;
  readonly backupPath: string;
  readonly auditFilePath?: string;
  readonly registry: ToolRegistry;
  readonly scope: string;
  readonly profile?: LitePermissionProfile;
  readonly now?: () => Date;
  readonly approvalTimeoutMilliseconds?: number;
  readonly approvalHandler?: (
    request: PermissionApprovalPrompt,
  ) => Promise<LitePermissionApprovalDecision>;
  readonly capabilityOverrides?: Partial<Record<LiteCapabilityId, LitePermissionDecision>>;
  readonly sessionTtlMilliseconds?: number;
}

const DEFAULT_APPROVAL_TIMEOUT_MILLISECONDS = 300_000;
const DEFAULT_SESSION_TTL_MILLISECONDS = 10 * 60 * 1_000;

interface SessionGrant {
  readonly expiresAtMilliseconds: number;
}

/**
 * Product-level authorization and approval service.
 *
 * - Persists whole-tool decisions and per-argument rules (schema validated).
 * - Evaluates the strictest matching rule (deny > ask > allow) before falling
 *   back to the tool decision, then capability and profile defaults.
 * - Owns process-scoped pending approvals bound to tool, canonical arguments,
 *   project scope and policy version. Pending approvals never survive restart.
 */
export class PermissionService {
  private readonly store: PermissionConfigStore;
  private readonly auditFilePath: string | undefined;
  private readonly registry: ToolRegistry;
  private readonly scope: string;
  private readonly now: () => Date;
  private readonly approvalTimeoutMilliseconds: number;
  private readonly approvalHandler:
    | ((request: PermissionApprovalPrompt) => Promise<LitePermissionApprovalDecision>)
    | undefined;
  private readonly capabilityOverrides: Partial<Record<LiteCapabilityId, LitePermissionDecision>>;
  private readonly sessionTtlMilliseconds: number;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly decisions = new Map<string, PendingEntry>();
  private readonly sessionGrants = new Map<string, SessionGrant>();
  private config: LitePermissionConfig = { schemaVersion: 1, revision: 0, tools: {} };
  private configStatus: LitePermissionConfigStatus = "missing";
  private profile: LitePermissionProfile;

  constructor(options: PermissionServiceOptions) {
    this.store = new PermissionConfigStore({
      filePath: options.filePath,
      backupPath: options.backupPath,
    });
    this.auditFilePath = options.auditFilePath;
    this.registry = options.registry;
    this.scope = options.scope;
    this.profile = options.profile ?? "balanced";
    this.now = options.now ?? (() => new Date());
    this.approvalTimeoutMilliseconds =
      options.approvalTimeoutMilliseconds ?? DEFAULT_APPROVAL_TIMEOUT_MILLISECONDS;
    this.approvalHandler = options.approvalHandler;
    this.capabilityOverrides = { ...(options.capabilityOverrides ?? {}) };
    this.sessionTtlMilliseconds =
      options.sessionTtlMilliseconds ?? DEFAULT_SESSION_TTL_MILLISECONDS;
    if (
      !Number.isInteger(this.approvalTimeoutMilliseconds) ||
      this.approvalTimeoutMilliseconds < 1
    ) {
      throw new LiteError("LITE_INVALID_ARGUMENT", "approval timeout must be a positive integer");
    }
  }

  async load(): Promise<void> {
    const result = await this.store.load();
    this.config = result.config;
    this.configStatus = result.status;
  }

  getPolicyVersion(): string {
    return `pv-${this.config.revision}`;
  }

  getConfigStatus(): LitePermissionConfigStatus {
    return this.configStatus;
  }

  getProfile(): LitePermissionProfile {
    return this.profile;
  }

  setProfile(profile: LitePermissionProfile): void {
    this.profile = profile;
  }

  describe(): LitePermissionCapabilitySnapshot {
    const registered = new Set<string>();
    const tools: LitePermissionToolCapability[] = this.registry
      .list({ includeDisabled: true })
      .map((spec) => {
        registered.add(spec.name);
        const capability = this.resolveCapability(spec);
        const toolConfig = this.config.tools[spec.name];
        const toolDecision = toolConfig?.decision ?? null;
        const baseline = this.baselineDecision(spec, capability, toolDecision);
        return {
          toolName: spec.name,
          summary: spec.summary,
          capability,
          registered: true as const,
          executable: this.registry.isEnabled(spec.name),
          actions: ["invoke"],
          toolDecision,
          decision: baseline.decision,
          decisionSource: baseline.source,
          inputSchema: spec.inputSchema,
          rules: toolConfig?.rules ?? [],
        };
      });

    const staleToolSettings: LiteStaleToolSettings[] = Object.entries(this.config.tools)
      .filter(([toolName]) => !registered.has(toolName))
      .map(([toolName, toolConfig]) => ({
        toolName,
        toolDecision: toolConfig.decision,
        rules: toolConfig.rules,
      }));

    return {
      schemaVersion: 1,
      kernel: "lite",
      policyVersion: this.getPolicyVersion(),
      revision: this.config.revision,
      profile: this.profile,
      scope: this.scope,
      configStatus: this.configStatus,
      approvalPersistence: "memory",
      availability: {
        toolDecisions: true,
        argumentRules: true,
        approvalRead: true,
        approvalWrite: true,
      },
      ruleTypes: LITE_ARGUMENT_RULE_TYPES,
      tools,
      staleToolSettings,
    };
  }

  evaluate(input: {
    readonly toolName: string;
    readonly argumentsValue: unknown;
    readonly source?: "model" | "user";
  }): LitePermissionEvaluation {
    const source = input.source ?? "model";
    const spec = this.registry.get(input.toolName);
    const digest = argumentsDigest(input.argumentsValue);
    if (spec === undefined) {
      return {
        schemaVersion: 1,
        toolName: input.toolName,
        capability: null,
        decision: "deny",
        source: "unknown-tool",
        ruleId: null,
        policyVersion: this.getPolicyVersion(),
        argumentsDigest: digest,
      };
    }
    const capability = this.resolveCapability(spec);
    if (capability === null) {
      return {
        schemaVersion: 1,
        toolName: input.toolName,
        capability: null,
        decision: "deny",
        source: "unmapped",
        ruleId: null,
        policyVersion: this.getPolicyVersion(),
        argumentsDigest: digest,
      };
    }
    if (source === "model" && USER_ONLY_CAPABILITIES.has(capability)) {
      return {
        schemaVersion: 1,
        toolName: input.toolName,
        capability,
        decision: "deny",
        source: "user-only",
        ruleId: null,
        policyVersion: this.getPolicyVersion(),
        argumentsDigest: digest,
      };
    }

    const toolConfig = this.config.tools[input.toolName];
    if (toolConfig?.decision === "deny") {
      return {
        schemaVersion: 1,
        toolName: input.toolName,
        capability,
        decision: "deny",
        source: "tool",
        ruleId: null,
        policyVersion: this.getPolicyVersion(),
        argumentsDigest: digest,
      };
    }

    const ruleMatch = evaluateArgumentRules(toolConfig?.rules ?? [], input.argumentsValue);
    if (ruleMatch !== null) {
      return {
        schemaVersion: 1,
        toolName: input.toolName,
        capability,
        decision: ruleMatch.decision,
        source: "rule",
        ruleId: ruleMatch.ruleId,
        policyVersion: this.getPolicyVersion(),
        argumentsDigest: digest,
      };
    }

    const baseline = this.baselineDecision(spec, capability, toolConfig?.decision ?? null);
    return {
      schemaVersion: 1,
      toolName: input.toolName,
      capability,
      decision: baseline.decision,
      source: baseline.source,
      ruleId: null,
      policyVersion: this.getPolicyVersion(),
      argumentsDigest: digest,
    };
  }

  async authorize(input: {
    readonly toolName: string;
    readonly argumentsValue: unknown;
  }): Promise<LitePermissionDecision> {
    const evaluation = this.evaluate({
      toolName: input.toolName,
      argumentsValue: input.argumentsValue,
      source: "model",
    });
    if (evaluation.decision !== "ask") return evaluation.decision;
    if (evaluation.capability === null) return "deny";
    if (this.hasSessionGrant(evaluation.capability, evaluation.argumentsDigest)) return "allow";
    return "ask";
  }

  async requestApproval(input: {
    readonly toolName: string;
    readonly argumentsValue: unknown;
  }): Promise<boolean> {
    const evaluation = this.evaluate({
      toolName: input.toolName,
      argumentsValue: input.argumentsValue,
      source: "model",
    });
    if (evaluation.capability === null) return false;
    if (evaluation.decision === "allow") return true;
    if (evaluation.decision === "deny") return false;

    const now = this.now();
    const requestId = createLiteIdentifier("ask", now.getTime());
    const safePreview = createSafePreview(input.toolName, input.argumentsValue);
    const allowed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.finalize(requestId, "expired", null, "timeout");
      }, this.approvalTimeoutMilliseconds);
      timer.unref?.();
      const entry: PendingEntry = {
        requestId,
        toolName: input.toolName,
        capability: evaluation.capability as LiteCapabilityId,
        safePreview,
        argumentsDigest: evaluation.argumentsDigest,
        scope: this.scope,
        policyVersion: this.getPolicyVersion(),
        createdAtIso: now.toISOString(),
        expiresAtIso: new Date(now.getTime() + this.approvalTimeoutMilliseconds).toISOString(),
        status: "pending",
        decision: null,
        decisionSource: null,
        decidedAtIso: null,
        resolve,
        timer,
      };
      this.pending.set(requestId, entry);
    });

    if (this.approvalHandler !== undefined) {
      void this.approvalHandler({
        requestId,
        toolName: input.toolName,
        capability: evaluation.capability,
        safePreview,
      })
        .then((decision) => {
          this.decide(requestId, decision, "external");
        })
        .catch(() => {
          this.decide(requestId, "deny", "policy");
        });
    }
    return allowed;
  }

  listPendingApprovals(): readonly LitePendingApproval[] {
    this.pruneExpired();
    return [...this.pending.values()]
      .filter((entry) => entry.status === "pending")
      .map((entry) => ({
        schemaVersion: 1 as const,
        requestId: entry.requestId,
        status: "pending" as const,
        toolName: entry.toolName,
        capability: entry.capability,
        safePreview: entry.safePreview,
        argumentsDigest: entry.argumentsDigest,
        scope: entry.scope,
        policyVersion: entry.policyVersion,
        createdAtIso: entry.createdAtIso,
        expiresAtIso: entry.expiresAtIso,
      }))
      .sort((left, right) => left.createdAtIso.localeCompare(right.createdAtIso));
  }

  queryApproval(requestId: string): LiteApprovalDecisionResult {
    this.pruneExpired();
    const entry = this.pending.get(requestId) ?? this.decisions.get(requestId);
    if (entry === undefined) {
      return this.result(requestId, "unknown", null, null, null);
    }
    return {
      schemaVersion: 1,
      requestId,
      status: this.statusFor(entry),
      decision: entry.decision,
      source: entry.decisionSource,
      decidedAtIso: entry.decidedAtIso,
    };
  }

  decideApproval(
    requestId: string,
    decision: LitePermissionApprovalDecision,
    source: "user" | "external" = "user",
  ): LiteApprovalDecisionResult {
    this.pruneExpired();
    const entry = this.pending.get(requestId) ?? this.decisions.get(requestId);
    if (entry === undefined) return this.result(requestId, "unknown", null, null, null);
    if (entry.status !== "pending") {
      const status: LiteApprovalDecisionStatus =
        entry.status === "expired"
          ? "expired"
          : entry.status === "stale"
            ? "stale"
            : "already-decided";
      return {
        schemaVersion: 1,
        requestId,
        status,
        decision: entry.decision,
        source: entry.decisionSource,
        decidedAtIso: entry.decidedAtIso,
      };
    }
    if (entry.policyVersion !== this.getPolicyVersion()) {
      this.finalize(requestId, "stale", null, "policy");
      return this.result(requestId, "stale", null, "policy", this.now().toISOString());
    }
    if (this.registry.get(entry.toolName) === undefined) {
      this.finalize(requestId, "stale", null, "policy");
      return this.result(requestId, "stale", null, "policy", this.now().toISOString());
    }
    if (entry.scope !== this.scope) {
      this.finalize(requestId, "stale", null, "policy");
      return this.result(requestId, "stale", null, "policy", this.now().toISOString());
    }

    this.decide(requestId, decision, source);
    const settled = this.decisions.get(requestId);
    return {
      schemaVersion: 1,
      requestId,
      status: settled?.status === "approved" ? "approved" : "denied",
      decision: settled?.decision ?? decision,
      source: settled?.decisionSource ?? source,
      decidedAtIso: settled?.decidedAtIso ?? null,
    };
  }

  async setToolDecision(
    toolName: string,
    decision: LitePermissionDecision | null,
  ): Promise<LitePermissionConfig> {
    this.requireRegistered(toolName);
    if (decision !== null && decision !== "allow" && decision !== "ask" && decision !== "deny") {
      throw new LiteError("LITE_INVALID_ARGUMENT", "tool decision must be allow, ask, deny or null");
    }
    const current = this.config.tools[toolName];
    const next: LitePermissionConfig = {
      schemaVersion: 1,
      revision: this.config.revision + 1,
      tools: {
        ...this.config.tools,
        [toolName]: { decision, rules: current?.rules ?? [] },
      },
    };
    await this.commit(next);
    return next;
  }

  async setToolArgumentRules(
    toolName: string,
    rules: readonly LiteArgumentRuleInput[],
  ): Promise<LitePermissionConfig> {
    const spec = this.requireRegistered(toolName);
    const known = new Set<string>();
    const validated = rules.map((rule) => {
      const parsed = validateArgumentRule(rule, spec, known);
      known.add(parsed.ruleId);
      return parsed;
    });
    const current = this.config.tools[toolName];
    const next: LitePermissionConfig = {
      schemaVersion: 1,
      revision: this.config.revision + 1,
      tools: {
        ...this.config.tools,
        [toolName]: { decision: current?.decision ?? null, rules: validated },
      },
    };
    await this.commit(next);
    return next;
  }

  getToolExecutionHooks(): ToolExecutionHooks {
    return {
      authorize: (spec, argumentsValue) =>
        this.authorize({ toolName: spec.name, argumentsValue }),
      requestApproval: (spec, argumentsValue) =>
        this.requestApproval({ toolName: spec.name, argumentsValue }),
    };
  }

  /** Denies every pending request (kernel stop, config reload, shutdown). */
  cancelPending(): void {
    this.invalidatePending("policy");
  }

  private baselineDecision(
    spec: LiteToolSpec,
    capability: LiteCapabilityId | null,
    toolDecision: LitePermissionDecision | null,
  ): { decision: LitePermissionDecision; source: LitePermissionDecisionSource } {
    if (capability === null) return { decision: "deny", source: "unmapped" };
    if (toolDecision !== null) return { decision: toolDecision, source: "tool" };
    const capabilityOverride = this.capabilityOverrides[capability];
    if (capabilityOverride !== undefined) {
      return { decision: capabilityOverride, source: "capability" };
    }
    return { decision: LITE_PROFILE_MATRIX[this.profile][capability], source: "profile" };
  }

  private resolveCapability(spec: LiteToolSpec): LiteCapabilityId | null {
    if (spec.capability !== undefined) {
      if (!isLiteCapabilityId(spec.capability)) {
        throw new LiteError("LITE_INVALID_ARGUMENT", "tool has an unknown capability", {
          toolName: spec.name,
        });
      }
      return spec.capability;
    }
    return DEFAULT_TOOL_CAPABILITY[spec.name] ?? null;
  }

  private async commit(next: LitePermissionConfig): Promise<void> {
    await this.store.save(next);
    this.config = next;
    this.configStatus = "ok";
    this.invalidatePending("policy");
    this.sessionGrants.clear();
  }

  private invalidatePending(source: "policy" | "timeout"): void {
    for (const requestId of [...this.pending.keys()]) {
      const entry = this.pending.get(requestId);
      if (entry !== undefined && entry.status === "pending") {
        this.finalize(requestId, "stale", null, source);
      }
    }
  }

  private decide(
    requestId: string,
    decision: LitePermissionApprovalDecision,
    source: "user" | "external" | "policy",
  ): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined || entry.status !== "pending") return;
    const status = decision === "deny" ? "denied" : "approved";
    this.finalize(requestId, status, decision, source);
  }

  private finalize(
    requestId: string,
    status: "approved" | "denied" | "expired" | "stale",
    decision: LitePermissionApprovalDecision | null,
    source: "user" | "external" | "timeout" | "policy",
  ): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined || entry.status !== "pending") return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    const settled: PendingEntry = {
      ...entry,
      status,
      decision,
      decisionSource: source,
      decidedAtIso: this.now().toISOString(),
    };
    this.pending.delete(requestId);
    this.decisions.set(requestId, settled);
    if (status === "approved" && decision === "allow-session") {
      this.sessionGrants.set(this.sessionKey(entry.capability, entry.argumentsDigest), {
        expiresAtMilliseconds: this.now().getTime() + this.sessionTtlMilliseconds,
      });
    }
    entry.resolve(status === "approved");
    void this.appendAudit(settled);
  }

  private async appendAudit(entry: PendingEntry): Promise<void> {
    if (this.auditFilePath === undefined) return;
    const record = {
      schemaVersion: 1,
      atIso: entry.decidedAtIso,
      requestId: entry.requestId,
      toolName: entry.toolName,
      capability: entry.capability,
      scope: entry.scope,
      policyVersion: entry.policyVersion,
      argumentsDigest: entry.argumentsDigest,
      status: entry.status,
      decision: entry.decision,
      decisionSource: entry.decisionSource,
    };
    try {
      await fs.mkdir(this.auditFilePath.replace(/[\\/][^\\/]+$/u, ""), { recursive: true });
      await fs.appendFile(this.auditFilePath, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // Audit is best effort; a failed write must not change the decision.
    }
  }

  private pruneExpired(): void {
    const now = this.now().getTime();
    for (const [requestId, entry] of this.pending) {
      if (entry.status !== "pending") continue;
      if (Date.parse(entry.expiresAtIso) <= now) {
        this.finalize(requestId, "expired", null, "timeout");
      }
    }
  }

  private statusFor(entry: PendingEntry): LiteApprovalDecisionStatus {
    if (entry.status === "pending") return "pending";
    if (entry.status === "approved") return "approved";
    if (entry.status === "denied") return "denied";
    if (entry.status === "expired") return "expired";
    return "stale";
  }

  private result(
    requestId: string,
    status: LiteApprovalDecisionStatus,
    decision: LitePermissionApprovalDecision | null,
    source: "user" | "external" | "timeout" | "policy" | null,
    decidedAtIso: string | null,
  ): LiteApprovalDecisionResult {
    return { schemaVersion: 1, requestId, status, decision, source, decidedAtIso };
  }

  private requireRegistered(toolName: string): LiteToolSpec {
    const spec = this.registry.get(toolName);
    if (spec === undefined) {
      throw new LiteError("LITE_TOOL_NOT_FOUND", `tool not found: ${toolName}`, { toolName });
    }
    return spec;
  }

  private sessionKey(capability: LiteCapabilityId, digest: string): string {
    return `${this.getPolicyVersion()}|${capability}|${digest}`;
  }

  private hasSessionGrant(capability: LiteCapabilityId, digest: string): boolean {
    const key = this.sessionKey(capability, digest);
    const grant = this.sessionGrants.get(key);
    if (grant === undefined) return false;
    if (grant.expiresAtMilliseconds <= this.now().getTime()) {
      this.sessionGrants.delete(key);
      return false;
    }
    return true;
  }
}

export type { LitePermissionToolConfig };
