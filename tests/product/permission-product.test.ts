import { promises as fs } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createProductKernel, type ProductKernel } from "../../src/product/product-kernel.js";
import { FakeProvider } from "../../src/runtime/fake-provider.js";
import { createTestDirectory, removeTestDirectory } from "../persistence/test-paths.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(removeTestDirectory));
});

function registerCountingTool(kernel: ProductKernel): { readonly count: () => number } {
  let executions = 0;
  kernel.registry.register({
    name: "count_write",
    summary: "counted write tool",
    category: "basic",
    toolClass: "restricted",
    isIdempotent: false,
    requiresBackup: false,
    capability: "fs.write",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
    handler: async () => {
      executions += 1;
      return { outputText: `executed ${executions}` };
    },
  });
  return { count: () => executions };
}

function toolCall(value: string, callId = "call-1"): {
  readonly kind: "tool-calls";
  readonly calls: readonly {
    readonly callId: string;
    readonly toolName: string;
    readonly argumentsJson: string;
  }[];
} {
  return {
    kind: "tool-calls",
    calls: [
      {
        callId,
        toolName: "count_write",
        argumentsJson: JSON.stringify({ value }),
      },
    ],
  };
}

async function setup(options: {
  readonly responses?: ConstructorParameters<typeof FakeProvider>[0];
  readonly approvalTimeoutMilliseconds?: number;
  readonly workspace?: string;
  readonly approvalHandler?: Parameters<typeof createProductKernel>[0]["approvalHandler"];
} = {}) {
  const workspace = options.workspace ?? (await createTestDirectory("permission-product"));
  if (options.workspace === undefined) directories.push(workspace);
  const provider = new FakeProvider(options.responses ?? []);
  const kernel = await createProductKernel({
    workspaceRootPath: workspace,
    sessionId: "session-perm",
    projectIdentifier: "project-perm",
    provider,
    ...(options.approvalTimeoutMilliseconds === undefined
      ? {}
      : { approvalTimeoutMilliseconds: options.approvalTimeoutMilliseconds }),
    ...(options.approvalHandler === undefined ? {} : { approvalHandler: options.approvalHandler }),
  });
  const counter = registerCountingTool(kernel);
  return { workspace, provider, kernel, counter };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMilliseconds = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("product authorization and approval", () => {
  it("blocks execution until the public approval service allows it, then executes once", async () => {
    const { kernel, counter, provider } = await setup({
      responses: [toolCall("approved"), { kind: "text", text: "done" }],
    });
    await kernel.start();
    await kernel.submitUserMessage({ text: "run the tool" });
    const turn = kernel.runOnce();

    await waitFor(() => kernel.listPermissionApprovals().length === 1, "pending approval");
    const approval = kernel.listPermissionApprovals()[0];
    expect(approval).toMatchObject({
      toolName: "count_write",
      capability: "fs.write",
      scope: "project-perm",
      status: "pending",
    });
    expect(counter.count()).toBe(0);

    const decided = kernel.decidePermissionApproval(approval?.requestId ?? "", "allow-once");
    expect(decided).toMatchObject({ status: "approved", decision: "allow-once", source: "user" });

    const result = await turn;
    expect(result.outcome).toBe("completed");
    expect(counter.count()).toBe(1);
    expect(provider.requests[1]?.messages.some((message) => message.role === "tool")).toBe(true);

    const duplicate = kernel.decidePermissionApproval(approval?.requestId ?? "", "allow-once");
    expect(duplicate.status).toBe("already-decided");
    expect(counter.count()).toBe(1);
    await kernel.stop();
  });

  it("does not execute a denied call and reports the denial to the model", async () => {
    const { kernel, counter, provider } = await setup({
      responses: [toolCall("denied"), { kind: "text", text: "handled" }],
    });
    await kernel.start();
    await kernel.submitUserMessage({ text: "run the tool" });
    const turn = kernel.runOnce();
    await waitFor(() => kernel.listPermissionApprovals().length === 1, "pending approval");
    const approval = kernel.listPermissionApprovals()[0];
    expect(kernel.decidePermissionApproval(approval?.requestId ?? "", "deny")).toMatchObject({
      status: "denied",
    });
    expect((await turn).outcome).toBe("completed");
    expect(counter.count()).toBe(0);
    const toolMessages = provider.requests[1]?.messages.filter((message) => message.role === "tool") ?? [];
    expect(JSON.stringify(toolMessages)).toContain("permission denied");
    await kernel.stop();
  });

  it("fails closed when no decision arrives before the timeout", async () => {
    const { kernel, counter } = await setup({
      responses: [toolCall("timeout"), { kind: "text", text: "handled" }],
      approvalTimeoutMilliseconds: 25,
    });
    await kernel.start();
    await kernel.submitUserMessage({ text: "run the tool" });
    const result = await kernel.runOnce();
    expect(result.outcome).toBe("completed");
    expect(counter.count()).toBe(0);
    expect(kernel.listPermissionApprovals()).toEqual([]);
    await kernel.stop();
  });

  it("applies persisted argument rules before the profile default", async () => {
    const { kernel, counter } = await setup({
      responses: [toolCall("blocked"), { kind: "text", text: "handled" }],
    });
    await kernel.setToolArgumentRules("count_write", [
      { argument: "value", operator: "equals", value: "blocked", decision: "deny" },
    ]);
    expect(kernel.evaluatePermission("count_write", { value: "blocked" })).toMatchObject({
      decision: "deny",
      source: "rule",
    });
    expect(kernel.evaluatePermission("count_write", { value: "other" })).toMatchObject({
      decision: "ask",
      source: "profile",
    });
    await kernel.start();
    await kernel.submitUserMessage({ text: "run the tool" });
    const turn = kernel.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(kernel.listPermissionApprovals()).toEqual([]);
    expect((await turn).outcome).toBe("completed");
    expect(counter.count()).toBe(0);
    await kernel.stop();
  });

  it("runs without an approval when the whole-tool decision allows it", async () => {
    const { kernel, counter } = await setup({
      responses: [toolCall("allowed"), { kind: "text", text: "done" }],
    });
    await kernel.setToolPermission("count_write", "allow");
    expect(kernel.evaluatePermission("count_write", { value: "allowed" })).toMatchObject({
      decision: "allow",
      source: "tool",
    });
    await kernel.start();
    await kernel.submitUserMessage({ text: "run the tool" });
    expect((await kernel.runOnce()).outcome).toBe("completed");
    expect(counter.count()).toBe(1);
    await kernel.stop();
  });

  it("persists decisions across restart and keeps instances isolated", async () => {
    const first = await setup({
      responses: [toolCall("x"), { kind: "text", text: "handled" }],
    });
    await first.kernel.setToolPermission("count_write", "deny");
    await first.kernel.start();
    await first.kernel.submitUserMessage({ text: "run" });
    expect((await first.kernel.runOnce()).outcome).toBe("completed");
    expect(first.counter.count()).toBe(0);
    await first.kernel.stop();

    const second = await createProductKernel({
      workspaceRootPath: first.workspace,
      sessionId: "session-restart",
      projectIdentifier: "project-perm",
      provider: new FakeProvider([]),
    });
    registerCountingTool(second);
    expect(second.evaluatePermission("count_write", { value: "x" })).toMatchObject({
      decision: "deny",
      source: "tool",
    });

    const isolated = await setup();
    expect(isolated.kernel.evaluatePermission("count_write", { value: "x" }).decision).toBe("ask");
    await isolated.kernel.stop();
  });

  it("honours a legacy enable/disable config on startup", async () => {
    const workspace = await createTestDirectory("permission-legacy");
    directories.push(workspace);
    const stateRoot = path.join(workspace, ".astarray-lite");
    await fs.mkdir(stateRoot, { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "permissions.json"),
      JSON.stringify({ toolOverrides: { count_write: "disable" } }),
      "utf8",
    );
    const { kernel, counter } = await setup({ workspace, responses: [toolCall("x")] });
    expect(kernel.evaluatePermission("count_write", { value: "x" })).toMatchObject({
      decision: "deny",
      source: "tool",
    });
    expect(kernel.queryPermissionCapabilities().configStatus).toBe("ok");
    expect(counter.count()).toBe(0);
    await kernel.stop();
  });
});
