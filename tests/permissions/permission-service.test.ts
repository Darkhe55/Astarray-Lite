import { promises as fs } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PermissionService } from "../../src/permissions/permission-service.js";
import { resolveLitePaths, type LitePaths } from "../../src/persistence/lite-paths.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { createTestDirectory, removeTestDirectory } from "../persistence/test-paths.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(removeTestDirectory));
});

function makeRegistry(): ToolRegistry {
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
        content: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async () => ({ outputText: "ok" }),
  });
  registry.register({
    name: "install_pkg",
    summary: "install a tool package",
    category: "installed",
    toolClass: "restricted",
    isIdempotent: false,
    requiresBackup: false,
    capability: "tool.install",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
    },
    handler: async () => ({ outputText: "ok" }),
  });
  registry.register({
    name: "temp_tool",
    summary: "temporary tool",
    category: "basic",
    toolClass: "readonly",
    isIdempotent: true,
    requiresBackup: false,
    capability: "fs.read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ outputText: "ok" }),
  });
  return registry;
}

async function setupService(options: {
  readonly profile?: "safe" | "balanced" | "trusted";
  readonly approvalTimeoutMilliseconds?: number;
  readonly approvalHandler?: ConstructorParameters<typeof PermissionService>[0]["approvalHandler"];
  readonly registry?: ToolRegistry;
  readonly workspace?: string;
} = {}) {
  const workspace =
    options.workspace ?? (await createTestDirectory("permission-service"));
  if (options.workspace === undefined) directories.push(workspace);
  const paths: LitePaths = resolveLitePaths({
    stateDirectory: ".astarray-lite",
    workspaceRootPath: workspace,
  });
  const registry = options.registry ?? makeRegistry();
  const service = new PermissionService({
    filePath: paths.permissionsFile,
    backupPath: paths.permissionsBackupFile,
    auditFilePath: paths.auditFile,
    registry,
    scope: "project-1",
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    ...(options.approvalTimeoutMilliseconds === undefined
      ? {}
      : { approvalTimeoutMilliseconds: options.approvalTimeoutMilliseconds }),
    ...(options.approvalHandler === undefined
      ? {}
      : { approvalHandler: options.approvalHandler }),
  });
  await service.load();
  return { workspace, paths, registry, service };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe("PermissionService", () => {
  it("describes the real tool catalogue with versioned capability flags", async () => {
    const { service } = await setupService();
    const snapshot = service.describe();
    expect(snapshot).toMatchObject({
      schemaVersion: 1,
      kernel: "lite",
      policyVersion: "pv-0",
      revision: 0,
      profile: "balanced",
      scope: "project-1",
      configStatus: "missing",
      approvalPersistence: "memory",
      availability: {
        toolDecisions: true,
        argumentRules: true,
        approvalRead: true,
        approvalWrite: true,
      },
    });
    expect(snapshot.ruleTypes.map((entry) => entry.operator)).toEqual([
      "equals",
      "one-of",
      "pattern",
      "path-under",
    ]);
    const write = snapshot.tools.find((tool) => tool.toolName === "write_note");
    expect(write).toMatchObject({
      capability: "fs.write",
      executable: true,
      decision: "ask",
      decisionSource: "profile",
      toolDecision: null,
      actions: ["invoke"],
    });
    expect(write?.inputSchema).toBeTypeOf("object");
    expect(snapshot.staleToolSettings).toEqual([]);
  });

  it("persists whole-tool tri-state and reloads it", async () => {
    const { paths, registry, service } = await setupService();
    await service.setToolDecision("write_note", "deny");
    expect(service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt" } })).toMatchObject({
      decision: "deny",
      source: "tool",
      policyVersion: "pv-1",
    });
    expect(JSON.parse(await fs.readFile(paths.permissionsFile, "utf8"))).toMatchObject({
      schemaVersion: 1,
      revision: 1,
      tools: { write_note: { decision: "deny" } },
    });

    const reloaded = new PermissionService({
      filePath: paths.permissionsFile,
      backupPath: paths.permissionsBackupFile,
      registry,
      scope: "project-1",
    });
    await reloaded.load();
    expect(reloaded.describe().configStatus).toBe("ok");
    expect(reloaded.describe().policyVersion).toBe("pv-1");
    expect(
      reloaded.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt" } }).decision,
    ).toBe("deny");
  });

  it("applies rule precedence and falls back to the tool decision", async () => {
    const { service } = await setupService();
    await service.setToolArgumentRules("write_note", [
      { argument: "mode", operator: "equals", value: "fast", decision: "allow" },
      { argument: "path", operator: "pattern", value: "^notes/", decision: "ask" },
      { argument: "path", operator: "path-under", value: "notes/secret", decision: "deny" },
    ]);

    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "notes/secret/a.txt", mode: "fast" } }),
    ).toMatchObject({ decision: "deny", source: "rule" });
    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "notes/a.txt", mode: "fast" } }),
    ).toMatchObject({ decision: "ask", source: "rule" });
    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "other/a.txt", mode: "fast" } }),
    ).toMatchObject({ decision: "allow", source: "rule" });
    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "other/a.txt", mode: "slow" } }),
    ).toMatchObject({ decision: "ask", source: "profile" });
    expect(service.describe().tools.find((tool) => tool.toolName === "write_note")?.rules).toHaveLength(3);
  });

  it("lets a whole-tool deny win over an allow rule", async () => {
    const { service } = await setupService();
    await service.setToolDecision("write_note", "deny");
    await service.setToolArgumentRules("write_note", [
      { argument: "mode", operator: "equals", value: "fast", decision: "allow" },
    ]);
    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt", mode: "fast" } }),
    ).toMatchObject({ decision: "deny", source: "tool" });
  });

  it("can widen a strict profile only through an explicit rule or tool decision", async () => {
    const { service } = await setupService({ profile: "safe" });
    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt", mode: "fast" } }).decision,
    ).toBe("deny");
    await service.setToolArgumentRules("write_note", [
      { argument: "mode", operator: "equals", value: "fast", decision: "allow" },
    ]);
    expect(
      service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt", mode: "fast" } }),
    ).toMatchObject({ decision: "allow", source: "rule" });
  });

  it("keeps user-only capabilities closed to the model", async () => {
    const { service } = await setupService();
    expect(service.evaluate({ toolName: "install_pkg", argumentsValue: { name: "x" } })).toMatchObject({
      decision: "deny",
      source: "user-only",
    });
    await service.setToolDecision("install_pkg", "allow");
    expect(service.evaluate({ toolName: "install_pkg", argumentsValue: { name: "x" } }).decision).toBe("deny");
    expect(
      service.evaluate({ toolName: "install_pkg", argumentsValue: { name: "x" }, source: "user" }),
    ).toMatchObject({ decision: "allow", source: "tool" });
  });

  it("rejects unsupported or invalid rules without changing the config", async () => {
    const { service } = await setupService();
    await expect(
      service.setToolArgumentRules("write_note", [
        { argument: "path.deep", operator: "equals", value: "x", decision: "deny" },
      ]),
    ).rejects.toMatchObject({ code: "LITE_PERMISSION_RULE_UNSUPPORTED" });
    await expect(
      service.setToolArgumentRules("write_note", [
        { argument: "mode", operator: "equals", value: "medium", decision: "deny" },
      ]),
    ).rejects.toMatchObject({ code: "LITE_PERMISSION_RULE_INVALID" });
    expect(service.describe().revision).toBe(0);
    expect(service.describe().tools.find((tool) => tool.toolName === "write_note")?.rules).toEqual([]);
  });

  it("reports stale settings after a tool is removed", async () => {
    const { registry, service } = await setupService();
    await service.setToolDecision("temp_tool", "allow");
    registry.unregister("temp_tool");
    const snapshot = service.describe();
    expect(snapshot.staleToolSettings).toEqual([
      { toolName: "temp_tool", toolDecision: "allow", rules: [] },
    ]);
    expect(service.evaluate({ toolName: "temp_tool", argumentsValue: {} })).toMatchObject({
      decision: "deny",
      source: "unknown-tool",
    });
  });

  it("lists, approves and records a pending request exactly once", async () => {
    const { paths, service } = await setupService();
    const pending = service.requestApproval({
      toolName: "write_note",
      argumentsValue: { path: "notes/a.txt", content: "secret sk-abcdefghijklmnopqrstuvwxyz" },
    });
    const requests = service.listPendingApprovals();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request).toMatchObject({
      schemaVersion: 1,
      status: "pending",
      toolName: "write_note",
      capability: "fs.write",
      scope: "project-1",
      policyVersion: "pv-0",
    });
    expect(request?.safePreview).toContain("[REDACTED]");
    expect(request?.safePreview).not.toContain("sk-abc");

    const decided = service.decideApproval(request?.requestId ?? "", "allow-once");
    expect(decided).toMatchObject({ status: "approved", decision: "allow-once", source: "user" });
    await expect(pending).resolves.toBe(true);
    expect(service.listPendingApprovals()).toEqual([]);

    const again = service.decideApproval(request?.requestId ?? "", "deny");
    expect(again.status).toBe("already-decided");
    expect(again.decision).toBe("allow-once");
    expect(service.queryApproval(request?.requestId ?? "").status).toBe("approved");

    await wait(10);
    const audit = await fs.readFile(paths.auditFile, "utf8");
    expect(audit).toContain(request?.requestId);
    expect(audit).toContain('"decision":"allow-once"');
  });

  it("denies, times out and reports the distinct approval states", async () => {
    const { service } = await setupService({ approvalTimeoutMilliseconds: 25 });
    const denied = service.requestApproval({ toolName: "write_note", argumentsValue: { path: "a.txt" } });
    const deniedId = service.listPendingApprovals()[0]?.requestId ?? "";
    expect(service.decideApproval(deniedId, "deny")).toMatchObject({ status: "denied" });
    await expect(denied).resolves.toBe(false);

    const timedOut = service.requestApproval({ toolName: "write_note", argumentsValue: { path: "b.txt" } });
    const timeoutId = service.listPendingApprovals()[0]?.requestId ?? "";
    await expect(timedOut).resolves.toBe(false);
    expect(service.queryApproval(timeoutId).status).toBe("expired");
    expect(service.listPendingApprovals()).toEqual([]);
    expect(service.decideApproval("ask_missing", "allow-once").status).toBe("unknown");
  });

  it("invalidates pending approvals and session grants when policy changes", async () => {
    const { service } = await setupService();
    const pending = service.requestApproval({ toolName: "write_note", argumentsValue: { path: "a.txt" } });
    const requestId = service.listPendingApprovals()[0]?.requestId ?? "";
    await service.setToolDecision("write_note", "ask");
    await expect(pending).resolves.toBe(false);
    expect(service.listPendingApprovals()).toEqual([]);
    expect(service.decideApproval(requestId, "allow-once").status).toBe("stale");

    const sessionPending = service.requestApproval({
      toolName: "write_note",
      argumentsValue: { path: "c.txt" },
    });
    const sessionId = service.listPendingApprovals()[0]?.requestId ?? "";
    service.decideApproval(sessionId, "allow-session");
    await expect(sessionPending).resolves.toBe(true);
    expect(await service.authorize({ toolName: "write_note", argumentsValue: { path: "c.txt" } })).toBe(
      "allow",
    );

    await service.setToolDecision("write_note", "ask");
    expect(await service.authorize({ toolName: "write_note", argumentsValue: { path: "c.txt" } })).toBe(
      "ask",
    );
  });

  it("cancels every pending request on shutdown", async () => {
    const { service } = await setupService();
    const pending = service.requestApproval({ toolName: "write_note", argumentsValue: { path: "a.txt" } });
    expect(service.listPendingApprovals()).toHaveLength(1);
    service.cancelPending();
    await expect(pending).resolves.toBe(false);
    expect(service.listPendingApprovals()).toEqual([]);
  });

  it("isolates decisions between service instances", async () => {
    const first = await setupService();
    const second = await setupService();
    await first.service.setToolDecision("write_note", "deny");
    expect(
      first.service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt" } }).decision,
    ).toBe("deny");
    expect(
      second.service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt" } }).decision,
    ).toBe("ask");
  });

  it("surfaces a corrupt config instead of silently using it", async () => {
    const workspace = await createTestDirectory("permission-corrupt");
    directories.push(workspace);
    const paths = resolveLitePaths({ stateDirectory: ".astarray-lite", workspaceRootPath: workspace });
    await fs.mkdir(path.dirname(paths.permissionsFile), { recursive: true });
    await fs.writeFile(paths.permissionsFile, "{broken", "utf8");
    const service = new PermissionService({
      filePath: paths.permissionsFile,
      backupPath: paths.permissionsBackupFile,
      registry: makeRegistry(),
      scope: "project-1",
    });
    await service.load();
    expect(service.describe().configStatus).toBe("corrupt");
    expect(service.evaluate({ toolName: "write_note", argumentsValue: { path: "a.txt" } }).decision).toBe(
      "ask",
    );
  });
});
