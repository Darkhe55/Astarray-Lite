import { promises as fs } from "node:fs";

import { LiteError } from "../contracts/errors.js";
import { readJsonWithBackup, writeJsonAtomic } from "../persistence/state-store.js";
import {
  parseStoredArgumentRule,
  type LiteArgumentRule,
} from "./argument-rules.js";
import type { LitePermissionDecision } from "./capabilities.js";

export interface LitePermissionToolConfig {
  readonly decision: LitePermissionDecision | null;
  readonly rules: readonly LiteArgumentRule[];
}

export interface LitePermissionConfig {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly tools: Readonly<Record<string, LitePermissionToolConfig>>;
}

export type LitePermissionConfigStatus =
  | "ok"
  | "missing"
  | "corrupt"
  | "recovered-from-backup";

export interface LitePermissionConfigLoadResult {
  readonly config: LitePermissionConfig;
  readonly status: LitePermissionConfigStatus;
}

const EMPTY_CONFIG: LitePermissionConfig = {
  schemaVersion: 1,
  revision: 0,
  tools: {},
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeDecision(value: unknown): LitePermissionDecision | null | undefined {
  if (value === "enable") return "allow";
  if (value === "disable") return "deny";
  if (value === "allow" || value === "ask" || value === "deny") return value;
  if (value === null) return null;
  return undefined;
}

function parseToolConfig(value: unknown): LitePermissionToolConfig {
  if (typeof value === "string") {
    const decision = normalizeDecision(value);
    if (decision === undefined) {
      throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "tool decision is invalid", {
        value,
      });
    }
    return { decision, rules: [] };
  }
  if (!isPlainObject(value)) {
    throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "tool config must be an object");
  }
  const rawDecision = value["decision"];
  const decision = rawDecision === undefined ? null : normalizeDecision(rawDecision);
  if (decision === undefined) {
    throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "tool decision is invalid", {
      value: rawDecision,
    });
  }
  const rawRules = value["rules"];
  const rules: LiteArgumentRule[] = [];
  if (rawRules !== undefined) {
    if (!Array.isArray(rawRules)) {
      throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "tool rules must be an array");
    }
    for (const entry of rawRules) rules.push(parseStoredArgumentRule(entry));
  }
  return { decision, rules };
}

/**
 * Parses a persisted permission config. Legacy shapes are accepted so an
 * existing `enable`/`disable` override file keeps its effective permission:
 * a bare string map, `{ toolOverrides: {...} }`, or `{ tools: {...} }`.
 */
export function parsePermissionConfig(value: unknown): LitePermissionConfig {
  if (value === null || value === undefined) return EMPTY_CONFIG;
  if (!isPlainObject(value)) {
    throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "permission config must be an object");
  }
  const schemaVersion = value["schemaVersion"];
  if (schemaVersion !== undefined && schemaVersion !== 1) {
    throw new LiteError("LITE_SCHEMA_UNSUPPORTED", "unsupported permission config schema", {
      schemaVersion,
    });
  }

  const revisionRaw = value["revision"];
  const revision =
    revisionRaw === undefined
      ? 0
      : typeof revisionRaw === "number" && Number.isInteger(revisionRaw) && revisionRaw >= 0
        ? revisionRaw
        : (() => {
            throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "revision must be a non-negative integer");
          })();

  const legacyOverrides = value["toolOverrides"];
  const modernTools = value["tools"];
  let source = modernTools ?? legacyOverrides;
  if (source === undefined) {
    // Bare legacy map: `{ "write_file": "enable", "shell": "disable" }`.
    const bare: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "schemaVersion" || key === "revision") continue;
      if (typeof entry === "string" || isPlainObject(entry)) bare[key] = entry;
    }
    if (Object.keys(bare).length > 0) source = bare;
  }
  if (source === undefined) return { schemaVersion: 1, revision, tools: {} };
  if (!isPlainObject(source)) {
    throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "tools must be an object");
  }

  const tools: Record<string, LitePermissionToolConfig> = {};
  for (const [toolName, toolValue] of Object.entries(source)) {
    if (toolName.trim() === "") {
      throw new LiteError("LITE_PERMISSION_CONFIG_INVALID", "tool name must be non-empty");
    }
    tools[toolName] = parseToolConfig(toolValue);
  }
  return { schemaVersion: 1, revision, tools };
}

export function serializePermissionConfig(config: LitePermissionConfig): unknown {
  const tools: Record<string, unknown> = {};
  for (const [toolName, toolConfig] of Object.entries(config.tools)) {
    tools[toolName] = {
      decision: toolConfig.decision,
      rules: toolConfig.rules,
    };
  }
  return { schemaVersion: 1, revision: config.revision, tools };
}

export class PermissionConfigStore {
  private readonly filePath: string;
  private readonly backupPath: string;

  constructor(options: { readonly filePath: string; readonly backupPath: string }) {
    this.filePath = options.filePath;
    this.backupPath = options.backupPath;
  }

  /**
   * Loads the config file. A corrupt file never aborts kernel startup: the
   * store returns an empty config plus a distinct status so the public query
   * can report the degradation instead of silently granting defaults.
   */
  async load(): Promise<LitePermissionConfigLoadResult> {
    try {
      const result = await readJsonWithBackup<unknown>(this.filePath, this.backupPath);
      if (result === null) return { config: EMPTY_CONFIG, status: "missing" };
      return {
        config: parsePermissionConfig(result.value),
        status: result.source === "backup" ? "recovered-from-backup" : "ok",
      };
    } catch (error) {
      if (!(error instanceof LiteError)) throw error;
      return { config: EMPTY_CONFIG, status: "corrupt" };
    }
  }

  async save(config: LitePermissionConfig): Promise<void> {
    await writeJsonAtomic(this.filePath, this.backupPath, serializePermissionConfig(config));
  }

  async exists(): Promise<boolean> {
    try {
      await fs.access(this.filePath);
      return true;
    } catch {
      return false;
    }
  }
}
