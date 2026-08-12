#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import { buildContextPackage, minimalGateReasons } from "../../src/team-assets/context-builder.js";
import { OpenAICompatibleAssetReranker } from "../../src/team-assets/llm-reranker.js";
import {
  applyRerankerResult,
  applyRerankerUnavailable,
  applyTaskPlanEvidenceGate,
  isRerankerApproved,
} from "../../src/team-assets/rerank-policy.js";
import { TeamAssetRetriever } from "../../src/team-assets/retriever.js";
import { extractTaskSignals } from "../../src/team-assets/task-signals.js";
import type { AssetSelectionFunnel, CodingTaskContext } from "../../src/team-assets/types.js";
import { createCliEmbedding } from "./embedding.js";
import { inferRepositoryPaths } from "./repository-paths.js";

type Args = Record<string, string>;
interface Task { instance_id: string; repo: string; problem_statement: string; version?: string | null }

function countReasons(reasons: string[]): Record<string, number> {
  return reasons.reduce<Record<string, number>>((counts, reason) => {
    counts[reason] = (counts[reason] ?? 0) + 1;
    return counts;
  }, {});
}

function addFunnel(left: AssetSelectionFunnel, right: AssetSelectionFunnel): AssetSelectionFunnel {
  return {
    recalled: left.recalled + right.recalled,
    hardGateEligible: left.hardGateEligible + right.hardGateEligible,
    staticGateEligible: left.staticGateEligible + right.staticGateEligible,
    rerankerShortlisted: left.rerankerShortlisted + right.rerankerShortlisted,
    rerankerJudged: left.rerankerJudged + right.rerankerJudged,
    rerankerRelevant: left.rerankerRelevant + right.rerankerRelevant,
    rerankerActionable: left.rerankerActionable + right.rerankerActionable,
    selected: left.selected + right.selected,
  };
}

const EMPTY_FUNNEL: AssetSelectionFunnel = {
  recalled: 0,
  hardGateEligible: 0,
  staticGateEligible: 0,
  rerankerShortlisted: 0,
  rerankerJudged: 0,
  rerankerRelevant: 0,
  rerankerActionable: 0,
  selected: 0,
};

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/, "");
    const value = argv[index + 1];
    if (key && value) args[key] = value;
  }
  return args;
}

function required(args: Args, key: string): string {
  if (!args[key]) throw new Error(`missing --${key}`);
  return args[key];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = path.resolve(required(args, "db"));
  const tasksFile = path.resolve(required(args, "tasks"));
  const workspaceRoot = path.resolve(required(args, "workspace-root"));
  const workspaceMode = args["workspace-mode"] ?? "minimal_context";
  const teamId = required(args, "team-id");
  const output = path.resolve(required(args, "output"));
  const limit = Number(args.limit ?? Number.MAX_SAFE_INTEGER);
  const tokenBudget = Number(args["token-budget"] ?? 400);
  const maxAssets = Number(args["max-assets"] ?? 2);
  const rerankerProvider = args["reranker-provider"] ?? "none";
  if (!["none", "deepseek"].includes(rerankerProvider)) {
    throw new Error("--reranker-provider must be none or deepseek");
  }
  const reranker = rerankerProvider === "deepseek"
    ? new OpenAICompatibleAssetReranker({
      apiKey: process.env.DEEPSEEK_API_KEY ?? "",
      baseUrl: args["reranker-base-url"] ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1",
      model: args["reranker-model"] ?? "deepseek-v4-flash",
      timeoutMs: Number(args["reranker-timeout-ms"] ?? 60_000),
      attempts: Number(args["reranker-attempts"] ?? 2),
    })
    : undefined;
  if (rerankerProvider === "deepseek" && !process.env.DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY is required when --reranker-provider deepseek");
  }
  const rerankerCandidateLimit = Number(args["reranker-candidate-limit"] ?? 8);
  const tasks = readFileSync(tasksFile, "utf8").split(/\r?\n/).filter(Boolean)
    .map((line) => JSON.parse(line) as Task).slice(0, limit);
  const store = new SqliteMetadataStore(db);
  store.init();
  const embedding = await createCliEmbedding({ "embedding-provider": args["embedding-provider"] ?? "local" });
  const retriever = new TeamAssetRetriever(store, { embedding });
  const rows: Array<Record<string, unknown>> = [];
  const rerankerUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, calls: 0, candidates: 0 };
  try {
    for (const task of tasks) {
      const workspace = path.join(workspaceRoot, workspaceMode, task.instance_id.replace(/[^A-Za-z0-9_.-]/g, "_"));
      if (!existsSync(path.join(workspace, ".git"))) throw new Error(`missing workspace: ${workspace}`);
      const signals = extractTaskSignals(task.problem_statement);
      const paths = await inferRepositoryPaths(workspace, task.problem_statement);
      const context: CodingTaskContext = {
        taskId: task.instance_id,
        teamId,
        query: task.problem_statement,
        repository: task.repo,
        version: task.version ?? undefined,
        paths,
        taskType: signals.taskType,
        symbols: signals.symbols,
        errors: signals.errors,
        tokenBudget,
        maxAssets,
      };
      const candidates = await retriever.retrieve(context);
      applyTaskPlanEvidenceGate(task.problem_statement, candidates);
      const preRerankGateReasons = new Map(candidates.map((candidate) => [
        candidate.asset.asset_id,
        minimalGateReasons(candidate),
      ]));
      const hardGateEligible = candidates.filter((candidate) => candidate.blockedReasons.length === 0);
      const staticGateEligible = hardGateEligible.filter((candidate) => (
        (preRerankGateReasons.get(candidate.asset.asset_id) ?? []).length === 0
      ));
      const shortlist = reranker
        ? [...staticGateEligible]
          .sort((left, right) => right.selectionScore - left.selectionScore)
          .slice(0, rerankerCandidateLimit)
        : [];
      let rerankerError: string | undefined;
      if (reranker) {
        try {
          const reranked = await reranker.rerank(context, shortlist);
          rerankerUsage.input_tokens += reranked.usage.inputTokens;
          rerankerUsage.output_tokens += reranked.usage.outputTokens;
          rerankerUsage.total_tokens += reranked.usage.totalTokens;
          rerankerUsage.calls += reranked.usage.candidateCount > 0 ? 1 : 0;
          rerankerUsage.candidates += reranked.usage.candidateCount;
          applyRerankerResult(candidates, shortlist, reranked);
        } catch (error) {
          rerankerError = error instanceof Error ? error.message : String(error);
          applyRerankerUnavailable(candidates);
        }
      }
      const contextPackage = buildContextPackage(context, candidates, "minimal");
      const funnel: AssetSelectionFunnel = {
        recalled: candidates.length,
        hardGateEligible: hardGateEligible.length,
        staticGateEligible: staticGateEligible.length,
        rerankerShortlisted: shortlist.length,
        rerankerJudged: candidates.filter((candidate) => Boolean(candidate.judgment)).length,
        rerankerRelevant: candidates.filter((candidate) => candidate.judgment?.relevant === true).length,
        rerankerActionable: candidates.filter(isRerankerApproved).length,
        selected: contextPackage.selected.length,
      };
      const sameRepositoryIds = new Set(candidates
        .filter((candidate) => candidate.applicability.repositories?.includes(task.repo))
        .map((candidate) => candidate.asset.asset_id));
      rows.push({
        instance_id: task.instance_id,
        repository: task.repo,
        signals,
        inferred_paths: paths,
        funnel,
        reranker_error: rerankerError,
        selected: contextPackage.selected,
        rejected_reason_counts: countReasons(contextPackage.rejected.flatMap((item) => item.reasons)),
        same_repository_rejected_reason_counts: countReasons(contextPackage.rejected
          .filter((item) => sameRepositoryIds.has(item.assetId))
          .flatMap((item) => item.reasons)),
        top_candidates: candidates.sort((left, right) => right.selectionScore - left.selectionScore).slice(0, 10).map((candidate) => ({
          asset_id: candidate.asset.asset_id,
          title: candidate.asset.name,
          kind: candidate.revision.asset_kind,
          evidence_state: candidate.revision.evidence_state,
          score: candidate.selectionScore,
          features: candidate.features,
          hard_blocks: candidate.blockedReasons,
          static_gate_reasons: preRerankGateReasons.get(candidate.asset.asset_id) ?? [],
          judgment: candidate.judgment,
        })),
      });
    }
  } finally {
    await embedding?.close?.();
    store.close();
  }
  const selectedCounts = rows.map((row) => (row.selected as unknown[]).length);
  const repositories = [...new Set(rows.map((row) => String(row.repository)))].sort().map((repository) => {
    const repositoryRows = rows.filter((row) => row.repository === repository);
    return {
      repository,
      tasks: repositoryRows.length,
      tasks_with_context: repositoryRows.filter((row) => (row.selected as unknown[]).length > 0).length,
      selected_occurrences: repositoryRows.reduce((sum, row) => sum + (row.selected as unknown[]).length, 0),
      funnel: repositoryRows
        .map((row) => row.funnel as AssetSelectionFunnel)
        .reduce(addFunnel, EMPTY_FUNNEL),
    };
  });
  const report = {
    generated_at: new Date().toISOString(),
    task_count: rows.length,
    tasks_with_context: selectedCounts.filter(Boolean).length,
    zero_injection_tasks: selectedCounts.filter((count) => count === 0).length,
    selected_occurrences: selectedCounts.reduce((sum, count) => sum + count, 0),
    average_selected: selectedCounts.reduce((sum, count) => sum + count, 0) / Math.max(1, rows.length),
    reranker_provider: rerankerProvider,
    reranker_usage: rerankerUsage,
    funnel: rows.map((row) => row.funnel as AssetSelectionFunnel).reduce(addFunnel, EMPTY_FUNNEL),
    repositories,
    rows,
  };
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ...report, rows: undefined }, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`topic4-context-diagnostic: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
