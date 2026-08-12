#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import type { AssetContextPackage, CodingTaskContext } from "../../src/team-assets/types.js";
import type { AssetSourceEntity } from "../../src/metadata/types.js";
import { sourcePredatesTask, sourceRequiresCommitAncestry } from "../../src/team-assets/provenance.js";
import { auditCodingAgentProtocol, type CodingAgentProtocolAudit } from "../../src/team-assets/protocol-guard.js";
import { estimateTokens, renderCodeBuddyContext } from "../../src/team-assets/context-builder.js";
import { OpenAICompatibleAssetReranker } from "../../src/team-assets/llm-reranker.js";
import { LinearAssetRanker, parseLinearRankerModel } from "../../src/team-assets/learning-to-rank.js";
import { QwenAssetRelevanceRanker } from "../../src/team-assets/qwen-reranker.js";
import { indexOracleAssignments, type OracleAssetAssignment } from "../../src/team-assets/oracle.js";
import { extractUsedAssetIds } from "../../src/team-assets/receipt.js";
import { TeamAssetContextService } from "../../src/team-assets/service.js";
import { extractTaskSignals } from "../../src/team-assets/task-signals.js";
import { inferObservedAssetActions } from "../../src/team-assets/usage-attribution.js";
import { evaluationSessionId } from "./eval-session.js";
import { createCliEmbedding } from "./embedding.js";
import {
  inferRepositoryPathEvidence,
  type RepositoryPathInference,
} from "./repository-paths.js";
import { runStreamingCommand } from "./streaming-command.js";
import type { RuntimeAssetHookConfig } from "./runtime-asset-hook.js";
import { startRuntimeHookServer } from "./runtime-hook-server.js";

const execFileAsync = promisify(execFile);
type Args = Record<string, string | boolean>;
type Mode = "no_assets" | "routing_only" | "repository_full_context" | "full_context" | "minimal_context" | "qwen_top3" | "qwen_top6" | "runtime_context" | "ablation" | "oracle";

const BENCHMARK_TOOL_ALLOWLIST = "Bash,Edit,Read,Write,Glob,Grep,LSP,NotebookEdit";
const DEFAULT_PRETOOL_GUARD = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../benchmarks/topic4/codebuddy_pretool_guard.py",
);

interface AblationAssignment {
  taskId: string;
  selectedAssetIds: string[];
  ablateAssetId: string;
}

interface EvalTask {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
  version?: string | null;
  created_at?: string | null;
}

interface CodeBuddyResult {
  type: "result";
  subtype: string;
  is_error: boolean;
  result?: string;
  duration_ms: number;
  num_turns: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  errors?: string[];
}

interface ProviderAudit {
  modelArgument: string;
  customModelId: string;
  provider: string;
  baseUrl: string;
  host: string;
  apiKeyConfigured: boolean;
  apiKeyFingerprint: string;
  configPath: string;
  verifiedAt: string;
}

interface SourceEligibilityManifest {
  sources?: {
    trajectories?: {
      selected_source_eligibility?: Record<string, string[]>;
    };
  };
}

type ResultKind = "success" | "budget_exhausted" | "agent_error" | "transient_infrastructure" | "fatal_provider";

class EvalInfrastructureError extends Error {
  constructor(
    message: string,
    readonly fatal: boolean,
    readonly attempts: number,
  ) {
    super(message);
    this.name = "EvalInfrastructureError";
  }
}

class EvalProtocolError extends Error {
  constructor(readonly audit: CodingAgentProtocolAudit) {
    super(`coding-agent protocol violation: ${audit.violations.map((item) => item.code).join(", ")}`);
    this.name = "EvalProtocolError";
  }
}

function parseCli(argv: string[]): { command: string; args: Args } {
  const [command = "help", ...rest] = argv;
  const args: Args = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith("--")) args[key] = true;
    else {
      args[key] = next;
      i += 1;
    }
  }
  return { command, args };
}

function stringArg(args: Args, name: string, fallback?: string): string {
  const value = args[name];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (fallback !== undefined) return fallback;
  throw new Error(`missing required option --${name}`);
}

function numberArg(args: Args, name: string, fallback: number): number {
  const value = args[name];
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
  return parsed;
}

function booleanArg(args: Args, name: string, fallback = false): boolean {
  const value = args[name];
  if (value === undefined) return fallback;
  return value === true || value === "true" || value === "1";
}

function readJsonl<T>(file: string): T[] {
  return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as T);
}

function readAblationAssignments(file: string, requestedAssetId?: string): Map<string, AblationAssignment> {
  const assignments = new Map<string, AblationAssignment>();
  for (const raw of readJsonl<Record<string, unknown>>(file)) {
    const taskId = String(raw.task_id ?? "").trim();
    const selectedAssetIds = Array.isArray(raw.selected_asset_ids) ? raw.selected_asset_ids.map(String) : [];
    const ablateAssetId = String(raw.ablate_asset_id ?? "").trim();
    if (!taskId || selectedAssetIds.length === 0 || !ablateAssetId) {
      throw new Error(`invalid counterfactual assignment in ${file}`);
    }
    if (!selectedAssetIds.includes(ablateAssetId)) {
      throw new Error(`counterfactual asset ${ablateAssetId} was not selected for ${taskId}`);
    }
    if (requestedAssetId && ablateAssetId !== requestedAssetId) continue;
    if (assignments.has(taskId)) throw new Error(`duplicate counterfactual assignment for ${taskId}`);
    assignments.set(taskId, { taskId, selectedAssetIds, ablateAssetId });
  }
  return assignments;
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function auditDirectProvider(args: Args): ProviderAudit {
  const modelArgument = stringArg(args, "model", "custom-local:deepseek-v4-flash");
  if (!modelArgument.startsWith("custom-local:") && !booleanArg(args, "allow-unverified-provider")) {
    throw new Error(
      `evaluation model must use custom-local:<id>; received ${modelArgument}. `
      + "This guard prevents silently consuming CodeBuddy shared quota.",
    );
  }
  const customModelId = modelArgument.replace(/^custom-local:/, "");
  const configPath = path.resolve(stringArg(args, "provider-config", path.join(homedir(), ".codebuddy", "models.json")));
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    models?: Array<{ id?: string; vendor?: string; url?: string; apiKey?: string }>;
  };
  const model = config.models?.find((item) => item.id === customModelId);
  if (!model) throw new Error(`custom model ${customModelId} is missing from ${configPath}`);
  if (!model.url) throw new Error(`custom model ${customModelId} has no direct provider URL`);
  const parsedUrl = new URL(model.url);
  const expectedHost = stringArg(args, "expected-provider-host", "api.deepseek.com");
  if (parsedUrl.hostname !== expectedHost && !booleanArg(args, "allow-unverified-provider")) {
    throw new Error(`provider host mismatch: ${parsedUrl.hostname} != ${expectedHost}`);
  }
  if (!model.apiKey?.trim()) throw new Error(`custom model ${customModelId} has no API key`);
  return {
    modelArgument,
    customModelId,
    provider: model.vendor ?? "custom",
    baseUrl: `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname.replace(/\/$/, "")}`,
    host: parsedUrl.hostname,
    apiKeyConfigured: true,
    apiKeyFingerprint: createHash("sha256").update(model.apiKey).digest("hex").slice(0, 12),
    configPath,
    verifiedAt: new Date().toISOString(),
  };
}

function createAssetReranker(args: Args, audit: ProviderAudit, mode: Mode): OpenAICompatibleAssetReranker | undefined {
  if (!["minimal_context", "ablation"].includes(mode)) return undefined;
  if (stringArg(args, "asset-reranker", "deepseek") === "none") return undefined;
  const config = JSON.parse(readFileSync(audit.configPath, "utf8")) as {
    models?: Array<{ id?: string; url?: string; apiKey?: string }>;
  };
  const model = config.models?.find((item) => item.id === audit.customModelId);
  if (!model?.url || !model.apiKey) throw new Error("direct provider credentials are unavailable for asset reranking");
  return new OpenAICompatibleAssetReranker({
    baseUrl: model.url,
    apiKey: model.apiKey,
    model: stringArg(args, "asset-reranker-model", audit.customModelId),
    timeoutMs: Math.max(5_000, numberArg(args, "asset-reranker-timeout-ms", 60_000)),
    attempts: Math.max(1, Math.floor(numberArg(args, "asset-reranker-attempts", 2))),
  });
}

function createRelevanceRanker(args: Args, mode: Mode): QwenAssetRelevanceRanker | undefined {
  if (!["minimal_context", "qwen_top3", "qwen_top6", "ablation"].includes(mode)) return undefined;
  const apiKey = process.env.TEAM_ASSET_RERANKER_API_KEY ?? process.env.SILICONFLOW_API_KEY;
  const configuredMode = stringArg(args, "relevance-reranker", apiKey ? "qwen" : "none");
  if (configuredMode === "none") return undefined;
  if (configuredMode !== "qwen") throw new Error("--relevance-reranker must be qwen or none");
  if (!apiKey) {
    throw new Error("Qwen relevance ranking requires TEAM_ASSET_RERANKER_API_KEY or SILICONFLOW_API_KEY");
  }
  return new QwenAssetRelevanceRanker({
    apiKey,
    baseUrl: stringArg(args, "relevance-reranker-base-url", "https://api.siliconflow.cn/v1"),
    model: stringArg(args, "relevance-reranker-model", "Qwen/Qwen3-Reranker-8B"),
    timeoutMs: Math.max(5_000, numberArg(args, "relevance-reranker-timeout-ms", 60_000)),
    attempts: Math.max(1, Math.floor(numberArg(args, "relevance-reranker-attempts", 2))),
  });
}

function classifyCodeBuddyResult(result: CodeBuddyResult): { kind: ResultKind; message?: string } {
  if (!result.is_error) return { kind: "success" };
  const message = [...(result.errors ?? []), result.result ?? ""].filter(Boolean).join("\n");
  if (/max turns?\s*\(/i.test(message)) return { kind: "budget_exhausted", message };
  if (
    /额度已用尽|余额不足|insufficient (?:balance|credit)|quota (?:exhausted|exceeded)|billing|authentication required|invalid api.?key|\b(?:401|402|403)\b/i.test(message)
  ) return { kind: "fatal_provider", message };
  if (isTransientInfrastructureMessage(message)) {
    return { kind: "transient_infrastructure", message };
  }
  return { kind: "agent_error", message };
}

function isTransientInfrastructureMessage(message: string): boolean {
  return /\b429\b|rate.?limit|overload|\b5\d\d\b|ECONN|fetch failed|network|timed?\s*out|timeout|no result event/i.test(message);
}

function upsertByInstance(rows: Array<Record<string, unknown>>, row: Record<string, unknown>): void {
  const index = rows.findIndex((existing) => existing.instance_id === row.instance_id);
  if (index >= 0) rows[index] = row;
  else rows.push(row);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function emptyPackage(taskId: string, budget: number): AssetContextPackage {
  return {
    taskId,
    generatedAt: new Date().toISOString(),
    tokenBudget: budget,
    estimatedTokens: 0,
    recalled: 0,
    selected: [],
    rejected: [],
    markdown: "",
  };
}

function emptyPathInference(): RepositoryPathInference {
  return { paths: [], promptPaths: [], candidates: [] };
}

function repositoryFocusInstruction(paths: string[]): string {
  return paths.length > 0
    ? `Repository focus candidates (verify, do not assume): ${paths.join(", ")}`
    : "No repository focus candidate was inferred; use one narrow code search before reading files.";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function benchmarkSettings(args: Args, runtimeHookCommand?: string): string {
  const guardPath = path.resolve(stringArg(args, "pretool-guard", DEFAULT_PRETOOL_GUARD));
  if (!existsSync(guardPath)) throw new Error(`benchmark PreToolUse guard is missing: ${guardPath}`);
  const hooks: Record<string, unknown> = {
    PreToolUse: [{
      matcher: "*",
      hooks: [{
        type: "command",
        command: `python3 ${shellQuote(guardPath)}`,
        timeout: 5,
      }],
    }],
  };
  if (runtimeHookCommand) {
    hooks.PostToolUse = [{
      matcher: "Read|Grep|Glob|Bash|Edit|Write",
      hooks: [{
        type: "command",
        command: runtimeHookCommand,
        timeout: Math.max(10, Math.floor(numberArg(args, "runtime-hook-timeout-seconds", 120))),
      }],
    }];
  }
  return JSON.stringify({
    hooks,
  });
}

function countToolCalls(events: unknown[]): number {
  let count = 0;
  for (const event of events) {
    const value = event as { type?: string; content?: unknown[]; message?: { content?: unknown[] } };
    if (["tool_use", "tool_call", "function_call"].includes(value.type ?? "")) count += 1;
    for (const item of [...(value.content ?? []), ...(value.message?.content ?? [])]) {
      const type = (item as { type?: string }).type;
      if (["tool_use", "tool_call", "function_call"].includes(type ?? "")) count += 1;
    }
  }
  return count;
}

interface ConcreteAction {
  type: "code_change" | "test" | "tool_call";
  ref: string;
  description: string;
}

function changedPathsFromPatch(patchText: string): string[] {
  return [...new Set([...patchText.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((match) => match[2]))];
}

function collectToolActions(events: unknown[]): ConcreteAction[] {
  const actions: ConcreteAction[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "tool_use" && typeof record.name === "string") {
      const input = record.input && typeof record.input === "object" ? record.input as Record<string, unknown> : {};
      const ref = [input.file_path, input.path, input.command, input.pattern, record.name]
        .find((item): item is string => typeof item === "string" && item.trim().length > 0) ?? record.name;
      const key = `${record.name}:${ref}`;
      if (!seen.has(key)) {
        seen.add(key);
        const isTest = typeof input.command === "string"
          && /(?:^|\s)(?:pytest|tox|npm test|pnpm test|yarn test|cargo test|go test|mvn test|gradle test)(?:\s|$)/i.test(input.command);
        actions.push({
          type: isTest ? "test" : "tool_call",
          ref,
          description: `${record.name} tool call explicitly linked to a cited team asset.`,
        });
      }
    }
    Object.values(record).forEach(visit);
  };
  events.forEach(visit);
  return actions;
}

async function gitPatch(workspace: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["diff", "--binary", "--no-ext-diff"], {
    cwd: workspace,
    maxBuffer: 30 * 1024 * 1024,
  });
  return stdout;
}

async function assertCleanWorkspace(workspace: string, expectedCommit: string): Promise<void> {
  const [{ stdout: head }, { stdout: status }] = await Promise.all([
    execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace }),
    execFileAsync("git", ["status", "--porcelain"], { cwd: workspace }),
  ]);
  if (head.trim() !== expectedCommit) {
    throw new Error(`workspace HEAD mismatch: ${head.trim()} != ${expectedCommit}`);
  }
  if (status.trim()) {
    throw new Error("workspace is not clean; use a fresh workspace root before retrying this task");
  }
}

async function restoreDedicatedWorkspace(workspace: string, expectedCommit: string): Promise<void> {
  await execFileAsync("git", ["reset", "--hard", expectedCommit], { cwd: workspace });
  await execFileAsync("git", ["clean", "-fd"], { cwd: workspace });
  await assertCleanWorkspace(workspace, expectedCommit);
}

function taskContext(
  task: EvalTask,
  teamId: string,
  budget: number,
  maxAssets: number,
  paths: string[],
  oracleAssetIds?: string[],
  excludedAssetIds?: string[],
): CodingTaskContext {
  const signals = extractTaskSignals(task.problem_statement);
  return {
    taskId: task.instance_id,
    teamId,
    query: task.problem_statement,
    repository: task.repo,
    version: task.version ?? undefined,
    baseCommit: task.base_commit,
    createdAt: task.created_at ?? undefined,
    paths,
    taskType: signals.taskType,
    symbols: signals.symbols,
    errors: signals.errors,
    tokenBudget: budget,
    maxAssets,
    oracleAssetIds,
    excludedAssetIds,
  };
}

function readSourceEligibilityIndex(file?: string): Map<string, Set<string>> | undefined {
  if (!file) return undefined;
  const manifest = JSON.parse(readFileSync(path.resolve(file), "utf8")) as SourceEligibilityManifest;
  const entries = manifest.sources?.trajectories?.selected_source_eligibility;
  if (!entries || typeof entries !== "object") {
    throw new Error(`source eligibility manifest has no selected_source_eligibility map: ${file}`);
  }
  return new Map(Object.entries(entries).map(([sourceTaskId, targetTaskIds]) => [
    sourceTaskId,
    new Set(Array.isArray(targetTaskIds) ? targetTaskIds.map(String) : []),
  ]));
}

function sourceTaskId(source: AssetSourceEntity): string | undefined {
  const match = /^trajectory:([^#]+)(?:#.*)?$/.exec(source.source_uri.trim());
  return match?.[1];
}

function createTimeRespectingSourceGate(
  workspaceRoot: string,
  mode: Mode,
  eligibilityIndex?: Map<string, Set<string>>,
) {
  const cache = new Map<string, boolean>();
  return async (source: AssetSourceEntity, task: CodingTaskContext): Promise<boolean> => {
    if (!sourcePredatesTask(source, task)) return false;
    if (!sourceRequiresCommitAncestry(source, task)) return true;
    if (eligibilityIndex) {
      const sourceId = sourceTaskId(source);
      return sourceId ? eligibilityIndex.get(sourceId)?.has(task.taskId) === true : false;
    }
    const targetCommit = task.baseCommit?.trim();
    const sourceCommit = source.observed_version?.trim();
    if (!targetCommit || !sourceCommit || !/^[0-9a-f]{40}$/i.test(sourceCommit)) return false;
    const cacheKey = `${task.repository ?? ""}:${sourceCommit}:${targetCommit}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const workspace = path.join(workspaceRoot, mode, safeId(task.taskId));
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", sourceCommit, targetCommit], { cwd: workspace });
      cache.set(cacheKey, true);
      return true;
    } catch {
      cache.set(cacheKey, false);
      return false;
    }
  };
}

async function buildPackage(
  service: TeamAssetContextService,
  task: EvalTask,
  teamId: string,
  mode: Mode,
  budget: number,
  maxAssets: number,
  paths: string[],
  evalRunId: string,
  ablateAsset?: string,
  oracleAssignment?: OracleAssetAssignment,
  ablationAssignment?: AblationAssignment,
): Promise<AssetContextPackage> {
  if (mode === "no_assets" || mode === "routing_only" || mode === "runtime_context") {
    return emptyPackage(task.instance_id, budget);
  }
  const fixedAssetIds = mode === "oracle"
    ? oracleAssignment?.assetIds
    : ablationAssignment?.selectedAssetIds;
  const excludedAssetIds = ablationAssignment ? [ablationAssignment.ablateAssetId] : undefined;
  if (mode === "oracle" && !fixedAssetIds) throw new Error(`missing oracle assignment for ${task.instance_id}`);
  if (mode === "ablation" && ablationAssignment) ablateAsset = ablationAssignment.ablateAssetId;
  const context = await service.buildForTask(
    taskContext(task, teamId, budget, maxAssets, paths, fixedAssetIds, excludedAssetIds),
    "topic4-eval-runner",
    mode === "full_context" || mode === "repository_full_context"
      ? "full"
      : mode === "qwen_top3" || mode === "qwen_top6"
        ? "ranked"
      : mode === "oracle" || ablationAssignment
        ? "oracle"
        : "minimal",
    evalRunId,
  );
  if (ablationAssignment) return context;
  if (mode !== "ablation" || context.selected.length === 0) return context;
  const removedId = ablateAsset ?? context.selected[0].assetId;
  context.selected = context.selected.filter((item) => item.assetId !== removedId);
  context.markdown = renderCodeBuddyContext(context.selected, "minimal");
  context.estimatedTokens = context.markdown ? estimateTokens(context.markdown) : 0;
  context.rejected.push({ assetId: removedId, reasons: ["ablation"] });
  return context;
}

async function runCodeBuddy(
  task: EvalTask,
  workspace: string,
  mode: Mode,
  context: AssetContextPackage,
  repositoryPaths: string[],
  taskOutput: string,
  evalRunId: string,
  args: Args,
  attempt: number,
): Promise<{ events: unknown[]; result: CodeBuddyResult; raw: string; runtimeContext?: AssetContextPackage }> {
  const model = stringArg(args, "model", "custom-local:deepseek-v4-flash");
  const focusPaths = [...new Set([
    ...context.selected.flatMap((item) => item.applicability.paths ?? []),
    ...repositoryPaths,
  ])].slice(0, 3);
  const prompt = [
    "Solve the following repository issue. Make the smallest correct code change and run relevant tests.",
    "Diagnose only from the task, supplied assets, and current checkout. Do not use web/network access, git history, later commits, installed-package source, or gold patches.",
    repositoryFocusInstruction(focusPaths),
    "Start with one focused reproduction or test, inspect only directly relevant source, and stop broadening once the root cause is confirmed. Make an edit within 12 exploratory tool calls.",
    "If local tests are blocked by missing generated metadata or dependencies, spend at most 3 commands diagnosing the environment; then reason from current code, make the focused patch, and run the closest available test.",
    "Do not run pip, npm, pnpm, yarn, conda, apt, brew, or any dependency installer. Treat missing dependencies as a blocked test environment.",
    "Do not create debug wrappers, edit generated environment files, search the web, or scan documentation unless the task explicitly requires local documentation.",
    "When changing a shared helper, inspect its direct callers and preserve relevant sibling modes; a focused regression should cover each affected public variant.",
    "Never temporarily revert the working fix in the task checkout. Prove a regression before editing or in a disposable copy, not by overwriting the final patch.",
    "A test against a globally installed package is not validation. Tests and reproductions must import the current checkout.",
    "Do not change existing test expectations to hide failures. Adding one focused regression test is allowed; do not add docs or changelog unless requested.",
    "Before stopping, inspect git diff, run git diff --check, and confirm the production-code fix is still present unless the task genuinely requires tests only.",
    "If a supplied team asset changes a concrete decision, cite it as [asset:ID] in the final response. Never cite background-only assets.",
    "",
    task.problem_statement,
  ].join("\n");
  let runtimeContextPath: string | undefined;
  let runtimeConfigPath: string | undefined;
  let runtimeConfig: RuntimeAssetHookConfig | undefined;
  if (mode === "runtime_context") {
    runtimeContextPath = path.join(taskOutput, `attempt-${attempt}-runtime-context.json`);
    runtimeConfigPath = path.join(taskOutput, `attempt-${attempt}-runtime-hook-config.json`);
    const runtimeEmbeddingProvider = stringArg(args, "runtime-embedding-provider", "none");
    const runtimeEmbeddingArgs: Args = { "embedding-provider": runtimeEmbeddingProvider };
    for (const name of ["embedding-model", "embedding-cache-dir"]) {
      const value = args[`runtime-${name}`];
      if (typeof value === "string") runtimeEmbeddingArgs[name] = value;
    }
    runtimeConfig = {
      version: 1,
      dbPath: path.resolve(stringArg(args, "db")),
      teamId: stringArg(args, "team-id"),
      workspace,
      evalRunId,
      attempt,
      task: {
        instanceId: task.instance_id,
        repository: task.repo,
        baseCommit: task.base_commit,
        problemStatement: task.problem_statement,
        version: task.version ?? null,
        createdAt: task.created_at ?? null,
      },
      tokenBudget: Math.max(1, numberArg(args, "runtime-token-budget", 640)),
      maxAssets: Math.max(1, Math.floor(numberArg(args, "runtime-max-assets", 1))),
      maxRetrievalAttempts: Math.max(1, Math.floor(numberArg(args, "runtime-retrieval-attempts", 2))),
      postInjectionActionThreshold: Math.max(1, Math.floor(numberArg(args, "runtime-action-threshold", 8))),
      statePath: path.join(taskOutput, `attempt-${attempt}-runtime-hook-state.json`),
      contextPath: runtimeContextPath,
      auditPath: path.join(taskOutput, `attempt-${attempt}-runtime-hook-audit.jsonl`),
      embeddingArgs: runtimeEmbeddingArgs,
    };
    writeFileSync(runtimeConfigPath, `${JSON.stringify(runtimeConfig, null, 2)}\n`);
  }
  const runtimeHookTimeout = Math.max(10, Math.floor(numberArg(args, "runtime-hook-timeout-seconds", 120)));
  const runtimeHookServer = runtimeConfig
    ? await startRuntimeHookServer(runtimeConfig, runtimeHookTimeout)
    : undefined;
  const cliArgs = [
    "-p",
    "--output-format", "stream-json",
    "--model", model,
    "--max-turns", String(Math.max(1, numberArg(args, "max-turns", 40))),
    "--permission-mode", "bypassPermissions",
    // CodeBuddy 2.132.0 accepts --disallowedTools but still exposes and executes
    // those tools. A positive allowlist is therefore the enforceable boundary.
    "--tools", BENCHMARK_TOOL_ALLOWLIST,
    "--settings", benchmarkSettings(args, runtimeHookServer?.command),
    "--no-session-persistence",
    "--session-id", evaluationSessionId(evalRunId, task.instance_id, mode, attempt),
  ];
  const inputPrompt = context.markdown
    ? `${context.markdown}\n\n${prompt}`
    : prompt;
  let execution;
  try {
    execution = await runStreamingCommand("codebuddy", cliArgs, {
      cwd: workspace,
      input: inputPrompt,
      timeoutMs: Math.max(60_000, numberArg(args, "timeout-ms", 30 * 60_000)),
      maxBufferBytes: 50 * 1024 * 1024,
      terminalLine: (line) => {
        try {
          return (JSON.parse(line) as { type?: string }).type === "result";
        } catch {
          return false;
        }
      },
      env: {
        ...process.env,
        CODEBUDDY_DISABLE_AUTO_MEMORY: "1",
        CODEBUDDY_MEMORY_EXTRACTION_DISABLED: "1",
        TOPIC4_EVAL_MODE: mode,
      },
    });
  } finally {
    await runtimeHookServer?.close();
  }
  const { stdout } = execution;
  const events = stdout.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line) as unknown;
    } catch (error) {
      throw new Error(`invalid CodeBuddy stream-json event at line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const result = events.find((event) => (event as { type?: string }).type === "result") as CodeBuddyResult | undefined;
  if (!result) {
    throw new Error(execution.timedOut
      ? "CodeBuddy timed out without a result event"
      : `CodeBuddy output has no result event (exit=${execution.exitCode ?? execution.signal ?? "unknown"}): ${execution.stderr.slice(0, 500)}`);
  }
  const runtimeContext = runtimeContextPath && existsSync(runtimeContextPath)
    ? JSON.parse(readFileSync(runtimeContextPath, "utf8")) as AssetContextPackage
    : undefined;
  return { events, result, raw: stdout, runtimeContext };
}

async function runCodeBuddyWithRetry(
  task: EvalTask,
  workspace: string,
  mode: Mode,
  context: AssetContextPackage,
  repositoryPaths: string[],
  taskOutput: string,
  args: Args,
  evalRunId: string,
): Promise<{
  events: unknown[];
  result: CodeBuddyResult;
  raw: string;
  resultKind: ResultKind;
  attempts: number;
  runtimeContext?: AssetContextPackage;
}> {
  const maxAttempts = Math.max(1, Math.floor(numberArg(args, "provider-attempts", 3)));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) await restoreDedicatedWorkspace(workspace, task.base_commit);
    try {
      const response = await runCodeBuddy(
        task,
        workspace,
        mode,
        context,
        repositoryPaths,
        taskOutput,
        evalRunId,
        args,
        attempt,
      );
      writeFileSync(path.join(taskOutput, `attempt-${attempt}-codebuddy.ndjson`), response.raw);
      const classification = classifyCodeBuddyResult(response.result);
      writeFileSync(path.join(taskOutput, `attempt-${attempt}-classification.json`), `${JSON.stringify({
        kind: classification.kind,
        message: classification.message,
      }, null, 2)}\n`);
      if (classification.kind === "fatal_provider") {
        throw new EvalInfrastructureError(classification.message || "fatal provider error", true, attempt);
      }
      if (classification.kind === "transient_infrastructure") {
        if (attempt === maxAttempts) {
          throw new EvalInfrastructureError(classification.message || "provider retry limit reached", false, attempt);
        }
        await sleep(Math.min(30_000, 2_000 * 2 ** (attempt - 1)));
        continue;
      }
      return { ...response, resultKind: classification.kind, attempts: attempt };
    } catch (error) {
      if (error instanceof EvalInfrastructureError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      writeFileSync(path.join(taskOutput, `attempt-${attempt}-exception.txt`), `${message}\n`);
      const transient = isTransientInfrastructureMessage(message);
      if (!transient || attempt === maxAttempts) {
        throw new EvalInfrastructureError(message, false, attempt);
      }
      await sleep(Math.min(30_000, 2_000 * 2 ** (attempt - 1)));
    }
  }
  throw new EvalInfrastructureError("provider retry loop ended unexpectedly", false, maxAttempts);
}

async function run(args: Args): Promise<void> {
  const dbPath = path.resolve(stringArg(args, "db"));
  const tasksFile = path.resolve(stringArg(args, "tasks"));
  const workspaceRoot = path.resolve(stringArg(args, "workspace-root"));
  const outputRoot = path.resolve(stringArg(args, "output-dir"));
  const teamId = stringArg(args, "team-id");
  const mode = stringArg(args, "mode") as Mode;
  if (!["no_assets", "routing_only", "repository_full_context", "full_context", "minimal_context", "qwen_top3", "qwen_top6", "runtime_context", "ablation", "oracle"].includes(mode)) {
    throw new Error(`unsupported mode: ${mode}`);
  }
  const tasks = readJsonl<EvalTask>(tasksFile).slice(0, Math.max(1, numberArg(args, "limit", Number.MAX_SAFE_INTEGER)));
  const oracleAssignments = mode === "oracle"
    ? indexOracleAssignments(readJsonl<unknown>(path.resolve(stringArg(args, "oracle-labels"))))
    : new Map<string, OracleAssetAssignment>();
  const ablationAssignments = mode === "ablation" && typeof args["ablation-plan"] === "string"
    ? readAblationAssignments(
      path.resolve(args["ablation-plan"]),
      typeof args["ablate-asset"] === "string" ? args["ablate-asset"] : undefined,
    )
    : new Map<string, AblationAssignment>();
  const modeOutput = path.join(outputRoot, mode);
  mkdirSync(modeOutput, { recursive: true });
  const providerAudit = auditDirectProvider(args);
  writeFileSync(path.join(modeOutput, "provider-audit.json"), `${JSON.stringify(providerAudit, null, 2)}\n`);
  const resultsFile = path.join(modeOutput, "results.jsonl");
  const predictionsFile = path.join(modeOutput, "predictions.jsonl");
  const resume = args.resume === true || args.resume === "true";
  if (!resume && (existsSync(resultsFile) || existsSync(predictionsFile))) {
    throw new Error(`output already exists for ${mode}; pass --resume or use a new output directory`);
  }
  const store = new SqliteMetadataStore(dbPath);
  store.init();
  const embedding = ["no_assets", "routing_only", "repository_full_context", "runtime_context"].includes(mode)
    ? undefined
    : await createCliEmbedding(args);
  const reranker = createAssetReranker(args, providerAudit, mode);
  const relevanceRanker = createRelevanceRanker(args, mode);
  const eligibilityIndex = readSourceEligibilityIndex(
    typeof args["source-eligibility-manifest"] === "string"
      ? args["source-eligibility-manifest"]
      : undefined,
  );
  const ranker = typeof args["ranker-model"] === "string"
    ? new LinearAssetRanker(parseLinearRankerModel(JSON.parse(readFileSync(path.resolve(args["ranker-model"]), "utf8"))))
    : undefined;
  const service = new TeamAssetContextService(store, {
    embedding,
    includeAllCurrentProject: mode === "repository_full_context",
    relevanceRanker,
    relevanceRankerTopN: Math.max(1, Math.floor(numberArg(args, "relevance-reranker-top-n", 20))),
    relevanceRankerMinimumScore: Math.max(0, numberArg(args, "relevance-reranker-min-score", 0)),
    reranker,
    ranker,
    adaptiveBudget: booleanArg(args, "adaptive-budget", true),
    rerankerCandidateLimit: Math.max(1, Math.floor(numberArg(args, "asset-reranker-candidates", 20))),
    canUseAssetSource: createTimeRespectingSourceGate(workspaceRoot, mode, eligibilityIndex),
    candidateGate: mode === "repository_full_context"
      ? (candidate) => candidate.retrievalPool === "current_project"
        ? []
        : ["repository_full_context_current_project_only"]
      : undefined,
  });
  const rows = resume && existsSync(resultsFile)
    ? readJsonl<Record<string, unknown>>(resultsFile)
    : [];
  const predictions = resume && existsSync(predictionsFile)
    ? readJsonl<Record<string, unknown>>(predictionsFile)
    : [];
  const completedTaskIds = new Set(rows
    .filter((row) => ["pending_official_validation", "completed"].includes(String(row.status)))
    .map((row) => row.instance_id)
    .filter((value): value is string => typeof value === "string"));
  const pendingTasks = tasks.filter((task) => !completedTaskIds.has(task.instance_id));
  const concurrency = Math.min(tasks.length, Math.max(1, Math.floor(numberArg(args, "concurrency", 1))));
  const contextOnly = booleanArg(args, "context-only");
  let cursor = 0;
  let fatalProviderError: string | undefined;

  const processTask = async (task: EvalTask): Promise<void> => {
    const started = Date.now();
    const workspace = path.join(workspaceRoot, mode, safeId(task.instance_id));
    const taskOutput = path.join(modeOutput, safeId(task.instance_id));
    mkdirSync(taskOutput, { recursive: true });
    const evalRun = store.createAssetEvalRun({
      task_id: task.instance_id,
      mode,
      metadata_json: JSON.stringify({ model: providerAudit.modelArgument, provider: providerAudit, workspace }),
    });
    try {
      if (fatalProviderError) throw new EvalInfrastructureError(fatalProviderError, true, 0);
      const workspaceAvailable = existsSync(path.join(workspace, ".git"));
      if (!contextOnly) {
        if (!workspaceAvailable) {
          throw new Error(`dedicated clean workspace missing: ${workspace}`);
        }
        await assertCleanWorkspace(workspace, task.base_commit);
      }
      const pathInference = mode === "no_assets" || mode === "runtime_context"
        ? emptyPathInference()
        : workspaceAvailable
          ? await inferRepositoryPathEvidence(workspace, task.problem_statement)
          : {
            paths: extractTaskSignals(task.problem_statement).paths,
            promptPaths: extractTaskSignals(task.problem_statement).paths.slice(0, 3),
            candidates: [],
          };
      const repositoryPaths = pathInference.paths;
      // Repository path inference remains retrieval evidence, but it is not
      // injected into asset modes. The Dev10 routing-only diagnostic showed
      // that guessed paths anchor the agent and can lower task success.
      const promptPaths = mode === "routing_only" ? pathInference.promptPaths : [];
      let context = await buildPackage(
        service,
        task,
        teamId,
        mode,
        Math.max(1, numberArg(args, "token-budget", 400)),
        Math.max(1, numberArg(args, "max-assets", 2)),
        repositoryPaths,
        evalRun.eval_run_id,
        typeof args["ablate-asset"] === "string" ? args["ablate-asset"] : undefined,
        oracleAssignments.get(task.instance_id),
        ablationAssignments.get(task.instance_id),
      );
      writeFileSync(path.join(taskOutput, "initial-context.json"), `${JSON.stringify(context, null, 2)}\n`);
      writeFileSync(path.join(taskOutput, "context.json"), `${JSON.stringify(context, null, 2)}\n`);
      if (contextOnly) {
        const inputTokens = context.rerankUsage?.inputTokens ?? 0;
        const outputTokens = context.rerankUsage?.outputTokens ?? 0;
        const durationMs = Date.now() - started;
        store.updateAssetEvalRun(evalRun.eval_run_id, {
          status: "completed",
          task_success: null,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          duration_ms: durationMs,
          result_ref: path.join(taskOutput, "context.json"),
          completed_at: new Date().toISOString(),
        });
        upsertByInstance(rows, {
          instance_id: task.instance_id,
          mode,
          eval_run_id: evalRun.eval_run_id,
          status: "context_only",
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          duration_ms: durationMs,
          inferred_paths: repositoryPaths,
          prompt_paths: promptPaths,
          path_candidates: pathInference.candidates,
          selected_assets: context.selected.map((item) => item.assetId),
          context_tokens: context.estimatedTokens,
          asset_context_tokens: context.estimatedTokens,
          routing_context_tokens: promptPaths.length ? estimateTokens(repositoryFocusInstruction(promptPaths)) : 0,
          added_context_tokens: context.estimatedTokens
            + (promptPaths.length ? estimateTokens(repositoryFocusInstruction(promptPaths)) : 0),
          reranker_usage: context.rerankUsage ?? null,
          reranker_error: context.rerankError ?? null,
          policy_decision: context.policyDecision ?? null,
          provider: {
            model: providerAudit.modelArgument,
            host: providerAudit.host,
            api_key_fingerprint: providerAudit.apiKeyFingerprint,
          },
        });
        writeFileSync(resultsFile, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        writeFileSync(predictionsFile, predictions.map((row) => JSON.stringify(row)).join("\n") + "\n");
        return;
      }
      if (context.selected.length) {
        await service.markInjected(context, "topic4-eval-runner", evalRun.eval_run_id);
      }
      const response = await runCodeBuddyWithRetry(
        task,
        workspace,
        mode,
        context,
        promptPaths,
        taskOutput,
        args,
        evalRun.eval_run_id,
      );
      context = response.runtimeContext ?? context;
      writeFileSync(path.join(taskOutput, "context.json"), `${JSON.stringify(context, null, 2)}\n`);
      writeFileSync(path.join(taskOutput, "codebuddy.ndjson"), response.raw);
      writeFileSync(path.join(taskOutput, "codebuddy.json"), `${JSON.stringify(response.events, null, 2)}\n`);
      const protocolAudit = auditCodingAgentProtocol(response.events);
      writeFileSync(path.join(taskOutput, "protocol-audit.json"), `${JSON.stringify(protocolAudit, null, 2)}\n`);
      if (!protocolAudit.passed) {
        writeFileSync(path.join(taskOutput, "rejected-model.patch"), await gitPatch(workspace));
        await restoreDedicatedWorkspace(workspace, task.base_commit);
        throw new EvalProtocolError(protocolAudit);
      }
      const patch = await gitPatch(workspace);
      writeFileSync(path.join(taskOutput, "model.patch"), patch);
      const injected = new Set(context.selected.map((item) => item.assetId));
      const citedIds = extractUsedAssetIds(response.result.result ?? "").filter((assetId) => injected.has(assetId));
      const changedPaths = changedPathsFromPatch(patch);
      const toolActions = collectToolActions(response.events);
      const usedActions = new Map<string, {
        action: ConcreteAction;
        attributionMethod: "explicit_citation" | "observed_action_match";
        matchedTerms?: string[];
      }>();
      for (const assetId of citedIds) {
        const item = context.selected.find((candidate) => candidate.assetId === assetId);
        const preferredTest = item?.kind === "test_strategy" ? toolActions.find((action) => action.type === "test") : undefined;
        const action = preferredTest
          ?? (changedPaths.length > 0 ? {
            type: "code_change" as const,
            ref: changedPaths.join(","),
            description: "Changed repository paths explicitly linked to a cited team asset.",
          } : toolActions[0]);
        if (action) usedActions.set(assetId, { action, attributionMethod: "explicit_citation" });
      }
      for (const observed of inferObservedAssetActions(context.selected, patch)) {
        if (!usedActions.has(observed.assetId)) {
          usedActions.set(observed.assetId, {
            action: observed.action,
            attributionMethod: observed.attributionMethod,
            matchedTerms: observed.matchedTerms,
          });
        }
      }
      const usedIds = [...usedActions.keys()];
      for (const assetId of usedIds) {
        const attribution = usedActions.get(assetId) as {
          action: ConcreteAction;
          attributionMethod: "explicit_citation" | "observed_action_match";
          matchedTerms?: string[];
        };
        const { action } = attribution;
        const event = store.appendAssetEvent({
          asset_id: assetId,
          task_id: task.instance_id,
          event_type: "used",
          actor_type: "agent",
          actor_id: "codebuddy",
          trace_id: evalRun.eval_run_id,
          detail_json: JSON.stringify({
            mode,
            eval_run_id: evalRun.eval_run_id,
            citation: attribution.attributionMethod === "explicit_citation" ? "final_response" : null,
            attribution_method: attribution.attributionMethod,
            matched_terms: attribution.matchedTerms ?? [],
            action,
          }),
        });
        store.createAssetActionLink({
          asset_id: assetId,
          task_id: task.instance_id,
          event_id: event.event_id,
          action_type: action.type,
          action_ref: action.ref,
          description: action.description,
          validation_status: "pending",
          metadata_json: JSON.stringify({
            mode,
            eval_run_id: evalRun.eval_run_id,
            attribution_method: attribution.attributionMethod,
            matched_terms: attribution.matchedTerms ?? [],
          }),
        });
      }
      const agentInputTokens = response.result.usage?.input_tokens ?? 0;
      const agentOutputTokens = response.result.usage?.output_tokens ?? 0;
      const rerankInputTokens = context.rerankUsage?.inputTokens ?? 0;
      const rerankOutputTokens = context.rerankUsage?.outputTokens ?? 0;
      const inputTokens = agentInputTokens + rerankInputTokens;
      const outputTokens = agentOutputTokens + rerankOutputTokens;
      const toolCalls = countToolCalls(response.events);
      const totalDurationMs = Date.now() - started;
      store.updateAssetEvalRun(evalRun.eval_run_id, {
        // The independent SWE-bench harness decides passed/failed later.
        status: "running",
        task_success: null,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        tool_calls: toolCalls,
        retries: response.attempts - 1,
        duration_ms: totalDurationMs,
        result_ref: path.join(taskOutput, "model.patch"),
        completed_at: new Date().toISOString(),
      });
      upsertByInstance(rows, {
        instance_id: task.instance_id,
        mode,
        eval_run_id: evalRun.eval_run_id,
        status: "pending_official_validation",
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        agent_tokens: {
          input: agentInputTokens,
          output: agentOutputTokens,
          total: agentInputTokens + agentOutputTokens,
        },
        reranker_usage: context.rerankUsage ?? null,
        reranker_error: context.rerankError ?? null,
        policy_decision: context.policyDecision ?? null,
        tool_calls: toolCalls,
        duration_ms: totalDurationMs,
        provider_attempts: response.attempts,
        agent_result_kind: response.resultKind,
        inferred_paths: repositoryPaths,
        prompt_paths: promptPaths,
        path_candidates: pathInference.candidates,
        selected_assets: context.selected.map((item) => item.assetId),
        cited_assets: citedIds,
        used_assets: usedIds,
        changed_paths: changedPaths,
        context_tokens: context.estimatedTokens,
        asset_context_tokens: context.estimatedTokens,
        routing_context_tokens: promptPaths.length ? estimateTokens(repositoryFocusInstruction(promptPaths)) : 0,
        added_context_tokens: context.estimatedTokens
          + (promptPaths.length ? estimateTokens(repositoryFocusInstruction(promptPaths)) : 0),
        provider: {
          model: providerAudit.modelArgument,
          host: providerAudit.host,
          api_key_fingerprint: providerAudit.apiKeyFingerprint,
        },
      });
      upsertByInstance(predictions, {
        instance_id: task.instance_id,
        model_name_or_path: `codebuddy-${providerAudit.customModelId}-${mode}`,
        model_patch: patch,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const infrastructure = error instanceof EvalInfrastructureError;
      const protocolViolation = error instanceof EvalProtocolError;
      if (infrastructure && error.fatal) fatalProviderError = message;
      store.updateAssetEvalRun(evalRun.eval_run_id, {
        status: "failed",
        // Runner/infrastructure failure is not evidence that the generated
        // patch failed the task. Only the independent harness may set this.
        task_success: null,
        duration_ms: Date.now() - started,
        result_ref: path.join(taskOutput, "error.txt"),
        completed_at: new Date().toISOString(),
      });
      writeFileSync(path.join(taskOutput, "error.txt"), `${message}\n`);
      upsertByInstance(rows, {
        instance_id: task.instance_id,
        mode,
        eval_run_id: evalRun.eval_run_id,
        status: protocolViolation ? "protocol_violation" : infrastructure ? "infrastructure_error" : "runner_failed",
        provider_attempts: infrastructure ? error.attempts : 0,
        provider: {
          model: providerAudit.modelArgument,
          host: providerAudit.host,
          api_key_fingerprint: providerAudit.apiKeyFingerprint,
        },
        error: message,
        protocol_audit: protocolViolation ? error.audit : null,
      });
      const predictionIndex = predictions.findIndex((row) => row.instance_id === task.instance_id);
      if (predictionIndex >= 0) predictions.splice(predictionIndex, 1);
    }
    writeFileSync(resultsFile, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    writeFileSync(predictionsFile, predictions.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (true) {
        if (fatalProviderError) return;
        const index = cursor;
        cursor += 1;
        if (index >= pendingTasks.length) return;
        await processTask(pendingTasks[index]);
      }
    }));
  } finally {
    await embedding?.close?.();
    store.close();
  }
  const failedRows = rows.filter((row) => ["infrastructure_error", "protocol_violation", "runner_failed"].includes(String(row.status)));
  if (failedRows.length > 0) {
    throw new Error(
      `${failedRows.length} task(s) were excluded from predictions because evaluation infrastructure failed; `
      + `inspect ${resultsFile} and resume after fixing the provider.`,
    );
  }
  process.stdout.write(`${JSON.stringify({
    mode,
    tasks: rows.length,
    resumed: completedTaskIds.size,
    processed: pendingTasks.length,
    concurrency,
    output: modeOutput,
  }, null, 2)}\n`);
}

function parseSuccessMap(file: string): Map<string, boolean> {
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const result = new Map<string, boolean>();
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (typeof row === "string") result.set(row, true);
      else if (row && typeof row === "object") {
        const value = row as Record<string, unknown>;
        if (typeof value.instance_id === "string") result.set(value.instance_id, value.resolved === true || value.task_success === true);
      }
    }
  } else if (raw && typeof raw === "object") {
    const value = raw as Record<string, unknown>;
    for (const id of Array.isArray(value.resolved_ids) ? value.resolved_ids : []) result.set(String(id), true);
    for (const id of Array.isArray(value.unresolved_ids) ? value.unresolved_ids : []) result.set(String(id), false);
    for (const id of Array.isArray(value.empty_patch_ids) ? value.empty_patch_ids : []) result.set(String(id), false);
    if (result.size === 0) {
      for (const [id, success] of Object.entries(value)) if (typeof success === "boolean") result.set(id, success);
    }
  }
  if (result.size === 0) throw new Error("validation result file contains no recognized task outcomes");
  return result;
}

async function importResults(args: Args): Promise<void> {
  const store = new SqliteMetadataStore(path.resolve(stringArg(args, "db")));
  store.init();
  try {
    const mode = stringArg(args, "mode") as Mode;
    const outcomes = parseSuccessMap(path.resolve(stringArg(args, "results")));
    const requestedRunId = typeof args["run-id"] === "string" ? args["run-id"] : undefined;
    const requestedBaselineRunId = typeof args["baseline-run-id"] === "string" ? args["baseline-run-id"] : undefined;
    const allowLegacyUnscopedEvents = booleanArg(args, "allow-legacy-unscoped-events");
    if (requestedRunId && outcomes.size !== 1) {
      throw new Error("--run-id requires a validation result containing exactly one task");
    }
    let updated = 0;
    for (const [taskId, success] of outcomes) {
      const runs = requestedRunId
        ? [await store.getAssetEvalRun(requestedRunId)].filter((item) => item != null)
        : (await store.listAssetEvalRuns({ task_id: taskId, mode }, { limit: 100, offset: 0 })).items;
      const run = runs.sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      if (!run) continue;
      if (run.task_id !== taskId || run.mode !== mode) {
        throw new Error(`evaluation run ${run.eval_run_id} does not match task ${taskId} in mode ${mode}`);
      }
      await store.updateAssetEvalRun(run.eval_run_id, {
        status: success ? "passed" : "failed",
        task_success: success,
        completed_at: new Date().toISOString(),
      });
      let taskEvents = (await store.listAssetEvents({ task_id: taskId }, { limit: 5000, offset: 0 })).items;
      let taskLinks = (await store.listAssetActionLinks({ task_id: taskId }, { limit: 5000, offset: 0 })).items;
      const hasScopedUse = taskEvents.some((event) => event.event_type === "used" && event.trace_id === run.eval_run_id);
      if (!hasScopedUse && run.result_ref && existsSync(run.result_ref)) {
        const contextFile = path.join(path.dirname(run.result_ref), "context.json");
        if (existsSync(contextFile)) {
          const context = JSON.parse(readFileSync(contextFile, "utf8")) as AssetContextPackage;
          const patch = readFileSync(run.result_ref, "utf8");
          for (const observed of inferObservedAssetActions(context.selected, patch)) {
            const event = store.appendAssetEvent({
              asset_id: observed.assetId,
              task_id: taskId,
              event_type: "used",
              actor_type: "validator",
              actor_id: "observed-action-matcher",
              trace_id: run.eval_run_id,
              detail_json: JSON.stringify({
                mode,
                eval_run_id: run.eval_run_id,
                attribution_method: observed.attributionMethod,
                matched_terms: observed.matchedTerms,
                action: observed.action,
              }),
            });
            const link = store.createAssetActionLink({
              asset_id: observed.assetId,
              task_id: taskId,
              event_id: event.event_id,
              action_type: observed.action.type,
              action_ref: observed.action.ref,
              description: observed.action.description,
              validation_status: "pending",
              metadata_json: JSON.stringify({
                mode,
                eval_run_id: run.eval_run_id,
                attribution_method: observed.attributionMethod,
                matched_terms: observed.matchedTerms,
              }),
            });
            taskEvents.push(event);
            taskLinks.push(link);
          }
        }
      }
      const exactUsedEvents = taskEvents.filter((event) => {
        if (event.event_type !== "used") return false;
        if (event.trace_id === run.eval_run_id) return true;
        try {
          return (JSON.parse(event.detail_json) as { eval_run_id?: string }).eval_run_id === run.eval_run_id;
        } catch {
          return false;
        }
      });
      const legacyUsedEvents = allowLegacyUnscopedEvents && exactUsedEvents.length === 0
        ? taskEvents.filter((event) => {
          if (event.event_type !== "used" || event.trace_id) return false;
          try {
            const detail = JSON.parse(event.detail_json) as { mode?: string; eval_run_id?: string };
            return detail.mode === mode && !detail.eval_run_id;
          } catch {
            return false;
          }
        })
        : [];
      let usedEvents = exactUsedEvents.length > 0 ? exactUsedEvents : legacyUsedEvents;
      if (exactUsedEvents.length === 0 && legacyUsedEvents.length > 0) {
        usedEvents = legacyUsedEvents.map((event) => store.appendAssetEvent({
          asset_id: event.asset_id,
          task_id: taskId,
          event_type: "used",
          actor_type: event.actor_type,
          actor_id: event.actor_id,
          trace_id: run.eval_run_id,
          relevance_score: event.relevance_score,
          selection_score: event.selection_score,
          token_cost: event.token_cost,
          detail_json: JSON.stringify({
            ...JSON.parse(event.detail_json) as Record<string, unknown>,
            eval_run_id: run.eval_run_id,
            migrated_from_event_id: event.event_id,
          }),
        }));
        for (const used of usedEvents) {
          for (const eventType of ["recalled", "selected", "injected"] as const) {
            const source = taskEvents.find((event) => event.asset_id === used.asset_id
              && event.event_type === eventType && !event.trace_id);
            if (!source) continue;
            store.appendAssetEvent({
              asset_id: source.asset_id,
              task_id: taskId,
              event_type: eventType,
              actor_type: source.actor_type,
              actor_id: source.actor_id,
              trace_id: run.eval_run_id,
              relevance_score: source.relevance_score,
              selection_score: source.selection_score,
              token_cost: source.token_cost,
              detail_json: JSON.stringify({
                ...JSON.parse(source.detail_json) as Record<string, unknown>,
                eval_run_id: run.eval_run_id,
                migrated_from_event_id: source.event_id,
              }),
            });
          }
        }
      }
      const usedAssetIds = new Set(usedEvents.map((event) => event.asset_id));
      const exactLinks = taskLinks.filter((link) => {
        if (!usedAssetIds.has(link.asset_id)) return false;
        try {
          const metadata = JSON.parse(link.metadata_json) as {
            mode?: string;
            eval_run_id?: string;
            evaluator?: string;
          };
          return metadata.mode === mode
            && metadata.eval_run_id === run.eval_run_id
            && metadata.evaluator !== "swe-bench";
        } catch {
          return false;
        }
      });
      const legacyLinks = allowLegacyUnscopedEvents && exactLinks.length === 0 && legacyUsedEvents.length > 0
        ? taskLinks.filter((link) => {
          if (!usedAssetIds.has(link.asset_id)) return false;
          try {
            const metadata = JSON.parse(link.metadata_json) as {
              mode?: string;
              eval_run_id?: string;
              evaluator?: string;
            };
            return metadata.mode === mode && !metadata.eval_run_id && metadata.evaluator !== "swe-bench";
          } catch {
            return false;
          }
        })
        : [];
      const links = exactLinks.length > 0
        ? exactLinks
        : legacyLinks.map((link) => store.createAssetActionLink({
          asset_id: link.asset_id,
          task_id: taskId,
          event_id: usedEvents.find((event) => event.asset_id === link.asset_id)?.event_id ?? null,
          action_type: link.action_type,
          action_ref: link.action_ref,
          description: link.description,
          evidence_ref: link.evidence_ref,
          validation_status: link.validation_status,
          metadata_json: JSON.stringify({
            ...JSON.parse(link.metadata_json) as Record<string, unknown>,
            eval_run_id: run.eval_run_id,
            migrated_from_link_id: link.link_id,
          }),
        }));
      const validatedAssetIds = new Set<string>();
      for (const link of links) {
        const hasOfficialLink = taskLinks.some((candidate) => {
          if (candidate.asset_id !== link.asset_id) return false;
          try {
            const metadata = JSON.parse(candidate.metadata_json) as { evaluator?: string; eval_run_id?: string };
            return metadata.evaluator === "swe-bench" && metadata.eval_run_id === run.eval_run_id;
          } catch {
            return false;
          }
        });
        if (!hasOfficialLink) {
          await store.createAssetActionLink({
            asset_id: link.asset_id,
            task_id: taskId,
            action_type: "test",
            action_ref: stringArg(args, "results"),
            description: "Official SWE-bench validation result for the generated patch.",
            evidence_ref: `${taskId}:${success ? "resolved" : "unresolved"}`,
            validation_status: success ? "passed" : "failed",
            metadata_json: JSON.stringify({ mode, evaluator: "swe-bench", eval_run_id: run.eval_run_id }),
          });
        }
        if (success) {
          validatedAssetIds.add(link.asset_id);
          const alreadyValidated = taskEvents.some((event) => event.asset_id === link.asset_id
            && event.event_type === "validated" && event.trace_id === run.eval_run_id);
          if (!alreadyValidated) {
            await store.appendAssetEvent({
              asset_id: link.asset_id,
              task_id: taskId,
              event_type: "validated",
              actor_type: "validator",
              actor_id: "swe-bench",
              trace_id: run.eval_run_id,
              detail_json: JSON.stringify({ mode, eval_run_id: run.eval_run_id, task_success: true }),
            });
          }
        }
      }
      const baselineRuns = requestedBaselineRunId
        ? [await store.getAssetEvalRun(requestedBaselineRunId)].filter((item) => item != null)
        : (await store.listAssetEvalRuns({ task_id: taskId, mode: "no_assets" }, { limit: 100, offset: 0 })).items;
      const baseline = baselineRuns.sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      if (baseline && (baseline.task_id !== taskId || baseline.mode !== "no_assets")) {
        throw new Error(`baseline run ${baseline.eval_run_id} does not match task ${taskId} in no_assets mode`);
      }
      if (success && baseline?.task_success === false && mode !== "no_assets") {
        for (const used of usedEvents) {
          if (!validatedAssetIds.has(used.asset_id)) continue;
          const alreadyContributed = taskEvents.some((event) => event.asset_id === used.asset_id
            && event.event_type === "contributed" && event.trace_id === run.eval_run_id);
          if (!alreadyContributed) {
            await store.appendAssetEvent({
              asset_id: used.asset_id,
              task_id: taskId,
              event_type: "contributed",
              actor_type: "validator",
              actor_id: "counterfactual-evaluator",
              trace_id: run.eval_run_id,
              detail_json: JSON.stringify({
                mode,
                baseline_run_id: baseline.eval_run_id,
                evaluated_run_id: run.eval_run_id,
                baseline_success: false,
                evaluated_success: true,
              }),
            });
          }
        }
        await store.updateAssetEvalRun(run.eval_run_id, {
          baseline_run_id: baseline.eval_run_id,
          delta_json: JSON.stringify({
            task_success: 1,
            total_tokens: run.total_tokens - baseline.total_tokens,
            tool_calls: run.tool_calls - baseline.tool_calls,
            duration_ms: (run.duration_ms ?? 0) - (baseline.duration_ms ?? 0),
          }),
        });
      }
      updated += 1;
    }
    process.stdout.write(`${JSON.stringify({ mode, outcomes: outcomes.size, updated }, null, 2)}\n`);
  } finally {
    store.close();
  }
}

async function summary(args: Args): Promise<void> {
  const store = new SqliteMetadataStore(path.resolve(stringArg(args, "db")));
  store.init();
  try {
    const rows = (await store.listAssetEvalRuns({}, { limit: 10000, offset: 0 })).items;
    const modes = [...new Set(rows.map((row) => row.mode))];
    const report = modes.map((mode) => {
      const runs = rows.filter((row) => row.mode === mode);
      const validated = runs.filter((row) => row.task_success != null);
      const successful = validated.filter((row) => row.task_success === true);
      return {
        mode,
        runs: runs.length,
        validated: validated.length,
        success_rate: validated.length ? successful.length / validated.length : null,
        total_tokens: runs.reduce((sum, row) => sum + row.total_tokens, 0),
        average_tokens: runs.length ? runs.reduce((sum, row) => sum + row.total_tokens, 0) / runs.length : 0,
        average_tool_calls: runs.length ? runs.reduce((sum, row) => sum + row.tool_calls, 0) / runs.length : 0,
        average_duration_ms: runs.length ? runs.reduce((sum, row) => sum + (row.duration_ms ?? 0), 0) / runs.length : 0,
      };
    });
    process.stdout.write(`${JSON.stringify({ generated_at: new Date().toISOString(), modes: report }, null, 2)}\n`);
  } finally {
    store.close();
  }
}

function usage(): void {
  process.stdout.write(`Topic 4 CodeBuddy evaluator\n\n`);
  process.stdout.write(`  run     --db DB --tasks JSONL --workspace-root DIR --output-dir DIR --team-id TEAM --mode MODE [--adaptive-budget true --ranker-model MODEL.json --oracle-labels LABELS.jsonl --ablation-plan PLAN.jsonl]\n`);
  process.stdout.write(`  import  --db DB --results OUTCOMES.json --mode MODE [--run-id ID] [--baseline-run-id ID] [--allow-legacy-unscoped-events]\n`);
  process.stdout.write(`  summary --db DB\n`);
}

async function main(): Promise<void> {
  const { command, args } = parseCli(process.argv.slice(2));
  if (command === "run") await run(args);
  else if (command === "import") await importResults(args);
  else if (command === "summary") await summary(args);
  else usage();
}

main().catch((error: unknown) => {
  process.stderr.write(`topic4-eval: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
