#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import type { AssetSourceEntity } from "../../src/metadata/types.js";
import { sourcePredatesTask, sourceRequiresCommitAncestry } from "../../src/team-assets/provenance.js";
import {
  runtimeEvidenceGate,
  runtimeMinimalGateReasons,
} from "../../src/team-assets/runtime-evidence-gate.js";
import { TeamAssetContextService } from "../../src/team-assets/service.js";
import { coveredRegressionVariant } from "../../src/team-assets/regression-intersection.js";
import { extractTaskSignals } from "../../src/team-assets/task-signals.js";
import type { AssetContextPackage, CodingTaskContext } from "../../src/team-assets/types.js";
import { createCliEmbedding, type CliEmbeddingArgs } from "./embedding.js";
import {
  buildRuntimeRetrievalQuery,
  createRuntimeHookState,
  extractRuntimeEvidence,
  mergeRuntimeEvidence,
  runtimeEvidenceFingerprint,
  shouldAttemptRuntimeRetrieval,
  type PostToolUseInput,
  type RuntimeHookState,
} from "./runtime-hook-core.js";

const execFileAsync = promisify(execFile);

interface RuntimeHookTask {
  instanceId: string;
  repository: string;
  baseCommit: string;
  problemStatement: string;
  version?: string | null;
  createdAt?: string | null;
}

export interface RuntimeAssetHookConfig {
  version: 1;
  dbPath: string;
  teamId: string;
  workspace: string;
  evalRunId: string;
  attempt: number;
  task: RuntimeHookTask;
  tokenBudget: number;
  maxAssets: number;
  maxRetrievalAttempts: number;
  postInjectionActionThreshold?: number;
  statePath: string;
  contextPath: string;
  auditPath: string;
  /** Optional local-only embedding configuration. Keyword retrieval is the default. */
  embeddingArgs?: CliEmbeddingArgs;
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { body += chunk; });
    process.stdin.on("end", () => resolve(body));
    process.stdin.on("error", reject);
  });
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
}

function appendAudit(config: RuntimeAssetHookConfig, detail: Record<string, unknown>): void {
  mkdirSync(path.dirname(config.auditPath), { recursive: true });
  appendFileSync(config.auditPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    task_id: config.task.instanceId,
    eval_run_id: config.evalRunId,
    attempt: config.attempt,
    ...detail,
  })}\n`);
}

function loadState(config: RuntimeAssetHookConfig): RuntimeHookState {
  if (!existsSync(config.statePath)) return createRuntimeHookState(config.task.instanceId);
  try {
    const state = JSON.parse(readFileSync(config.statePath, "utf8")) as RuntimeHookState;
    return state.version === 1 && state.taskId === config.task.instanceId
      ? { ...state, attemptedPhases: state.attemptedPhases ?? [] }
      : createRuntimeHookState(config.task.instanceId);
  } catch {
    return createRuntimeHookState(config.task.instanceId);
  }
}

function noContextOutput(): Record<string, unknown> {
  return { continue: true, suppressOutput: true };
}

function contextOutput(context: AssetContextPackage): Record<string, unknown> {
  return {
    continue: true,
    suppressOutput: true,
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: [
        "A time-eligible team asset was selected only after observing the current repository. Verify it against the checkout before use; cite it only if it changes a concrete action.",
        context.markdown,
      ].join("\n"),
    },
  };
}

function additionalContextOutput(text: string): Record<string, unknown> {
  return {
    continue: true,
    suppressOutput: true,
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: text,
    },
  };
}

function runtimeTaskContext(config: RuntimeAssetHookConfig, state: RuntimeHookState): CodingTaskContext {
  const query = buildRuntimeRetrievalQuery(config.task.problemStatement, state);
  const signals = extractTaskSignals(query);
  return {
    taskId: config.task.instanceId,
    teamId: config.teamId,
    query,
    repository: config.task.repository,
    baseCommit: config.task.baseCommit,
    version: config.task.version ?? undefined,
    createdAt: config.task.createdAt ?? undefined,
    paths: state.observedPaths,
    taskType: signals.taskType,
    symbols: state.observedSymbols,
    errors: state.observedErrors,
    contextPhase: "runtime",
    tokenBudget: config.tokenBudget,
    maxAssets: config.maxAssets,
  };
}

function createSourceGate(workspace: string) {
  const cache = new Map<string, boolean>();
  return async (source: AssetSourceEntity, task: CodingTaskContext): Promise<boolean> => {
    if (!sourcePredatesTask(source, task)) return false;
    if (!sourceRequiresCommitAncestry(source, task)) return true;
    const sourceCommit = source.observed_version?.trim();
    const targetCommit = task.baseCommit?.trim();
    if (!sourceCommit || !targetCommit || !/^[0-9a-f]{40}$/i.test(sourceCommit)) return false;
    const key = `${sourceCommit}:${targetCommit}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", sourceCommit, targetCommit], { cwd: workspace });
      cache.set(key, true);
      return true;
    } catch {
      cache.set(key, false);
      return false;
    }
  };
}

export async function runRuntimeAssetHook(
  config: RuntimeAssetHookConfig,
  input: PostToolUseInput,
): Promise<Record<string, unknown>> {
  const startedAt = performance.now();
  const audit = (detail: Record<string, unknown>): void => appendAudit(config, {
    hook_duration_ms: Math.round((performance.now() - startedAt) * 1_000) / 1_000,
    ...detail,
  });
  if (input.hook_event_name !== "PostToolUse") return noContextOutput();
  if (path.resolve(input.cwd ?? config.workspace) !== path.resolve(config.workspace)) {
    audit({ decision: "skip", reason: "workspace_mismatch", observed_cwd: input.cwd });
    return noContextOutput();
  }

  const evidence = extractRuntimeEvidence(input, config.workspace);
  let state = mergeRuntimeEvidence(loadState(config), evidence);
  if (
    state.injectedAssetIds.length > 0
    && !state.actionReminderSent
    && state.injectedAtInvocation !== undefined
    && state.invocations - state.injectedAtInvocation >= (config.postInjectionActionThreshold ?? 8)
    && existsSync(config.contextPath)
  ) {
    const { stdout: diff } = await execFileAsync("git", ["diff", "--unified=0"], { cwd: config.workspace });
    if (!diff.trim()) {
      const context = JSON.parse(readFileSync(config.contextPath, "utf8")) as AssetContextPackage;
      const requirements = context.selected.flatMap((item) => (
        item.regressionIntersection
          ? item.regressionIntersection.variants.map((variant) => ({
            intersection: item.regressionIntersection!,
            variant,
          }))
          : []
      ));
      state = { ...state, actionReminderSent: true, updatedAt: new Date().toISOString() };
      writeJsonAtomic(config.statePath, state);
      audit({
        decision: "action_reminder",
        reason: "post_injection_exploration_budget_exhausted",
        tool_name: evidence.toolName,
        invocations_after_injection: state.invocations - state.injectedAtInvocation,
        required_calls: requirements.map((item) => item.variant.call),
      });
      return additionalContextOutput([
        "Stop broadening: the team asset was injected but the checkout still has no diff.",
        "Run the required one-factor cross call now, then make the smallest production edit and add direct fallback assertions before further exploration.",
        ...requirements.map((item) => `Required cross call: ${item.variant.call}`),
        ...requirements.flatMap((item) => item.intersection.ownershipInvariant ? [
          `Assert result.${item.intersection.ownershipInvariant.metadataField} equals ${item.intersection.ownershipInvariant.fallback}.`,
          `Also assert one result.<member-or-coordinate>.${item.intersection.ownershipInvariant.metadataField} equals ${item.intersection.ownershipInvariant.fallback}; reject metadata inherited from non-owner inputs.`,
        ] : []),
      ].join("\n"));
    }
  }
  if (
    state.injectedAssetIds.length > 0
    && !state.contractReminderSent
    && ["Edit", "Write", "Bash"].includes(evidence.toolName)
    && existsSync(config.contextPath)
  ) {
    const context = JSON.parse(readFileSync(config.contextPath, "utf8")) as AssetContextPackage;
    const requirements = context.selected.flatMap((item) => (
      item.regressionIntersection
        ? item.regressionIntersection.variants.map((variant) => ({
          assetId: item.assetId,
          intersection: item.regressionIntersection!,
          variant,
        }))
        : []
    ));
    if (requirements.length > 0) {
      const { stdout: diff } = await execFileAsync("git", ["diff", "--unified=0"], { cwd: config.workspace });
      if (diff.trim()) {
        const missing = requirements.filter(({ intersection, variant }) => (
          !coveredRegressionVariant(diff, intersection, variant.argumentPosition)
        ));
        if (missing.length > 0) {
          state = { ...state, contractReminderSent: true, updatedAt: new Date().toISOString() };
          writeJsonAtomic(config.statePath, state);
          audit({
            decision: "contract_reminder",
            reason: "required_regression_not_observed",
            tool_name: evidence.toolName,
            missing_assets: [...new Set(missing.map((item) => item.assetId))],
            missing_calls: missing.map((item) => item.variant.call),
          });
          return additionalContextOutput([
            "Team-asset validation gate: the current diff changes code but does not yet exercise the required historical/current intersection.",
            ...missing.map((item) => `Add and run a focused assertion for: ${item.variant.call}`),
            ...missing.flatMap((item) => item.intersection.ownershipInvariant ? [
              `Derived ownership invariant: ${item.intersection.ownershipInvariant.metadataField} belongs to positional argument ${item.intersection.ownershipInvariant.sourceArgumentPosition} (${item.intersection.ownershipInvariant.sourceName}), with fallback ${item.intersection.ownershipInvariant.fallback}.`,
              `When that owner is scalar, assert the fallback and reject metadata inherited from every other input.`,
              `Use direct assertions for result.${item.intersection.ownershipInvariant.metadataField} and one result.<member-or-coordinate>.${item.intersection.ownershipInvariant.metadataField} so the gate can verify both layers.`,
            ] : []),
            "Keep the other inputs metadata-bearing and distinct. Do not broaden the implementation until this contract is covered.",
          ].join("\n"));
        }
      }
    }
  }
  if (!shouldAttemptRuntimeRetrieval(state, evidence, config.maxRetrievalAttempts)) {
    writeJsonAtomic(config.statePath, state);
    audit({
      decision: "skip",
      reason: state.injectedAssetIds.length > 0
        ? "already_injected"
        : state.retrievalAttempts >= config.maxRetrievalAttempts
          ? "attempt_limit"
          : evidence.phase && state.attemptedPhases.includes(evidence.phase)
            ? "phase_already_attempted"
          : evidence.strength < 2
            ? "weak_runtime_evidence"
            : "unchanged_runtime_evidence",
      tool_name: evidence.toolName,
      evidence,
    });
    return noContextOutput();
  }

  state = {
    ...state,
    retrievalAttempts: state.retrievalAttempts + 1,
    attemptedPhases: [...new Set([...state.attemptedPhases, evidence.phase].filter(Boolean))] as RuntimeHookState["attemptedPhases"],
    lastAttemptFingerprint: runtimeEvidenceFingerprint(state),
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(config.statePath, state);

  const store = new SqliteMetadataStore(config.dbPath);
  store.init();
  const embedding = await createCliEmbedding(config.embeddingArgs ?? { "embedding-provider": "none" });
  try {
    const service = new TeamAssetContextService(store, {
      embedding,
      adaptiveBudget: false,
      taskPlanEvidenceGate: false,
      candidateGate: runtimeEvidenceGate,
      minimalGate: runtimeMinimalGateReasons,
      canUseAssetSource: createSourceGate(config.workspace),
    });
    const context = await service.buildForTask(
      runtimeTaskContext(config, state),
      "topic4-runtime-hook",
      "minimal",
      `${config.evalRunId}:attempt-${config.attempt}:runtime-${state.retrievalAttempts}`,
    );
    writeJsonAtomic(config.contextPath, context);
    audit({
      decision: context.selected.length > 0 ? "inject" : "no_match",
      tool_name: evidence.toolName,
      evidence,
      evidence_fingerprint: state.lastAttemptFingerprint,
      retrieval_attempt: state.retrievalAttempts,
      retrieval_phase: evidence.phase,
      selection_funnel: context.selectionFunnel,
      selected_assets: context.selected.map((item) => item.assetId),
      context_tokens: context.estimatedTokens,
      attempt_consumed: true,
    });
    if (context.selected.length === 0) {
      return noContextOutput();
    }

    await service.markInjected(
      context,
      "topic4-runtime-hook",
      `${config.evalRunId}:attempt-${config.attempt}:runtime-${state.retrievalAttempts}`,
    );
    state = {
      ...state,
      injectedAssetIds: context.selected.map((item) => item.assetId),
      injectedAtInvocation: state.invocations,
      lastContextPath: config.contextPath,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(config.statePath, state);
    return contextOutput(context);
  } finally {
    await embedding?.close?.();
    store.close();
  }
}

async function main(): Promise<void> {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("runtime asset hook requires a config path");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as RuntimeAssetHookConfig;
  const input = JSON.parse(await readStdin()) as PostToolUseInput;
  try {
    process.stdout.write(JSON.stringify(await runRuntimeAssetHook(config, input)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendAudit(config, {
      decision: "fallback",
      reason: "runtime_hook_error",
      error: message.slice(0, 1_000),
      error_fingerprint: createHash("sha256").update(message).digest("hex").slice(0, 12),
    });
    process.stdout.write(JSON.stringify(noContextOutput()));
  }
}

const invokedAsScript = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;
if (invokedAsScript) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stdout.write(JSON.stringify(noContextOutput()));
    process.exitCode = 0;
  });
}
