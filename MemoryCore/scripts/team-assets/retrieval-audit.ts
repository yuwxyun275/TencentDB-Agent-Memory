#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import { QwenAssetRelevanceRanker } from "../../src/team-assets/qwen-reranker.js";
import { TeamAssetContextService } from "../../src/team-assets/service.js";
import { createCliEmbedding } from "./embedding.js";

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) args[key] = true;
    else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

function stringArg(args: Args, name: string, fallback?: string): string {
  const value = args[name];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

function numberArg(args: Args, name: string, fallback: number): number {
  const value = args[name];
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
  return parsed;
}

interface SourceTask {
  instance_id: string;
  repo: string;
  problem_statement: string;
  version?: string;
}

type AuditPoolMode = "all" | "current-only" | "without-shared";

function auditPoolGate(mode: AuditPoolMode) {
  return (candidate: { retrievalPool?: string }): string[] => {
    if (mode === "current-only" && candidate.retrievalPool !== "current_project") {
      return ["audit_pool_mode_excluded"];
    }
    if (mode === "without-shared" && candidate.retrievalPool === "approved_shared") {
      return ["audit_pool_mode_excluded"];
    }
    return [];
  };
}

function sourceTasks(file: string): SourceTask[] {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as SourceTask);
}

function safeJson(value: string): Record<string, unknown> {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = path.resolve(stringArg(args, "db"));
  const source = path.resolve(stringArg(args, "source"));
  const output = path.resolve(stringArg(args, "output"));
  const teamId = stringArg(args, "team-id");
  const repositoryMode = stringArg(args, "repository-mode", "current");
  if (!["current", "cross"].includes(repositoryMode)) throw new Error("--repository-mode must be current or cross");
  const poolMode = stringArg(args, "pool-mode", "all") as AuditPoolMode;
  if (!["all", "current-only", "without-shared"].includes(poolMode)) {
    throw new Error("--pool-mode must be all, current-only, or without-shared");
  }
  const limit = Math.max(1, Math.floor(numberArg(args, "limit", 10)));
  const embedding = await createCliEmbedding(args);
  if (!embedding) throw new Error("retrieval audit requires a configured embedding provider");
  const rerankerApiKey = process.env.TEAM_ASSET_RERANKER_API_KEY ?? process.env.SILICONFLOW_API_KEY;
  if (!rerankerApiKey) throw new Error("retrieval audit requires TEAM_ASSET_RERANKER_API_KEY or SILICONFLOW_API_KEY");
  const store = new SqliteMetadataStore(db);
  store.init();
  try {
    const assets = (await store.listAssetsByTeam(teamId, { limit: 100_000, offset: 0 })).items;
    const assetIdsBySource = new Map<string, string[]>();
    for (const asset of assets) {
      const ids = assetIdsBySource.get(asset.source_ref ?? "") ?? [];
      ids.push(asset.asset_id);
      assetIdsBySource.set(asset.source_ref ?? "", ids);
    }
    const service = new TeamAssetContextService(store, {
      embedding,
      poolSize: Math.max(1, Math.floor(numberArg(args, "pool-size", 20))),
      relevanceRanker: new QwenAssetRelevanceRanker({
        apiKey: rerankerApiKey,
        baseUrl: process.env.TEAM_ASSET_RERANKER_BASE_URL ?? "https://api.siliconflow.cn/v1",
        model: process.env.TEAM_ASSET_RERANKER_MODEL ?? "Qwen/Qwen3-Reranker-8B",
      }),
      relevanceRankerTopN: Math.max(1, Math.floor(numberArg(args, "reranker-top-n", 20))),
      relevanceRankerMinimumScore: Math.max(0, numberArg(args, "reranker-min-score", 0)),
      adaptiveBudget: false,
      candidateGate: auditPoolGate(poolMode),
    });
    const rows = [] as Array<Record<string, unknown>>;
    const requestedIds = new Set(
      (typeof args["instance-ids"] === "string" ? args["instance-ids"].split(",") : [])
        .map((value) => value.trim())
        .filter(Boolean),
    );
    const tasks = sourceTasks(source)
      .filter((task) => requestedIds.size === 0 || requestedIds.has(task.instance_id))
      .slice(0, limit);
    for (const [index, task] of tasks.entries()) {
      const taskId = `retrieval-audit-${Date.now()}-${index + 1}`;
      const currentRepository = repositoryMode === "cross" ? "retrieval-audit/unseen-repository" : task.repo;
      const context = await service.buildForTask({
        taskId,
        teamId,
        query: task.problem_statement,
        repository: currentRepository,
        version: task.version,
        tokenBudget: Math.max(64, Math.floor(numberArg(args, "token-budget", 1_200))),
        maxAssets: Math.max(1, Math.floor(numberArg(args, "max-assets", 6))),
      }, "retrieval-audit", "minimal", taskId);
      const expectedAssetIds = assetIdsBySource.get(`trajectory:${task.instance_id}`) ?? [];
      const recalledIds = new Set([
        ...context.selected.map((item) => item.assetId),
        ...context.rejected.map((item) => item.assetId),
      ]);
      const events = (await store.listAssetEvents({ task_id: taskId }, { limit: 1_000, offset: 0 })).items;
      const recalledEvents = events
        .filter((event) => event.event_type === "recalled")
        .map((event) => {
          const detail = safeJson(event.detail_json);
          const blockedReasons = stringList(detail.blocked_reasons);
          return {
            event,
            detail,
            blockedReasons,
          };
        });
      const eligibleRecalledEvents = recalledEvents.filter(({ blockedReasons }) => (
        !blockedReasons.includes("audit_pool_mode_excluded")
      ));
      const candidateDetails = [] as Array<Record<string, unknown>>;
      for (const { event, detail, blockedReasons } of eligibleRecalledEvents
        .sort((left, right) => Number(right.event.selection_score ?? 0) - Number(left.event.selection_score ?? 0))
        .slice(0, Math.max(1, Math.floor(numberArg(args, "candidate-detail-limit", 20))))) {
        const asset = assets.find((item) => item.asset_id === event.asset_id);
        const revision = await store.getLatestAssetRevision(event.asset_id);
        candidateDetails.push({
          asset_id: event.asset_id,
          title: asset?.name ?? event.asset_id,
          kind: revision?.asset_kind,
          claim: revision?.claim,
          evidence_state: revision?.evidence_state,
          retrieval_pool: detail.retrieval_pool,
          retrieval_view: detail.retrieval_view,
          scope_level: detail.scope_level,
          pool_rank: detail.pool_rank,
          rrf_score: detail.rrf_score,
          relevance_ranker_score: detail.relevance_ranker_score,
          selection_score: event.selection_score,
          blocked_reasons: blockedReasons,
          selected: context.selected.some((item) => item.assetId === event.asset_id),
        });
      }
      const leakedAnchors = new Set<string>();
      for (const item of context.selected.filter((candidate) => candidate.retrievalView === "cross_project_abstract")) {
        const revision = await store.getLatestAssetRevision(item.assetId);
        if (!revision) continue;
        const applicability = safeJson(revision.applicability_json);
        const metadata = safeJson(revision.metadata_json);
        const playbook = metadata.playbook && typeof metadata.playbook === "object"
          ? metadata.playbook as Record<string, unknown>
          : {};
        const anchors = [
          ...stringList(applicability.paths),
          ...stringList(playbook.targetPaths ?? playbook.target_paths),
          ...stringList(playbook.targetSymbols ?? playbook.target_symbols),
        ];
        for (const anchor of anchors) {
          if (anchor.length >= 4 && context.markdown.includes(anchor)) leakedAnchors.add(anchor);
        }
      }
      rows.push({
        instance_id: task.instance_id,
        source_repository: task.repo,
        current_repository: currentRepository,
        expected_asset_ids: expectedAssetIds,
        expected_recalled: expectedAssetIds.some((assetId) => recalledIds.has(assetId)),
        expected_selected: expectedAssetIds.some((assetId) => context.selected.some((item) => item.assetId === assetId)),
        expected_rejections: context.rejected.filter((item) => expectedAssetIds.includes(item.assetId)),
        leaked_cross_project_anchors: [...leakedAnchors],
        recalled: context.recalled,
        eligible_recalled: eligibleRecalledEvents.length,
        selected: context.selected.map((item) => ({
          asset_id: item.assetId,
          scope_level: item.scopeLevel,
          retrieval_pool: item.retrievalPool,
          retrieval_view: item.retrievalView,
          pool_rank: item.poolRank,
          rrf_score: item.rrfScore,
          reranker_score: item.relevanceRankerScore,
          selection_score: item.selectionScore,
        })),
        funnel: context.selectionFunnel,
        estimated_tokens: context.estimatedTokens,
        reranker_error: context.relevanceRankerError,
        candidates: candidateDetails,
      });
      process.stderr.write(`[${index + 1}/${tasks.length}] ${task.instance_id} selected=${context.selected.length}\n`);
    }
    const report = {
      generated_at: new Date().toISOString(),
      db,
      source,
      team_id: teamId,
      repository_mode: repositoryMode,
      pool_mode: poolMode,
      tasks: rows.length,
      expected_recall_rate: rows.filter((row) => row.expected_recalled === true).length / Math.max(1, rows.length),
      expected_selection_rate: rows.filter((row) => row.expected_selected === true).length / Math.max(1, rows.length),
      zero_injection_tasks: rows.filter((row) => (row.selected as unknown[]).length === 0).length,
      cross_view_anchor_leaks: rows.reduce(
        (sum, row) => sum + (row.leaked_cross_project_anchors as unknown[]).length,
        0,
      ),
      average_recalled: rows.reduce((sum, row) => sum + Number(row.recalled), 0) / Math.max(1, rows.length),
      average_eligible_recalled: rows.reduce((sum, row) => sum + Number(row.eligible_recalled), 0) / Math.max(1, rows.length),
      average_selected: rows.reduce((sum, row) => sum + (row.selected as unknown[]).length, 0) / Math.max(1, rows.length),
      rows,
    };
    writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    store.close();
    await embedding.close?.();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
