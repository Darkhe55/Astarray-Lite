import { LiteError } from "../contracts/errors.js";
import { canonicalJsonString } from "../context/canonical-json.js";
import { sha256Digest } from "../context/hash.js";
import type { LitePermissionDecision } from "./capabilities.js";
import {
  PATH_ARGUMENT_KEYS,
  validateToolArguments,
} from "../tools/tool-schema.js";
import type { LiteToolSpec } from "../tools/tool-types.js";

export const LITE_ARGUMENT_RULE_OPERATORS = [
  "equals",
  "one-of",
  "pattern",
  "path-under",
] as const;

export type LiteArgumentRuleOperator = (typeof LITE_ARGUMENT_RULE_OPERATORS)[number];

export type LiteArgumentRuleScalar = string | number | boolean;

export interface LiteArgumentRule {
  readonly ruleId: string;
  readonly argument: string;
  readonly operator: LiteArgumentRuleOperator;
  readonly value: LiteArgumentRuleScalar | readonly LiteArgumentRuleScalar[];
  readonly decision: LitePermissionDecision;
}

export interface LiteArgumentRuleInput {
  readonly ruleId?: string;
  readonly argument: string;
  readonly operator: LiteArgumentRuleOperator;
  readonly value: unknown;
  readonly decision: LitePermissionDecision;
}

export interface LiteArgumentRuleTypeDescriptor {
  readonly operator: LiteArgumentRuleOperator;
  readonly argumentTypes: readonly ("string" | "number" | "integer" | "boolean")[];
  readonly valueShape: "scalar" | "scalar-array" | "regex" | "workspace-relative-path";
}

export const LITE_ARGUMENT_RULE_TYPES: readonly LiteArgumentRuleTypeDescriptor[] = [
  {
    operator: "equals",
    argumentTypes: ["string", "number", "integer", "boolean"],
    valueShape: "scalar",
  },
  {
    operator: "one-of",
    argumentTypes: ["string", "number", "integer", "boolean"],
    valueShape: "scalar-array",
  },
  {
    operator: "pattern",
    argumentTypes: ["string"],
    valueShape: "regex",
  },
  {
    operator: "path-under",
    argumentTypes: ["string"],
    valueShape: "workspace-relative-path",
  },
];

const RULE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/u;
const MAX_PATTERN_LENGTH = 500;
const MAX_ONE_OF_ENTRIES = 50;
const SUPPORTED_SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unsupported(message: string, details: Record<string, unknown> = {}): never {
  throw new LiteError("LITE_PERMISSION_RULE_UNSUPPORTED", message, details);
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new LiteError("LITE_PERMISSION_RULE_INVALID", message, details);
}

function toolSchemaProperties(spec: LiteToolSpec): Record<string, unknown> {
  const schema = spec.inputSchema;
  if (!isPlainObject(schema)) unsupported("tool schema is not an object", { toolName: spec.name });
  const properties = schema["properties"];
  if (!isPlainObject(properties)) {
    unsupported("tool schema has no top-level properties", { toolName: spec.name });
  }
  return properties;
}

function propertyTypes(propertySchema: unknown): readonly string[] {
  if (!isPlainObject(propertySchema)) {
    unsupported("argument schema is not an object");
  }
  const type = propertySchema["type"];
  const types = Array.isArray(type) ? type : [type];
  return types.filter((entry): entry is string => typeof entry === "string");
}

function assertScalarMatchesType(
  argument: string,
  value: unknown,
  types: readonly string[],
): asserts value is LiteArgumentRuleScalar {
  const supported = types.filter((type) => SUPPORTED_SCALAR_TYPES.has(type));
  if (supported.length === 0) {
    unsupported(`argument ${argument} has no supported scalar type`, { argument, types });
  }
  const matches = supported.some((type) => {
    if (type === "string") return typeof value === "string";
    if (type === "boolean") return typeof value === "boolean";
    if (type === "integer") return typeof value === "number" && Number.isInteger(value);
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    return false;
  });
  if (!matches) {
    invalid(`rule value does not match argument type`, { argument, value, types: supported });
  }
}

function assertRuleValueSchema(
  spec: LiteToolSpec,
  argument: string,
  value: LiteArgumentRuleScalar | LiteArgumentRuleScalar[],
): void {
  const properties = toolSchemaProperties(spec);
  const validation = validateToolArguments(
    {
      type: "object",
      properties: { [argument]: properties[argument] },
      required: [argument],
      additionalProperties: false,
    },
    { [argument]: value },
  );
  if (!validation.valid) {
    const first = validation.issues[0];
    invalid(`rule value violates the argument schema`, {
      argument,
      message: first?.message ?? "schema mismatch",
    });
  }
}

/**
 * Normalizes a workspace-relative path for rule matching and approval binding:
 * separators become `/`, `.` segments collapse, empty segments drop.
 * Absolute paths and `..` traversal are rejected (returns null) so the caller
 * can treat them as "no match" instead of accidentally widening access.
 */
export function normalizeWorkspaceRelativePath(value: string): string | null {
  if (value.includes("\u0000")) return null;
  const separators = value.replace(/\\/gu, "/");
  if (separators.startsWith("/") || /^[A-Za-z]:\//u.test(separators)) return null;
  const segments: string[] = [];
  for (const segment of separators.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    segments.push(segment);
  }
  if (segments.length === 0) return segments.join("/");
  const normalized = segments.join("/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function validateRuleId(ruleId: string | undefined, input: LiteArgumentRuleInput): string {
  if (ruleId !== undefined) {
    if (!RULE_ID_PATTERN.test(ruleId)) invalid("ruleId is invalid", { ruleId });
    return ruleId;
  }
  const digest = sha256Digest(
    canonicalJsonString({
      argument: input.argument,
      operator: input.operator,
      value: input.value,
      decision: input.decision,
    }),
  ).replace(/^sha256:/u, "");
  return `rule_${digest.slice(0, 16)}`;
}

/**
 * Validates a rule against the *actual* registered tool schema. Unsupported
 * combinations fail with LITE_PERMISSION_RULE_UNSUPPORTED so callers can report
 * the precise limitation instead of silently ignoring the rule.
 */
export function validateArgumentRule(
  input: LiteArgumentRuleInput,
  spec: LiteToolSpec,
  knownRuleIds: ReadonlySet<string> = new Set<string>(),
): LiteArgumentRule {
  const properties = toolSchemaProperties(spec);
  if (!(input.argument in properties)) {
    if (input.argument.includes(".") || input.argument.includes("/")) {
      unsupported("nested argument paths are not supported", { argument: input.argument });
    }
    unsupported(`argument is not declared by the tool schema`, { argument: input.argument });
  }
  if (!(LITE_ARGUMENT_RULE_OPERATORS as readonly string[]).includes(input.operator)) {
    unsupported("rule operator is not supported", { operator: input.operator });
  }
  const types = propertyTypes(properties[input.argument]);
  const ruleId = validateRuleId(input.ruleId, input);
  if (knownRuleIds.has(ruleId)) invalid("duplicate ruleId", { ruleId });

  if (input.decision !== "allow" && input.decision !== "ask" && input.decision !== "deny") {
    invalid("rule decision must be allow, ask or deny", { decision: input.decision });
  }

  if (input.operator === "equals") {
    assertScalarMatchesType(input.argument, input.value, types);
    assertRuleValueSchema(spec, input.argument, input.value);
    return {
      ruleId,
      argument: input.argument,
      operator: input.operator,
      value: input.value,
      decision: input.decision,
    };
  }

  if (input.operator === "one-of") {
    if (!Array.isArray(input.value) || input.value.length === 0) {
      invalid("one-of rule value must be a non-empty array", { argument: input.argument });
    }
    if (input.value.length > MAX_ONE_OF_ENTRIES) {
      invalid("one-of rule value has too many entries", { limit: MAX_ONE_OF_ENTRIES });
    }
    const values: LiteArgumentRuleScalar[] = [];
    for (const entry of input.value) {
      assertScalarMatchesType(input.argument, entry, types);
      assertRuleValueSchema(spec, input.argument, entry);
      values.push(entry);
    }
    return {
      ruleId,
      argument: input.argument,
      operator: input.operator,
      value: values,
      decision: input.decision,
    };
  }

  if (input.operator === "pattern") {
    if (!types.includes("string")) {
      unsupported("pattern rules require a string argument", { argument: input.argument });
    }
    if (typeof input.value !== "string" || input.value.length === 0) {
      invalid("pattern rule value must be a non-empty string");
    }
    if (input.value.length > MAX_PATTERN_LENGTH) {
      invalid("pattern is too long", { limit: MAX_PATTERN_LENGTH });
    }
    try {
      new RegExp(input.value, "u");
    } catch (error) {
      invalid("pattern is not a valid regular expression", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      ruleId,
      argument: input.argument,
      operator: input.operator,
      value: input.value,
      decision: input.decision,
    };
  }

  // input.operator === "path-under"
  if (!types.includes("string")) {
    unsupported("path-under rules require a string argument", { argument: input.argument });
  }
  if (!PATH_ARGUMENT_KEYS.has(input.argument)) {
    unsupported("argument is not a declared path argument", { argument: input.argument });
  }
  if (typeof input.value !== "string" || input.value.trim() === "") {
    invalid("path-under rule value must be a non-empty relative path");
  }
  const normalized = normalizeWorkspaceRelativePath(input.value);
  if (normalized === null) {
    invalid("path-under rule value must stay inside the workspace", { value: input.value });
  }
  return {
    ruleId,
    argument: input.argument,
    operator: input.operator,
    value: normalized,
    decision: input.decision,
  };
}

function scalarEquals(actual: unknown, expected: unknown): boolean {
  try {
    return canonicalJsonString(actual) === canonicalJsonString(expected);
  } catch {
    return false;
  }
}

export function matchArgumentRule(rule: LiteArgumentRule, argumentsValue: unknown): boolean {
  if (!isPlainObject(argumentsValue)) return false;
  if (!(rule.argument in argumentsValue)) return false;
  const actual = argumentsValue[rule.argument];
  switch (rule.operator) {
    case "equals":
      return scalarEquals(actual, rule.value);
    case "one-of":
      return Array.isArray(rule.value) && rule.value.some((entry) => scalarEquals(actual, entry));
    case "pattern":
      if (typeof actual !== "string" || typeof rule.value !== "string") return false;
      try {
        return new RegExp(rule.value, "u").test(actual);
      } catch {
        return false;
      }
    case "path-under": {
      if (typeof actual !== "string" || typeof rule.value !== "string") return false;
      const normalizedActual = normalizeWorkspaceRelativePath(actual);
      if (normalizedActual === null) return false;
      const base = rule.value;
      return normalizedActual === base || normalizedActual.startsWith(`${base}/`);
    }
    default:
      return false;
  }
}

const DECISION_RANK: Readonly<Record<LitePermissionDecision, number>> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

export interface LiteArgumentRuleMatch {
  readonly decision: LitePermissionDecision;
  readonly ruleId: string;
}

/**
 * Returns the strictest decision among matching rules (deny > ask > allow), or
 * null when no rule matches. Ties keep the earliest rule so results are stable.
 */
export function evaluateArgumentRules(
  rules: readonly LiteArgumentRule[],
  argumentsValue: unknown,
): LiteArgumentRuleMatch | null {
  let match: LiteArgumentRuleMatch | null = null;
  for (const rule of rules) {
    if (!matchArgumentRule(rule, argumentsValue)) continue;
    if (match === null || DECISION_RANK[rule.decision] > DECISION_RANK[match.decision]) {
      match = { decision: rule.decision, ruleId: rule.ruleId };
    }
  }
  return match;
}

/**
 * Canonical form used for approval binding: path arguments are normalized so
 * two spellings of the same target bind to the same approval.
 */
export function canonicalizeArguments(argumentsValue: unknown): unknown {
  if (!isPlainObject(argumentsValue)) return argumentsValue;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(argumentsValue)) {
    if (PATH_ARGUMENT_KEYS.has(key) && typeof value === "string") {
      const normalized = normalizeWorkspaceRelativePath(value);
      output[key] = normalized ?? value;
    } else {
      output[key] = value;
    }
  }
  return output;
}

export function argumentsDigest(argumentsValue: unknown): string {
  return sha256Digest(canonicalJsonString(canonicalizeArguments(argumentsValue)));
}

export function isLiteArgumentRuleOperator(value: string): value is LiteArgumentRuleOperator {
  return (LITE_ARGUMENT_RULE_OPERATORS as readonly string[]).includes(value);
}

/**
 * Converts persisted JSON back into a rule without re-validating the tool
 * schema. Schema validation happens when a rule is written; stale rules for
 * removed tools must still be readable and reportable.
 */
export function parseStoredArgumentRule(value: unknown): LiteArgumentRule {
  if (!isPlainObject(value)) invalid("stored rule is not an object");
  const ruleId = value["ruleId"];
  const argument = value["argument"];
  const operator = value["operator"];
  const decision = value["decision"];
  const ruleValue = value["value"];
  if (typeof ruleId !== "string" || !RULE_ID_PATTERN.test(ruleId)) {
    invalid("stored rule has an invalid ruleId");
  }
  if (typeof argument !== "string" || argument === "") {
    invalid("stored rule has an invalid argument");
  }
  if (typeof operator !== "string" || !isLiteArgumentRuleOperator(operator)) {
    unsupported("stored rule operator is not supported", { operator });
  }
  if (decision !== "allow" && decision !== "ask" && decision !== "deny") {
    invalid("stored rule has an invalid decision");
  }
  if (operator === "one-of") {
    if (!Array.isArray(ruleValue) || ruleValue.length === 0) {
      invalid("stored one-of rule has an invalid value");
    }
    for (const entry of ruleValue) {
      if (typeof entry !== "string" && typeof entry !== "number" && typeof entry !== "boolean") {
        invalid("stored one-of rule has an invalid value");
      }
    }
    return {
      ruleId,
      argument,
      operator,
      value: ruleValue as readonly LiteArgumentRuleScalar[],
      decision,
    };
  }
  if (typeof ruleValue !== "string" && typeof ruleValue !== "number" && typeof ruleValue !== "boolean") {
    invalid("stored rule has an invalid value");
  }
  if (operator === "pattern") {
    try {
      new RegExp(ruleValue as string, "u");
    } catch {
      invalid("stored pattern rule is not a valid regular expression");
    }
  }
  return { ruleId, argument, operator, value: ruleValue as LiteArgumentRuleScalar, decision };
}
