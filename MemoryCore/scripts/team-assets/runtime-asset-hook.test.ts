import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntimeHookState } from "./runtime-hook-core.js";
import { runRuntimeAssetHook, type RuntimeAssetHookConfig } from "./runtime-asset-hook.js";

describe("runtime asset adoption gate", () => {
  const temporaryDirectories: string[] = [];
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it("reminds once when code changes without the required cross-case", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "topic4-adoption-gate-"));
    temporaryDirectories.push(directory);
    mkdirSync(path.join(directory, "src"), { recursive: true });
    writeFileSync(path.join(directory, "src/core.py"), "def where():\n    return 1\n");
    execFileSync("git", ["init", "-q"], { cwd: directory });
    execFileSync("git", ["config", "user.email", "topic4@example.invalid"], { cwd: directory });
    execFileSync("git", ["config", "user.name", "Topic 4 Test"], { cwd: directory });
    execFileSync("git", ["add", "."], { cwd: directory });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: directory });
    writeFileSync(path.join(directory, "src/core.py"), "def where():\n    return 2\n");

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
        baseCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim(),
        problemStatement: "Preserve metadata ownership.",
      },
      tokenBudget: 200,
      maxAssets: 1,
      maxRetrievalAttempts: 2,
      statePath: path.join(directory, "state.json"),
      contextPath: path.join(directory, "context.json"),
      auditPath: path.join(directory, "audit.jsonl"),
    };
    writeFileSync(config.statePath, JSON.stringify({
      ...createRuntimeHookState("task-test"),
      injectedAssetIds: ["asset-1"],
    }));
    writeFileSync(config.contextPath, JSON.stringify({
      taskId: "task-test",
      generatedAt: new Date().toISOString(),
      tokenBudget: 200,
      estimatedTokens: 20,
      recalled: 1,
      rejected: [],
      markdown: "",
      selected: [{
        assetId: "asset-1",
        regressionIntersection: {
          currentCall: "xr.where(True, ds.air, ds.air, keep_attrs=True)",
          priorCall: "xr.where(cond, 1, 0, keep_attrs=True)",
          variants: [{
            argumentPosition: 2,
            call: "xr.where(True, 1, ds.air, keep_attrs=True)",
          }],
        },
      }],
    }));

    const input = {
      hook_event_name: "PostToolUse",
      cwd: directory,
      tool_name: "Edit",
      tool_input: { file_path: path.join(directory, "src/core.py") },
      tool_response: "updated",
    };
    const first = await runRuntimeAssetHook(config, input);
    expect(first).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining("xr.where(True, 1, ds.air, keep_attrs=True)"),
      },
    });
    expect(JSON.parse(readFileSync(config.statePath, "utf8"))).toMatchObject({ contractReminderSent: true });
    expect(JSON.parse(readFileSync(config.auditPath, "utf8").trim())).toMatchObject({
      decision: "contract_reminder",
      hook_duration_ms: expect.any(Number),
    });

    expect(await runRuntimeAssetHook(config, input)).toEqual({ continue: true, suppressOutput: true });
    const audits = readFileSync(config.auditPath, "utf8").trim().split("\n");
    expect(audits).toHaveLength(2);
  });

  it("stops broad exploration once an injected asset has not produced a diff", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "topic4-action-gate-"));
    temporaryDirectories.push(directory);
    mkdirSync(path.join(directory, "src"), { recursive: true });
    writeFileSync(path.join(directory, "src/core.py"), "def where():\n    return 1\n");
    execFileSync("git", ["init", "-q"], { cwd: directory });
    execFileSync("git", ["config", "user.email", "topic4@example.invalid"], { cwd: directory });
    execFileSync("git", ["config", "user.name", "Topic 4 Test"], { cwd: directory });
    execFileSync("git", ["add", "."], { cwd: directory });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: directory });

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
        baseCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim(),
        problemStatement: "Preserve metadata ownership.",
      },
      tokenBudget: 200,
      maxAssets: 1,
      maxRetrievalAttempts: 2,
      postInjectionActionThreshold: 1,
      statePath: path.join(directory, "state.json"),
      contextPath: path.join(directory, "context.json"),
      auditPath: path.join(directory, "audit.jsonl"),
    };
    writeFileSync(config.statePath, JSON.stringify({
      ...createRuntimeHookState("task-test"),
      injectedAssetIds: ["asset-1"],
      injectedAtInvocation: 0,
    }));
    writeFileSync(config.contextPath, JSON.stringify({
      taskId: "task-test",
      generatedAt: new Date().toISOString(),
      tokenBudget: 200,
      estimatedTokens: 20,
      recalled: 1,
      rejected: [],
      markdown: "",
      selected: [{
        assetId: "asset-1",
        regressionIntersection: {
          currentCall: "xr.where(True, ds.air, ds.air, keep_attrs=True)",
          priorCall: "xr.where(cond, 1, 0, keep_attrs=True)",
          variants: [{
            argumentPosition: 2,
            call: "xr.where(True, 1, ds.air, keep_attrs=True)",
          }],
          ownershipInvariant: {
            metadataField: "attrs",
            sourceArgumentPosition: 2,
            sourceName: "x",
            fallback: "{}",
          },
        },
      }],
    }));

    const input = {
      hook_event_name: "PostToolUse",
      cwd: directory,
      tool_name: "Read",
      tool_input: { file_path: path.join(directory, "src/core.py") },
      tool_response: "def where():\n    return 1",
    };
    const first = await runRuntimeAssetHook(config, input);
    expect(first).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining("Stop broadening"),
      },
    });
    expect(JSON.parse(readFileSync(config.statePath, "utf8"))).toMatchObject({ actionReminderSent: true });
    expect(JSON.parse(readFileSync(config.auditPath, "utf8").trim())).toMatchObject({
      decision: "action_reminder",
      reason: "post_injection_exploration_budget_exhausted",
      invocations_after_injection: 1,
    });

    expect(await runRuntimeAssetHook(config, input)).toEqual({ continue: true, suppressOutput: true });
  });
});
