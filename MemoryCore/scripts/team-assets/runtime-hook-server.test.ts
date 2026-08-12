import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeAssetHookConfig } from "./runtime-asset-hook.js";
import { startRuntimeHookServer } from "./runtime-hook-server.js";

describe("runtime hook sidecar", () => {
  const temporaryDirectories: string[] = [];
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it("handles repeated weak hook events without starting a new runtime", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "topic4-hook-server-"));
    temporaryDirectories.push(directory);
    const config: RuntimeAssetHookConfig = {
      version: 1,
      dbPath: path.join(directory, "unused.sqlite"),
      teamId: "team-test",
      workspace: directory,
      evalRunId: "eval-test",
      attempt: 1,
      task: {
        instanceId: "task-test",
        repository: "owner/repo",
        baseCommit: "0".repeat(40),
        problemStatement: "Test task",
      },
      tokenBudget: 200,
      maxAssets: 1,
      maxRetrievalAttempts: 2,
      statePath: path.join(directory, "state.json"),
      contextPath: path.join(directory, "context.json"),
      auditPath: path.join(directory, "audit.jsonl"),
    };
    const sidecar = await startRuntimeHookServer(config, 5);
    try {
      const response = await fetch(sidecar.endpoint, {
        method: "POST",
        headers: {
          authorization: sidecar.authorization,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          hook_event_name: "PostToolUse",
          cwd: directory,
          tool_name: "Glob",
          tool_response: ["src/a.ts"],
        }),
      });
      expect(await response.json()).toEqual({ continue: true, suppressOutput: true });
      expect(JSON.parse(readFileSync(config.statePath, "utf8"))).toMatchObject({
        invocations: 1,
        retrievalAttempts: 0,
      });
      expect(sidecar.command).toContain("/usr/bin/curl");
    } finally {
      await sidecar.close();
    }
  });
});
