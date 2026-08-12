#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runRuntimeAssetHook, type RuntimeAssetHookConfig } from "./runtime-asset-hook.js";
import type { PostToolUseInput, RuntimeHookState } from "./runtime-hook-core.js";

type Args = Record<string, string>;

interface EvalTask {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
  version?: string | null;
  created_at?: string | null;
}

interface ToolCall {
  name: string;
  input: unknown;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${key}`);
    args[key.slice(2)] = value;
    index += 1;
  }
  return args;
}

function required(args: Args, key: string): string {
  const value = args[key]?.trim();
  if (!value) throw new Error(`missing --${key}`);
  return value;
}

function readJsonl<T>(file: string): T[] {
  return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as T);
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function contentBlocks(event: unknown): Array<Record<string, unknown>> {
  if (!event || typeof event !== "object") return [];
  const record = event as { message?: { content?: unknown[] }; content?: unknown[] };
  const content = record.message?.content ?? record.content ?? [];
  return Array.isArray(content)
    ? content.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
}

export function reconstructPostToolUse(events: unknown[], cwd: string): PostToolUseInput[] {
  const pending = new Map<string, ToolCall>();
  const output: PostToolUseInput[] = [];
  for (const event of events) {
    for (const block of contentBlocks(event)) {
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        pending.set(block.id, { name: block.name, input: block.input });
      }
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = pending.get(block.tool_use_id);
        if (!call) continue;
        pending.delete(block.tool_use_id);
        if (!["Read", "Grep", "Glob", "Bash"].includes(call.name)) continue;
        output.push({
          session_id: "offline-replay",
          cwd,
          hook_event_name: "PostToolUse",
          tool_name: call.name,
          tool_input: call.input,
          tool_response: block.content,
        });
      }
    }
  }
  return output;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const tasks = readJsonl<EvalTask>(path.resolve(required(args, "tasks")));
  const baselineOutput = path.resolve(required(args, "baseline-output"));
  const workspaceRoot = path.resolve(required(args, "workspace-root"));
  const outputRoot = path.resolve(required(args, "output-dir"));
  const dbPath = path.resolve(required(args, "db"));
  const teamId = required(args, "team-id");
  const baselineMode = args["baseline-mode"] ?? "no_assets";
  mkdirSync(outputRoot, { recursive: true });
  const summary: Array<Record<string, unknown>> = [];

  for (const task of tasks) {
    const taskOutput = path.join(outputRoot, safeId(task.instance_id));
    const workspace = path.join(workspaceRoot, baselineMode, safeId(task.instance_id));
    const transcript = path.join(
      baselineOutput,
      baselineMode,
      safeId(task.instance_id),
      "attempt-1-codebuddy.ndjson",
    );
    mkdirSync(taskOutput, { recursive: true });
    if (!existsSync(transcript) || !existsSync(path.join(workspace, ".git"))) {
      summary.push({ instance_id: task.instance_id, status: "missing_input" });
      continue;
    }
    const config: RuntimeAssetHookConfig = {
      version: 1,
      dbPath,
      teamId,
      workspace,
      evalRunId: `runtime-replay:${task.instance_id}`,
      attempt: 1,
      task: {
        instanceId: task.instance_id,
        repository: task.repo,
        baseCommit: task.base_commit,
        problemStatement: task.problem_statement,
        version: task.version ?? null,
        createdAt: task.created_at ?? null,
      },
      tokenBudget: Number(args["token-budget"] ?? 320),
      maxAssets: Number(args["max-assets"] ?? 1),
      maxRetrievalAttempts: Number(args["max-retrieval-attempts"] ?? 2),
      statePath: path.join(taskOutput, "state.json"),
      contextPath: path.join(taskOutput, "context.json"),
      auditPath: path.join(taskOutput, "audit.jsonl"),
      embeddingArgs: { "embedding-provider": args["embedding-provider"] ?? "none" },
    };
    const postToolEvents = reconstructPostToolUse(readJsonl<unknown>(transcript), workspace);
    for (const input of postToolEvents) {
      await runRuntimeAssetHook(config, input);
      if (!existsSync(config.statePath)) continue;
      const state = JSON.parse(readFileSync(config.statePath, "utf8")) as RuntimeHookState;
      if (state.injectedAssetIds.length > 0 || state.retrievalAttempts >= config.maxRetrievalAttempts) break;
    }
    const state = existsSync(config.statePath)
      ? JSON.parse(readFileSync(config.statePath, "utf8")) as RuntimeHookState
      : undefined;
    summary.push({
      instance_id: task.instance_id,
      status: "replayed",
      post_tool_events: postToolEvents.length,
      invocations: state?.invocations ?? 0,
      retrieval_attempts: state?.retrievalAttempts ?? 0,
      selected_assets: state?.injectedAssetIds ?? [],
      observed_paths: state?.observedPaths ?? [],
      observed_errors: state?.observedErrors ?? [],
    });
  }
  writeFileSync(path.join(outputRoot, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    tasks: summary.length,
    injected: summary.filter((row) => (row.selected_assets as unknown[])?.length > 0).length,
    output: path.join(outputRoot, "summary.json"),
  })}\n`);
}

const invokedAsScript = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;
if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
}
