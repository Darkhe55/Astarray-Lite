import { promises as fs } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  PermissionConfigStore,
  parsePermissionConfig,
  serializePermissionConfig,
} from "../../src/permissions/permission-config-store.js";
import { resolveLitePaths } from "../../src/persistence/lite-paths.js";
import { createTestDirectory, removeTestDirectory } from "../persistence/test-paths.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(removeTestDirectory));
});

async function setup() {
  const workspace = await createTestDirectory("permission-config");
  directories.push(workspace);
  const paths = resolveLitePaths({
    stateDirectory: ".astarray-lite",
    workspaceRootPath: workspace,
  });
  return {
    workspace,
    paths,
    store: new PermissionConfigStore({
      filePath: paths.permissionsFile,
      backupPath: paths.permissionsBackupFile,
    }),
  };
}

describe("permission config", () => {
  it("round-trips tool decisions and rules", async () => {
    const { paths, store } = await setup();
    const config = {
      schemaVersion: 1 as const,
      revision: 2,
      tools: {
        write_file: {
          decision: "ask" as const,
          rules: [
            {
              ruleId: "r1",
              argument: "path",
              operator: "path-under" as const,
              value: "notes",
              decision: "deny" as const,
            },
          ],
        },
      },
    };
    await store.save(config);
    const loaded = await store.load();
    expect(loaded.status).toBe("ok");
    expect(loaded.config).toEqual(config);
    expect(JSON.parse(await fs.readFile(paths.permissionsFile, "utf8"))).toMatchObject({
      schemaVersion: 1,
      revision: 2,
    });
  });

  it("accepts legacy enable/disable overrides", () => {
    expect(parsePermissionConfig({ toolOverrides: { write_file: "enable" } }).tools).toEqual({
      write_file: { decision: "allow", rules: [] },
    });
    expect(parsePermissionConfig({ toolOverrides: { shell: "disable" } }).tools).toEqual({
      shell: { decision: "deny", rules: [] },
    });
    expect(parsePermissionConfig({ write_file: "allow", shell: "deny" }).tools).toEqual({
      write_file: { decision: "allow", rules: [] },
      shell: { decision: "deny", rules: [] },
    });
  });

  it("normalizes serialized output for the current schema", () => {
    expect(
      serializePermissionConfig({
        schemaVersion: 1,
        revision: 0,
        tools: { a: { decision: null, rules: [] } },
      }),
    ).toEqual({ schemaVersion: 1, revision: 0, tools: { a: { decision: null, rules: [] } } });
  });

  it("reports an absent file distinctly from a corrupt file", async () => {
    const { paths, store } = await setup();
    expect((await store.load()).status).toBe("missing");

    await fs.mkdir(path.dirname(paths.permissionsFile), { recursive: true });
    await fs.writeFile(paths.permissionsFile, "{broken", "utf8");
    const corrupt = await store.load();
    expect(corrupt.status).toBe("corrupt");
    expect(corrupt.config.revision).toBe(0);
  });

  it("recovers from the backup file and reports it", async () => {
    const { paths, store } = await setup();
    await fs.mkdir(path.dirname(paths.permissionsFile), { recursive: true });
    await fs.writeFile(paths.permissionsFile, "{broken", "utf8");
    await fs.writeFile(
      paths.permissionsBackupFile,
      JSON.stringify({ schemaVersion: 1, revision: 7, tools: { shell: "disable" } }),
      "utf8",
    );
    const loaded = await store.load();
    expect(loaded.status).toBe("recovered-from-backup");
    expect(loaded.config.revision).toBe(7);
    expect(loaded.config.tools.shell).toEqual({ decision: "deny", rules: [] });
  });

  it("rejects unsupported schema versions without granting anything", () => {
    expect(() => parsePermissionConfig({ schemaVersion: 2, tools: {} })).toThrow(
      /unsupported permission config schema/u,
    );
  });
});
