import { describe, expect, it } from "vitest";

import {
  argumentsDigest,
  evaluateArgumentRules,
  matchArgumentRule,
  normalizeWorkspaceRelativePath,
  validateArgumentRule,
  type LiteArgumentRule,
} from "../../src/permissions/argument-rules.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";

function registerEchoTools(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "write_note",
    summary: "write a note",
    category: "basic",
    toolClass: "restricted",
    isIdempotent: false,
    requiresBackup: false,
    capability: "fs.write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        mode: { type: "string", enum: ["fast", "slow"] },
        retries: { type: "integer", minimum: 0, maximum: 5 },
        force: { type: "boolean" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async () => ({ outputText: "ok" }),
  });
  registry.register({
    name: "read_note",
    summary: "read a note",
    category: "basic",
    toolClass: "readonly",
    isIdempotent: true,
    requiresBackup: false,
    capability: "fs.read",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        mode: { type: "string", enum: ["fast", "slow"] },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async () => ({ outputText: "ok" }),
  });
  return registry;
}

function rule(input: Partial<LiteArgumentRule> & { argument: string; operator: LiteArgumentRule["operator"]; value: LiteArgumentRule["value"] }): LiteArgumentRule {
  return {
    ruleId: input.ruleId ?? "rule-1",
    argument: input.argument,
    operator: input.operator,
    value: input.value,
    decision: input.decision ?? "deny",
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("argument rules", () => {
  it("validates scalar, enum, pattern and path rules against the real schema", () => {
    const registry = registerEchoTools();
    const spec = registry.require("write_note");
    const equals = validateArgumentRule(
      { ruleId: "r1", argument: "mode", operator: "equals", value: "fast", decision: "allow" },
      spec,
    );
    expect(equals).toMatchObject({ argument: "mode", operator: "equals", value: "fast" });

    const oneOf = validateArgumentRule(
      { ruleId: "r2", argument: "retries", operator: "one-of", value: [0, 1], decision: "ask" },
      spec,
    );
    expect(oneOf.value).toEqual([0, 1]);

    const pattern = validateArgumentRule(
      { ruleId: "r3", argument: "path", operator: "pattern", value: "^notes/", decision: "allow" },
      spec,
    );
    expect(pattern.value).toBe("^notes/");

    const pathUnder = validateArgumentRule(
      {
        ruleId: "r4",
        argument: "path",
        operator: "path-under",
        value: "notes\\daily",
        decision: "allow",
      },
      spec,
    );
    expect(pathUnder.value).toBe(normalizeWorkspaceRelativePath("notes\\daily"));
  });

  it("reports unsupported rule shapes instead of silently ignoring them", () => {
    const registry = registerEchoTools();
    const spec = registry.require("write_note");
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "bad1", argument: "path.deep", operator: "equals", value: "x", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_UNSUPPORTED",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "bad2", argument: "force", operator: "pattern", value: "^x", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_UNSUPPORTED",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "bad3", argument: "mode", operator: "path-under", value: "a", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_UNSUPPORTED",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "bad4", argument: "unknown", operator: "equals", value: "x", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_UNSUPPORTED",
    );
  });

  it("rejects invalid values and duplicate rule ids", () => {
    const registry = registerEchoTools();
    const spec = registry.require("write_note");
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "i1", argument: "mode", operator: "equals", value: "medium", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_INVALID",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "i2", argument: "retries", operator: "equals", value: "3", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_INVALID",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "i3", argument: "path", operator: "pattern", value: "(", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_INVALID",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "i4", argument: "path", operator: "path-under", value: "../outside", decision: "deny" },
          spec,
        ),
      "LITE_PERMISSION_RULE_INVALID",
    );
    expectCode(
      () =>
        validateArgumentRule(
          { ruleId: "dup", argument: "mode", operator: "equals", value: "fast", decision: "deny" },
          spec,
          new Set(["dup"]),
        ),
      "LITE_PERMISSION_RULE_INVALID",
    );
  });

  it("isolates same-named arguments by tool", () => {
    const registry = registerEchoTools();
    const writeRule = validateArgumentRule(
      { ruleId: "w", argument: "mode", operator: "equals", value: "fast", decision: "deny" },
      registry.require("write_note"),
    );
    expect(matchArgumentRule(writeRule, { path: "a.txt", mode: "fast" })).toBe(true);
    expect(
      matchArgumentRule(writeRule, { path: "a.txt", mode: "fast", tool: "read_note" }),
    ).toBe(true);
    const readRule = validateArgumentRule(
      { ruleId: "r", argument: "path", operator: "equals", value: "a.txt", decision: "deny" },
      registry.require("read_note"),
    );
    const writeMatch = evaluateArgumentRules([writeRule], { path: "a.txt", mode: "fast" });
    const readMatch = evaluateArgumentRules([readRule], { path: "a.txt", mode: "fast" });
    expect(writeMatch).toEqual({ decision: "deny", ruleId: "w" });
    expect(readMatch).toEqual({ decision: "deny", ruleId: "r" });
    expect(evaluateArgumentRules([writeRule], { path: "a.txt", mode: "slow" })).toBeNull();
  });

  it("takes the strictest decision when several rules match", () => {
    const rules = [
      rule({ ruleId: "allow-1", argument: "mode", operator: "equals", value: "fast", decision: "allow" }),
      rule({ ruleId: "ask-1", argument: "path", operator: "pattern", value: "^notes/", decision: "ask" }),
      rule({ ruleId: "deny-1", argument: "path", operator: "path-under", value: "notes", decision: "deny" }),
    ];
    expect(evaluateArgumentRules(rules, { path: "notes/a.txt", mode: "fast" })).toEqual({
      decision: "deny",
      ruleId: "deny-1",
    });
    expect(evaluateArgumentRules(rules, { path: "other/a.txt", mode: "fast" })).toEqual({
      decision: "allow",
      ruleId: "allow-1",
    });
    expect(evaluateArgumentRules(rules, { path: "other/a.txt", mode: "slow" })).toBeNull();
  });

  it("matches one-of, numeric and boolean rules in both directions", () => {
    const rules = [
      rule({ ruleId: "mode", argument: "mode", operator: "one-of", value: ["fast", "slow"], decision: "allow" }),
      rule({ ruleId: "retries", argument: "retries", operator: "one-of", value: [0, 1], decision: "deny" }),
      rule({ ruleId: "force", argument: "force", operator: "equals", value: true, decision: "ask" }),
    ];
    expect(evaluateArgumentRules(rules, { mode: "fast" })).toEqual({ decision: "allow", ruleId: "mode" });
    expect(evaluateArgumentRules(rules, { mode: "medium" })).toBeNull();
    expect(evaluateArgumentRules(rules, { retries: 1 })).toEqual({ decision: "deny", ruleId: "retries" });
    expect(evaluateArgumentRules(rules, { retries: 2 })).toBeNull();
    expect(evaluateArgumentRules(rules, { force: true })).toEqual({ decision: "ask", ruleId: "force" });
    expect(evaluateArgumentRules(rules, { force: false })).toBeNull();
  });

  it("normalizes workspace-relative paths and refuses escapes", () => {
    expect(normalizeWorkspaceRelativePath("notes\\daily\\a.txt")).toBe(
      process.platform === "win32" ? "notes/daily/a.txt" : "notes/daily/a.txt",
    );
    expect(normalizeWorkspaceRelativePath("./notes//a.txt")).toBe("notes/a.txt");
    expect(normalizeWorkspaceRelativePath("../outside")).toBeNull();
    expect(normalizeWorkspaceRelativePath("C:\\tmp\\a.txt")).toBeNull();
    expect(normalizeWorkspaceRelativePath("/etc/passwd")).toBeNull();
    const pathRule = rule({
      argument: "path",
      operator: "path-under",
      value: "notes",
      decision: "deny",
    });
    expect(matchArgumentRule(pathRule, { path: "notes\\a.txt" })).toBe(true);
    expect(matchArgumentRule(pathRule, { path: "notes/a.txt" })).toBe(true);
    expect(matchArgumentRule(pathRule, { path: "notes2/a.txt" })).toBe(false);
    expect(matchArgumentRule(pathRule, { path: "../notes/a.txt" })).toBe(false);
  });

  it("binds approvals to normalized arguments", () => {
    const left = argumentsDigest({ path: "notes\\a.txt", content: "x" });
    const right = argumentsDigest({ path: "notes/a.txt", content: "x" });
    const other = argumentsDigest({ path: "notes/b.txt", content: "x" });
    expect(left).toBe(right);
    expect(left).not.toBe(other);
  });
});
