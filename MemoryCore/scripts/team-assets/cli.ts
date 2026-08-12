#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import type {
  AssetActionType,
  AssetEvalMode,
  AssetValidationStatus,
} from "../../src/metadata/types.js";
import { TeamAssetCompiler } from "../../src/team-assets/compiler.js";
import { forEachConcurrent } from "../../src/team-assets/concurrency.js";
import { DeepSeekAssetExtractor } from "../../src/team-assets/extractor.js";
import { renderTeamAssetHtmlReport } from "../../src/team-assets/html-report.js";
import {
  buildAssetLifecycleSummary,
  buildAssetReceipt,
  extractUsedAssetIds,
  renderReceiptMarkdown,
} from "../../src/team-assets/receipt.js";
import { TeamAssetContextService } from "../../src/team-assets/service.js";
import { LinearAssetRanker, parseLinearRankerModel } from "../../src/team-assets/learning-to-rank.js";
import { OpenAICompatibleAssetReranker } from "../../src/team-assets/llm-reranker.js";
import { QwenAssetRelevanceRanker } from "../../src/team-assets/qwen-reranker.js";
import { MySqlTeamAssetRepository } from "../../src/team-assets/production/mysql-repository.js";
import type { AssetContextStrategy } from "../../src/team-assets/types.js";
import { parseTrajectoryText } from "../../src/team-assets/trajectory.js";
import { createCliEmbedding } from "./embedding.js";
import {
  createTeamGeneralCandidates,
  DeepSeekMechanismGeneralizer,
  loadProjectMechanismRecords,
  persistMechanismSignatures,
  reviewTeamGeneralCandidate,
  sanitizeTeamGeneralCandidateRepositoryAnchors,
  summarizeMechanismFamilies,
  type MechanismGeneralizerUsage,
} from "../../src/team-assets/mechanism-generalizer.js";
import {
  buildCrossRepositoryNeighbors,
  embedMechanismRecords,
  selectMechanismLabelPairs,
  similarityDistribution,
} from "../../src/team-assets/mechanism-similarity.js";
import {
  DeepSeekMechanismPairJudge,
  selectStratifiedAuditPairs,
  selectStratifiedAuditPairsByBands,
  type MechanismPairJudgment,
  type MechanismPairJudgeUsage,
  type MechanismPairLabel,
  type MechanismScoreBand,
} from "../../src/team-assets/mechanism-judge.js";
import {
  buildMechanismCandidateGroups,
  type JudgedMechanismPair,
} from "../../src/team-assets/mechanism-grouping.js";

type Args = Record<string, string | boolean>;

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
  if (value === true || value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`--${name} must be true or false`);
}

function parseScoreBands(value: string): MechanismScoreBand[] {
  const bands = value.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [rawMin, rawMax] = part.split(":").map((item) => item.trim());
    const minInclusive = Number(rawMin);
    const maxExclusive = Number(rawMax);
    if (!Number.isFinite(minInclusive) || !Number.isFinite(maxExclusive) || maxExclusive <= minInclusive) {
      throw new Error(`invalid score band: ${part}; expected min:max`);
    }
    return {
      label: `${rawMin}-${rawMax}`,
      minInclusive,
      maxExclusive,
    };
  });
  if (bands.length === 0) throw new Error("--score-bands must include at least one min:max range");
  return bands;
}

function csvArg(args: Args, name: string): string[] | undefined {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function json(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function collectTrajectoryFiles(input: string): string[] {
  if (!existsSync(input)) throw new Error(`input does not exist: ${input}`);
  if (statSync(input).isFile()) return [input];
  return readdirSync(input, { withFileTypes: true })
    .flatMap((entry) => {
      const child = path.join(input, entry.name);
      return entry.isDirectory() ? collectTrajectoryFiles(child) : [child];
    })
    .filter((file) => /\.(json|jsonl|traj)$/i.test(file))
    .sort();
}

function readTaskIds(input: string): Set<string> {
  const ids = new Set<string>();
  for (const [index, line] of readFileSync(input, "utf8").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { instance_id?: string; task_id?: string };
    const taskId = row.instance_id ?? row.task_id;
    if (!taskId) throw new Error(`${input}:${index + 1} has no instance_id or task_id`);
    ids.add(taskId);
  }
  if (ids.size === 0) throw new Error(`task filter is empty: ${input}`);
  return ids;
}

function usage(): void {
  process.stdout.write(`Team Assets CLI\n\n`);
  process.stdout.write(`All commands require --db <isolated.sqlite>.\n\n`);
  process.stdout.write(`  bootstrap     --db DB [--user-id USER] [--team-id TEAM]\n`);
  process.stdout.write(`  ingest        --db DB --input FILE_OR_DIR --team-id TEAM --owner-user-id USER [--project-id PROJECT --limit N --concurrency N]\n`);
  process.stdout.write(`  generalize    --db DB --team-id TEAM --owner-user-id USER [--min-sources 3 --min-repositories 2 --dry-run true]\n`);
  process.stdout.write(`  mechanism-neighbors --db DB --team-id TEAM --pairs-file LABELS.jsonl [--top-k 10 --pairs-limit 100 --report-file REPORT.json]\n`);
  process.stdout.write(`  mechanism-judge --db DB --team-id TEAM --output JUDGED.jsonl [--score-bands 0.70:0.75,0.75:0.80,0.80:0.85,0.85:1.01 --samples-per-band 25 --top-k 10 --batch-size 8 --concurrency 1 --resume true --report-file REPORT.json]\n`);
  process.stdout.write(`  mechanism-group-generalize --db DB --team-id TEAM --owner-user-id USER --judgments JUDGED.jsonl --groups-output GROUPS.json --report-file REPORT.json [--min-confidence 0.8 --min-sources 3 --min-repositories 2 --group-concurrency 1 --dry-run true]\n`);
  process.stdout.write(`  approve-general --db DB --asset-id ASSET --reviewer-id USER --rationale TEXT --approved true\n`);
  process.stdout.write(`  approve-general-batch --db DB --candidates-report REPORT.json --reviewer-id USER --rationale TEXT --approved true --output REVIEW.json\n`);
  process.stdout.write(`  context       --db DB --task-id TASK --team-id TEAM --query TEXT [--strategy minimal|full|oracle --adaptive-budget true --ranker-model MODEL.json --relevance-reranker qwen]\n`);
  process.stdout.write(`  mark-used     --db DB --task-id TASK (--response TEXT | --response-file FILE) [--action-ref REF]\n`);
  process.stdout.write(`  validate      --db DB --task-id TASK --asset-id ASSET --status passed|failed|unverified --evidence REF\n`);
  process.stdout.write(`  eval-start    --db DB --task-id TASK --mode no_assets|routing_only|repository_full_context|full_context|minimal_context|ablation|oracle\n`);
  process.stdout.write(`  eval-complete --db DB --run-id RUN --success true|false [--input-tokens N --output-tokens N]\n`);
  process.stdout.write(`  receipt       --db DB --task-id TASK [--format markdown|json]\n`);
  process.stdout.write(`  report        --db DB --output REPORT.html [--run-id RUN | --task-id TASK | --tasks TASKS.jsonl]\n`);
}

async function bootstrap(store: SqliteMetadataStore, args: Args): Promise<void> {
  const userId = stringArg(args, "user-id", "usr_topic4_local");
  const teamId = stringArg(args, "team-id", "team_topic4_local");
  let user = store.getUserById(userId);
  if (!user) {
    user = store.createUser({
      user_id: userId,
      username: stringArg(args, "username", "topic4-local"),
      auth_provider: "local",
      external_id: userId,
      display_name: "Topic 4 Local Evaluator",
      metadata_json: JSON.stringify({ isolated_team_asset_environment: true }),
    });
  }
  let team = store.getTeamById(teamId);
  if (!team) {
    team = store.createTeam({
      team_id: teamId,
      name: stringArg(args, "team-name", "Topic 4 Evaluation"),
      owner_user_id: user.user_id,
      description: "Isolated team-asset development and evaluation environment.",
      metadata_json: JSON.stringify({ isolated: true }),
    });
  }
  if (!store.getTeamMember(team.team_id, user.user_id)) {
    store.addTeamMember({ team_id: team.team_id, user_id: user.user_id, role: "admin" });
  }
  json({ db: stringArg(args, "db"), user_id: user.user_id, team_id: team.team_id, isolated: true });
}

async function ingest(store: SqliteMetadataStore, args: Args): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY is required for ingest");
  const files = collectTrajectoryFiles(stringArg(args, "input"));
  const limit = typeof args.limit === "string"
    ? Math.max(1, numberArg(args, "limit", Number.MAX_SAFE_INTEGER))
    : Number.MAX_SAFE_INTEGER;
  const extractionUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };
  const extractor = new DeepSeekAssetExtractor({
    apiKey,
    model: stringArg(args, "model", "deepseek-v4-flash"),
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    timeoutMs: Math.max(1_000, numberArg(args, "timeout-ms", 120_000)),
    maxTrajectoryChars: Math.max(2_000, numberArg(args, "max-trajectory-chars", 40_000)),
    attempts: Math.max(1, numberArg(args, "provider-attempts", 3)),
    onUsage(usage) {
      extractionUsage.inputTokens += usage.inputTokens;
      extractionUsage.outputTokens += usage.outputTokens;
      extractionUsage.totalTokens += usage.totalTokens;
      extractionUsage.calls += 1;
    },
  });
  const projectId = typeof args["project-id"] === "string" ? args["project-id"] : undefined;
  const projectionRepository = process.env.TEAM_ASSET_MYSQL_PROJECTION_ENABLED === "true" && projectId
    ? new MySqlTeamAssetRepository({ url: process.env.TEAM_ASSET_MYSQL_URL })
    : undefined;
  if (projectionRepository && projectId) {
    await projectionRepository.provisionProject({
      teamId: stringArg(args, "team-id"),
      projectId,
      userId: stringArg(args, "owner-user-id"),
    }, stringArg(args, "project-name", projectId), typeof args.repository === "string" ? args.repository : undefined);
  }
  const compiler = new TeamAssetCompiler(store, extractor, projectionRepository);
  let trajectories: Array<{ file: string; trajectory: ReturnType<typeof parseTrajectoryText>[number] }> = [];
  for (const file of files) {
    for (const trajectory of parseTrajectoryText(readFileSync(file, "utf8"))) {
      if (trajectories.length >= limit) break;
      trajectories.push({ file, trajectory });
    }
    if (trajectories.length >= limit) break;
  }
  let resumedSources = 0;
  if (booleanArg(args, "resume")) {
    const existing = (await store.listAssetsByTeam(stringArg(args, "team-id"), { limit: 10000, offset: 0 })).items;
    const completedSources = new Set(existing.map((asset) => asset.source_ref).filter(Boolean));
    const before = trajectories.length;
    trajectories = trajectories.filter(({ trajectory }) => !completedSources.has(`trajectory:${trajectory.trajectoryId}`));
    resumedSources = before - trajectories.length;
  }
  const requestedTrajectories = limit === Number.MAX_SAFE_INTEGER
    ? trajectories.length + resumedSources
    : limit;
  const results = new Array<Record<string, unknown>>(trajectories.length);
  const concurrency = Math.min(32, Math.max(1, numberArg(args, "concurrency", 1)));
  const reportFile = typeof args["report-file"] === "string" ? path.resolve(args["report-file"]) : undefined;
  const report = () => ({
    model: stringArg(args, "model", "deepseek-v4-flash"),
    requested_trajectories: requestedTrajectories,
    resumed_sources: resumedSources,
    processed_trajectories: results.filter(Boolean).length,
    pending_trajectories: trajectories.length - results.filter(Boolean).length,
    concurrency,
    extraction_usage: extractionUsage,
    failures: results.filter((result) => result?.error).length,
    results: results.filter(Boolean),
  });
  const checkpoint = () => {
    if (reportFile) writeFileSync(reportFile, `${JSON.stringify(report(), null, 2)}\n`);
  };
  await forEachConcurrent(trajectories, concurrency, async ({ file, trajectory }, index) => {
    try {
      const result = await compiler.compile(trajectory, {
        teamId: stringArg(args, "team-id"),
        ownerUserId: stringArg(args, "owner-user-id"),
        projectId,
        repositoryRoot: typeof args["repository-root"] === "string" ? args["repository-root"] : undefined,
        createdBy: "team-assets-cli",
      });
      results[index] = { file, ...result };
    } catch (error) {
      results[index] = {
        file,
        trajectoryId: trajectory.trajectoryId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    checkpoint();
  });
  checkpoint();
  const finalReport = report();
  await projectionRepository?.close();
  json(finalReport);
  if (finalReport.failures > 0) process.exitCode = 1;
}

async function context(store: SqliteMetadataStore, args: Args): Promise<void> {
  const embedding = await createCliEmbedding(args);
  try {
    const strategy = stringArg(args, "strategy", "minimal") as AssetContextStrategy;
    if (!["minimal", "full", "oracle"].includes(strategy)) throw new Error(`unsupported --strategy: ${strategy}`);
    const ranker = typeof args["ranker-model"] === "string"
      ? new LinearAssetRanker(parseLinearRankerModel(JSON.parse(readFileSync(path.resolve(args["ranker-model"]), "utf8"))))
      : undefined;
    const relevanceRerankerMode = stringArg(
      args,
      "relevance-reranker",
      process.env.TEAM_ASSET_RERANKER_API_KEY || process.env.SILICONFLOW_API_KEY ? "qwen" : "none",
    );
    if (!["none", "qwen"].includes(relevanceRerankerMode)) {
      throw new Error("--relevance-reranker must be none or qwen");
    }
    const relevanceRankerApiKey = process.env.TEAM_ASSET_RERANKER_API_KEY ?? process.env.SILICONFLOW_API_KEY;
    if (relevanceRerankerMode === "qwen" && !relevanceRankerApiKey) {
      throw new Error("Qwen reranking requires TEAM_ASSET_RERANKER_API_KEY or SILICONFLOW_API_KEY");
    }
    const semanticJudgeApiKey = process.env.TEAM_ASSET_JUDGE_API_KEY ?? process.env.DEEPSEEK_API_KEY;
    const service = new TeamAssetContextService(store, {
      embedding,
      ranker,
      relevanceRanker: relevanceRerankerMode === "qwen"
        ? new QwenAssetRelevanceRanker({
          apiKey: relevanceRankerApiKey as string,
          baseUrl: process.env.TEAM_ASSET_RERANKER_BASE_URL ?? "https://api.siliconflow.cn/v1",
          model: process.env.TEAM_ASSET_RERANKER_MODEL ?? "Qwen/Qwen3-Reranker-8B",
        })
        : undefined,
      relevanceRankerTopN: Math.max(1, numberArg(args, "relevance-reranker-top-n", 20)),
      relevanceRankerMinimumScore: Math.max(0, numberArg(args, "relevance-reranker-min-score", 0)),
      reranker: semanticJudgeApiKey
        ? new OpenAICompatibleAssetReranker({
          apiKey: semanticJudgeApiKey,
          baseUrl: process.env.TEAM_ASSET_JUDGE_BASE_URL ?? "https://api.deepseek.com/v1",
          model: process.env.TEAM_ASSET_JUDGE_MODEL ?? "deepseek-chat",
        })
        : undefined,
      rerankerCandidateLimit: Math.max(1, numberArg(args, "semantic-reranker-candidates", 20)),
      adaptiveBudget: booleanArg(args, "adaptive-budget", true),
    });
    const result = await service.buildForTask({
      taskId: stringArg(args, "task-id"),
      teamId: stringArg(args, "team-id"),
      query: stringArg(args, "query"),
      repository: typeof args.repository === "string" ? args.repository : undefined,
      branch: typeof args.branch === "string" ? args.branch : undefined,
      version: typeof args.version === "string" ? args.version : undefined,
      paths: csvArg(args, "paths"),
      oracleAssetIds: csvArg(args, "oracle-assets"),
      excludedAssetIds: csvArg(args, "exclude-assets"),
      tokenBudget: Math.max(1, numberArg(args, "token-budget", 1200)),
      maxAssets: Math.max(1, numberArg(args, "max-assets", 6)),
    }, "team-assets-cli", strategy);
    if (args.format === "markdown") process.stdout.write(`${result.markdown}\n`);
    else json(result);
  } finally {
    await embedding?.close?.();
  }
}

async function generalize(store: SqliteMetadataStore, args: Args): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY is required for generalize");
  const teamId = stringArg(args, "team-id");
  const thresholds = {
    minIndependentSources: Math.max(2, numberArg(args, "min-sources", 3)),
    minRepositories: Math.max(2, numberArg(args, "min-repositories", 2)),
  };
  const usage: MechanismGeneralizerUsage = {
    model: stringArg(args, "model", "deepseek-v4-flash"),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };
  const generalizer = new DeepSeekMechanismGeneralizer({
    apiKey,
    model: usage.model,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    timeoutMs: Math.max(10_000, numberArg(args, "timeout-ms", 120_000)),
    attempts: Math.max(1, numberArg(args, "provider-attempts", 3)),
    onUsage(call) {
      usage.model = call.model;
      usage.inputTokens += call.inputTokens;
      usage.outputTokens += call.outputTokens;
      usage.totalTokens += call.totalTokens;
      usage.calls += 1;
    },
  });
  const initialRecords = await loadProjectMechanismRecords(store, teamId);
  const missingRecords = booleanArg(args, "refresh-signatures")
    ? initialRecords
    : initialRecords.filter((record) => record.signatureSource === "fallback");
  const signatures = await generalizer.deriveSignatures(
    missingRecords,
    Math.max(1, numberArg(args, "signature-batch-size", 12)),
  );
  const updatedAssetIds = booleanArg(args, "dry-run")
    ? []
    : await persistMechanismSignatures(store, missingRecords, signatures, "mechanism-generalizer");
  const records = booleanArg(args, "dry-run")
    ? initialRecords.map((record) => ({
        ...record,
        mechanismSignature: signatures.get(record.assetId) ?? record.mechanismSignature,
        signatureSource: signatures.has(record.assetId) ? "stored" as const : record.signatureSource,
      }))
    : await loadProjectMechanismRecords(store, teamId);
  const validation = await generalizer.proposeGeneralizations(records, thresholds);
  const familyBuckets = summarizeMechanismFamilies(records);
  const creation = booleanArg(args, "dry-run")
    ? { createdAssetIds: [], skippedDuplicates: 0 }
    : await createTeamGeneralCandidates(store, {
        teamId,
        ownerUserId: stringArg(args, "owner-user-id"),
        proposals: validation.accepted,
        records,
        createdBy: "mechanism-generalizer",
      });
  const report = {
    model: usage.model,
    thresholds,
    dry_run: booleanArg(args, "dry-run"),
    project_assets: initialRecords.length,
    missing_signatures: missingRecords.length,
    derived_signatures: signatures.size,
    persisted_signatures: updatedAssetIds.length,
    accepted_generalizations: validation.accepted.length,
    rejected_generalizations: validation.rejected.length,
    created_asset_ids: creation.createdAssetIds,
    skipped_duplicates: creation.skippedDuplicates,
    family_buckets: familyBuckets,
    eligible_family_buckets: familyBuckets.filter((bucket) => (
      bucket.independentSources >= thresholds.minIndependentSources
      && bucket.repositories >= thresholds.minRepositories
    )).length,
    usage,
    proposals: validation.accepted,
    rejected: validation.rejected,
  };
  if (typeof args["report-file"] === "string") {
    writeFileSync(path.resolve(args["report-file"]), `${JSON.stringify(report, null, 2)}\n`);
  }
  json(report);
}

async function approveGeneral(store: SqliteMetadataStore, args: Args): Promise<void> {
  json(await reviewTeamGeneralCandidate(store, {
    assetId: stringArg(args, "asset-id"),
    reviewerId: stringArg(args, "reviewer-id"),
    rationale: stringArg(args, "rationale"),
    approved: booleanArg(args, "approved"),
    thresholds: {
      minIndependentSources: Math.max(2, numberArg(args, "min-sources", 3)),
      minRepositories: Math.max(2, numberArg(args, "min-repositories", 2)),
    },
  }));
}

async function approveGeneralBatch(store: SqliteMetadataStore, args: Args): Promise<void> {
  if (!booleanArg(args, "approved")) throw new Error("explicit --approved true is required");
  const candidateReport = path.resolve(stringArg(args, "candidates-report"));
  const report = JSON.parse(readFileSync(candidateReport, "utf8")) as { created_candidate_asset_ids?: unknown };
  const assetIds = Array.isArray(report.created_candidate_asset_ids)
    ? report.created_candidate_asset_ids.map(String).filter(Boolean)
    : [];
  if (assetIds.length === 0) throw new Error("candidate report has no created_candidate_asset_ids");
  const reviewerId = stringArg(args, "reviewer-id");
  const rationale = stringArg(args, "rationale");
  const thresholds = {
    minIndependentSources: Math.max(2, numberArg(args, "min-sources", 3)),
    minRepositories: Math.max(2, numberArg(args, "min-repositories", 2)),
  };
  const approved: unknown[] = [];
  const failed: Array<{ assetId: string; error: string }> = [];
  const corrections: unknown[] = [];
  for (const assetId of assetIds) {
    try {
      corrections.push(await sanitizeTeamGeneralCandidateRepositoryAnchors(store, {
        assetId,
        reviewerId,
        rationale: "Remove source-project anchors from the public team-general view before approval.",
      }));
      approved.push(await reviewTeamGeneralCandidate(store, {
        assetId,
        reviewerId,
        rationale,
        approved: true,
        thresholds,
      }));
    } catch (error) {
      failed.push({ assetId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const result = {
    candidate_report: candidateReport,
    requested: assetIds.length,
    approved,
    failed,
    corrections,
    reviewer_id: reviewerId,
    rationale,
    thresholds,
  };
  const output = path.resolve(stringArg(args, "output"));
  writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
  json(result);
  if (failed.length > 0) throw new Error(`${failed.length}/${assetIds.length} candidates failed approval; see ${output}`);
}

async function mechanismNeighbors(store: SqliteMetadataStore, args: Args): Promise<void> {
  const embedding = await createCliEmbedding(args);
  if (!embedding) throw new Error("mechanism-neighbors requires a configured embedding provider");
  try {
    const records = await loadProjectMechanismRecords(store, stringArg(args, "team-id"));
    const embedded = await embedMechanismRecords(store, embedding, records, {
      batchSize: Math.max(1, numberArg(args, "embedding-batch-size", 32)),
    });
    const topK = Math.max(1, numberArg(args, "top-k", 10));
    const { neighbors, eligibleSimilarities } = buildCrossRepositoryNeighbors(embedded.vectors, topK);
    const labelPairs = selectMechanismLabelPairs(
      embedded.vectors,
      neighbors,
      Math.max(1, numberArg(args, "pairs-limit", 100)),
    );
    const pairsFile = path.resolve(stringArg(args, "pairs-file"));
    writeFileSync(pairsFile, `${labelPairs.map((pair) => JSON.stringify(pair)).join("\n")}\n`);
    const mutualPairs = labelPairs.filter((pair) => pair.mutual_top_k);
    const report = {
      embedding_space: {
        provider: embedded.provider,
        model: embedded.model,
        dimensions: embedded.dimensions,
        prompt_version: embedded.promptVersion,
      },
      assets: records.length,
      repositories: new Set(records.map((record) => record.repository)).size,
      independent_sources: new Set(records.map((record) => record.independentSource)).size,
      embedding_cache: {
        embedded: embedded.embedded,
        reused: embedded.reused,
        batches: embedded.batches,
      },
      top_k: topK,
      directed_neighbor_edges: neighbors.length,
      mutual_directed_edges: neighbors.filter((neighbor) => neighbor.mutual).length,
      exported_label_pairs: labelPairs.length,
      exported_mutual_pairs: mutualPairs.length,
      all_cross_repository_similarity: similarityDistribution(eligibleSimilarities),
      exported_pair_similarity: similarityDistribution(labelPairs.map((pair) => pair.similarity)),
      exported_mutual_similarity: similarityDistribution(mutualPairs.map((pair) => pair.similarity)),
      pairs_file: pairsFile,
      threshold_status: "not_calibrated_requires_human_labels",
      automatic_general_asset_creation: false,
      top_pairs: labelPairs.slice(0, 20),
    };
    if (typeof args["report-file"] === "string") {
      writeFileSync(path.resolve(args["report-file"]), `${JSON.stringify(report, null, 2)}\n`);
    }
    json(report);
  } finally {
    await embedding.close?.();
  }
}

async function mechanismJudge(store: SqliteMetadataStore, args: Args): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY is required for mechanism-judge");
  const embedding = await createCliEmbedding(args);
  if (!embedding) throw new Error("mechanism-judge requires the configured embedding vector space");
  const outputFile = path.resolve(stringArg(args, "output"));
  const reportFile = typeof args["report-file"] === "string" ? path.resolve(args["report-file"]) : undefined;
  const usage: MechanismPairJudgeUsage = {
    model: stringArg(args, "model", "deepseek-v4-flash"),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };
  try {
    const records = await loadProjectMechanismRecords(store, stringArg(args, "team-id"));
    const embedded = await embedMechanismRecords(store, embedding, records, {
      batchSize: Math.max(1, numberArg(args, "embedding-batch-size", 32)),
    });
    const topK = Math.max(1, numberArg(args, "top-k", 10));
    const threshold = Math.max(-1, Math.min(1, numberArg(args, "threshold", 0.70)));
    const { neighbors } = buildCrossRepositoryNeighbors(embedded.vectors, topK);
    const mutualPairs = selectMechanismLabelPairs(embedded.vectors, neighbors, Number.MAX_SAFE_INTEGER)
      .filter((pair) => pair.mutual_top_k);
    const aboveThreshold = mutualPairs.filter((pair) => pair.similarity >= threshold);
    const belowThreshold = mutualPairs.filter((pair) => pair.similarity < threshold);
    const scoreBands = typeof args["score-bands"] === "string"
      ? parseScoreBands(args["score-bands"])
      : [];
    const bandedPairs = scoreBands.length > 0
      ? selectStratifiedAuditPairsByBands(
        mutualPairs,
        scoreBands,
        Math.max(1, numberArg(args, "samples-per-band", 25)),
      )
      : [];
    const auditPairs = scoreBands.length > 0 ? [] : selectStratifiedAuditPairs(
      belowThreshold,
      Math.max(0, numberArg(args, "audit-below", 10)),
    );
    const selected: Array<{ pair: (typeof mutualPairs)[number]; cohort: string }> = scoreBands.length > 0
      ? bandedPairs.map(({ pair, band }) => ({ pair, cohort: `score_band_${band.label}` }))
      : [
        ...aboveThreshold.map((pair) => ({ pair, cohort: "above_threshold" })),
        ...auditPairs.map((pair) => ({ pair, cohort: "below_threshold_audit" })),
      ];
    const judgments = new Map<string, MechanismPairJudgment>();
    if (booleanArg(args, "resume", true) && existsSync(outputFile)) {
      const allowed = new Set(selected.map(({ pair }) => pair.pair_id));
      for (const line of readFileSync(outputFile, "utf8").split(/\r?\n/).filter(Boolean)) {
        try {
          const row = JSON.parse(line) as { judgment?: MechanismPairJudgment };
          const judgment = row.judgment;
          if (judgment?.pairId && allowed.has(judgment.pairId)) judgments.set(judgment.pairId, judgment);
        } catch {
          // Ignore a partial final line left by an interrupted checkpoint write.
        }
      }
    }
    const resumedJudgments = judgments.size;
    const writeCheckpoint = () => {
      const rows = selected
        .filter(({ pair }) => judgments.has(pair.pair_id))
        .map(({ pair, cohort }) => ({ ...pair, cohort, judgment: judgments.get(pair.pair_id) }));
      writeFileSync(outputFile, rows.length > 0 ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "");
    };
    const judge = new DeepSeekMechanismPairJudge({
      apiKey,
      model: usage.model,
      baseUrl: process.env.DEEPSEEK_BASE_URL,
      timeoutMs: Math.max(10_000, numberArg(args, "timeout-ms", 120_000)),
      attempts: Math.max(1, numberArg(args, "provider-attempts", 3)),
      onUsage(call) {
        usage.model = call.model;
        usage.inputTokens += call.inputTokens;
        usage.outputTokens += call.outputTokens;
        usage.totalTokens += call.totalTokens;
        usage.calls += 1;
      },
      onBatch(batch) {
        for (const judgment of batch) judgments.set(judgment.pairId, judgment);
        writeCheckpoint();
      },
    });
    const pendingPairs = selected.map(({ pair }) => pair).filter((pair) => !judgments.has(pair.pair_id));
    const finalJudgments = await judge.judgePairs(
      pendingPairs,
      Math.max(1, numberArg(args, "batch-size", 8)),
      Math.max(1, numberArg(args, "concurrency", 1)),
    );
    for (const [pairId, judgment] of finalJudgments) judgments.set(pairId, judgment);
    writeCheckpoint();
    const rows = selected.map(({ pair, cohort }) => ({
      ...pair,
      cohort,
      judgment: judgments.get(pair.pair_id)!,
    }));
    const labels: MechanismPairLabel[] = ["same_mechanism", "related_but_different", "unrelated"];
    const countLabels = (values: typeof rows) => Object.fromEntries(labels.map((label) => [
      label,
      values.filter((row) => row.judgment.label === label).length,
    ]));
    const report = {
      embedding_space: {
        provider: embedded.provider,
        model: embedded.model,
        dimensions: embedded.dimensions,
        prompt_version: embedded.promptVersion,
      },
      judge_model: usage.model,
      top_k: topK,
      threshold,
      mutual_pairs_before_threshold: mutualPairs.length,
      above_threshold_pairs: aboveThreshold.length,
      below_threshold_pairs: belowThreshold.length,
      below_threshold_audit_pairs: auditPairs.length,
      judged_pairs: rows.length,
      resumed_judgments: resumedJudgments,
      score_band_sampling: scoreBands.map((band) => {
        const cohort = `score_band_${band.label}`;
        const values = rows.filter((row) => row.cohort === cohort);
        return {
          label: band.label,
          min_inclusive: band.minInclusive,
          max_exclusive: band.maxExclusive,
          available_pairs: mutualPairs.filter((pair) => (
            pair.similarity >= band.minInclusive && pair.similarity < band.maxExclusive
          )).length,
          sampled_pairs: values.length,
          labels: countLabels(values),
        };
      }),
      above_threshold_labels: countLabels(rows.filter((row) => row.cohort === "above_threshold")),
      below_threshold_audit_labels: countLabels(rows.filter((row) => row.cohort === "below_threshold_audit")),
      same_mechanism_similarity: similarityDistribution(
        rows.filter((row) => row.judgment.label === "same_mechanism").map((row) => row.similarity),
      ),
      usage,
      output_file: outputFile,
      automatic_general_asset_creation: false,
      status: "pair_judgments_only_requires_grouping_and_human_review",
    };
    if (reportFile) writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
    json(report);
  } finally {
    await embedding.close?.();
  }
}

async function mechanismGroupGeneralize(store: SqliteMetadataStore, args: Args): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY is required for mechanism-group-generalize");
  const judgmentsFile = path.resolve(stringArg(args, "judgments"));
  const rows = readFileSync(judgmentsFile, "utf8").split(/\r?\n/).filter(Boolean)
    .map((line) => JSON.parse(line) as JudgedMechanismPair);
  const thresholds = {
    minIndependentSources: Math.max(2, numberArg(args, "min-sources", 3)),
    minRepositories: Math.max(2, numberArg(args, "min-repositories", 2)),
  };
  const grouping = buildMechanismCandidateGroups(rows, {
    minConfidence: Math.max(0, Math.min(1, numberArg(args, "min-confidence", 0.8))),
    ...thresholds,
  });
  const groupsOutput = path.resolve(stringArg(args, "groups-output"));
  writeFileSync(groupsOutput, `${JSON.stringify({
    source_judgments: judgmentsFile,
    positive_edges: grouping.positiveEdges,
    positive_assets: grouping.positiveAssets,
    groups: grouping.groups,
    eligible_group_ids: grouping.eligibleGroups.map((group) => group.groupId),
  }, null, 2)}\n`);
  const records = await loadProjectMechanismRecords(store, stringArg(args, "team-id"));
  const byId = new Map(records.map((record) => [record.assetId, record]));
  const recordGroups = grouping.eligibleGroups.map((group) => (
    group.assetIds.map((assetId) => byId.get(assetId)).filter((record): record is NonNullable<typeof record> => Boolean(record))
  )).filter((group) => group.length >= thresholds.minIndependentSources);
  const usage: MechanismGeneralizerUsage = {
    model: stringArg(args, "model", "deepseek-v4-flash"),
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0,
  };
  const generalizer = new DeepSeekMechanismGeneralizer({
    apiKey,
    model: usage.model,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    timeoutMs: Math.max(10_000, numberArg(args, "timeout-ms", 120_000)),
    attempts: Math.max(1, numberArg(args, "provider-attempts", 3)),
    onUsage(call) {
      usage.model = call.model;
      usage.inputTokens += call.inputTokens;
      usage.outputTokens += call.outputTokens;
      usage.totalTokens += call.totalTokens;
      usage.calls += 1;
    },
  });
  const groupConcurrency = Math.max(1, numberArg(args, "group-concurrency", 1));
  const proposals = await generalizer.proposeGeneralizationsForCandidateGroups(
    recordGroups,
    thresholds,
    groupConcurrency,
  );
  const dryRun = booleanArg(args, "dry-run", true);
  const creation = dryRun
    ? { createdAssetIds: [] as string[], skippedDuplicates: 0 }
    : await createTeamGeneralCandidates(store, {
      teamId: stringArg(args, "team-id"),
      ownerUserId: stringArg(args, "owner-user-id"),
      proposals: proposals.accepted,
      records,
      createdBy: stringArg(args, "created-by", stringArg(args, "owner-user-id")),
    });
  const report = {
    source_judgments: judgmentsFile,
    groups_output: groupsOutput,
    positive_edges: grouping.positiveEdges,
    positive_assets: grouping.positiveAssets,
    connected_components: grouping.groups.length,
    eligible_components: grouping.eligibleGroups.length,
    component_sizes: grouping.groups.map((group) => group.assetIds.length),
    accepted_proposals: proposals.accepted,
    rejected_proposals: proposals.rejected,
    created_candidate_asset_ids: creation.createdAssetIds,
    skipped_duplicates: creation.skippedDuplicates,
    dry_run: dryRun,
    group_concurrency: groupConcurrency,
    thresholds,
    usage,
    automatic_approval: false,
  };
  const reportFile = path.resolve(stringArg(args, "report-file"));
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  json(report);
}

async function markUsed(store: SqliteMetadataStore, args: Args): Promise<void> {
  const taskId = stringArg(args, "task-id");
  const response = typeof args["response-file"] === "string"
    ? readFileSync(args["response-file"], "utf8")
    : stringArg(args, "response");
  const assetIds = extractUsedAssetIds(response);
  const actionType = stringArg(args, "action-type", "decision") as AssetActionType;
  const allowed = new Set<AssetActionType>(["decision", "code_change", "tool_call", "test", "risk_check"]);
  if (!allowed.has(actionType)) throw new Error(`unsupported --action-type: ${actionType}`);
  const links = [];
  for (const assetId of assetIds) {
    const event = store.appendAssetEvent({
      asset_id: assetId,
      task_id: taskId,
      event_type: "used",
      actor_type: "agent",
      actor_id: stringArg(args, "actor-id", "codebuddy"),
      trace_id: typeof args["trace-id"] === "string" ? args["trace-id"] : null,
      detail_json: JSON.stringify({ evidence: "explicit_asset_citation" }),
    });
    links.push(store.createAssetActionLink({
      asset_id: assetId,
      task_id: taskId,
      event_id: event.event_id,
      action_type: actionType,
      action_ref: stringArg(args, "action-ref", `agent-response:${taskId}`),
      description: stringArg(args, "description", "Agent explicitly cited this asset while making the action."),
      validation_status: "pending",
    }));
  }
  json({ task_id: taskId, used_asset_ids: assetIds, links });
}

async function validate(store: SqliteMetadataStore, args: Args): Promise<void> {
  const taskId = stringArg(args, "task-id");
  const assetId = stringArg(args, "asset-id");
  const status = stringArg(args, "status") as AssetValidationStatus;
  if (!["passed", "failed", "unverified"].includes(status)) throw new Error("--status must be passed, failed, or unverified");
  const evidence = stringArg(args, "evidence");
  const eventType = status === "passed" ? "validated" : status === "failed" ? "corrected" : "used";
  const event = store.appendAssetEvent({
    asset_id: assetId,
    task_id: taskId,
    event_type: eventType,
    actor_type: "validator",
    actor_id: stringArg(args, "validator-id", "test-runner"),
    detail_json: JSON.stringify({ evidence, validation_status: status }),
  });
  const link = store.createAssetActionLink({
    asset_id: assetId,
    task_id: taskId,
    event_id: event.event_id,
    action_type: stringArg(args, "action-type", "test") as AssetActionType,
    action_ref: stringArg(args, "action-ref", evidence),
    description: stringArg(args, "description", "Independent validator checked the asset-linked outcome."),
    evidence_ref: evidence,
    validation_status: status,
  });
  let contributed = null;
  if (status === "passed" && booleanArg(args, "contributed")) {
    contributed = store.appendAssetEvent({
      asset_id: assetId,
      task_id: taskId,
      event_type: "contributed",
      actor_type: "validator",
      actor_id: stringArg(args, "validator-id", "test-runner"),
      detail_json: JSON.stringify({ evidence, requirement: "positive counterfactual delta" }),
    });
  }
  json({ event, link, contributed });
}

async function evalStart(store: SqliteMetadataStore, args: Args): Promise<void> {
  const mode = stringArg(args, "mode") as AssetEvalMode;
  if (!["no_assets", "routing_only", "repository_full_context", "full_context", "minimal_context", "ablation", "oracle"].includes(mode)) {
    throw new Error(`unsupported --mode: ${mode}`);
  }
  json(store.createAssetEvalRun({
    task_id: stringArg(args, "task-id"),
    asset_id: typeof args["asset-id"] === "string" ? args["asset-id"] : null,
    mode,
    baseline_run_id: typeof args["baseline-run-id"] === "string" ? args["baseline-run-id"] : null,
    metadata_json: JSON.stringify({ runner: "team-assets-cli" }),
  }));
}

async function evalComplete(store: SqliteMetadataStore, args: Args): Promise<void> {
  const inputTokens = Math.max(0, numberArg(args, "input-tokens", 0));
  const outputTokens = Math.max(0, numberArg(args, "output-tokens", 0));
  const result = store.updateAssetEvalRun(stringArg(args, "run-id"), {
    status: booleanArg(args, "success") ? "completed" : "failed",
    task_success: booleanArg(args, "success"),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: Math.max(0, numberArg(args, "total-tokens", inputTokens + outputTokens)),
    tool_calls: Math.max(0, numberArg(args, "tool-calls", 0)),
    retries: Math.max(0, numberArg(args, "retries", 0)),
    duration_ms: Math.max(0, numberArg(args, "duration-ms", 0)),
    result_ref: typeof args["result-ref"] === "string" ? args["result-ref"] : null,
    completed_at: new Date().toISOString(),
  });
  if (!result) throw new Error("eval run not found");
  json(result);
}

async function main(): Promise<void> {
  const { command, args } = parseCli(process.argv.slice(2));
  if (command === "help" || command === "--help" || command === "-h") return usage();
  const dbPath = path.resolve(stringArg(args, "db"));
  const store = new SqliteMetadataStore(dbPath);
  store.init();
  try {
    if (command === "bootstrap") await bootstrap(store, args);
    else if (command === "ingest") await ingest(store, args);
    else if (command === "generalize") await generalize(store, args);
    else if (command === "mechanism-neighbors") await mechanismNeighbors(store, args);
    else if (command === "mechanism-judge") await mechanismJudge(store, args);
    else if (command === "mechanism-group-generalize") await mechanismGroupGeneralize(store, args);
    else if (command === "approve-general") await approveGeneral(store, args);
    else if (command === "approve-general-batch") await approveGeneralBatch(store, args);
    else if (command === "context") await context(store, args);
    else if (command === "mark-used") await markUsed(store, args);
    else if (command === "validate") await validate(store, args);
    else if (command === "eval-start") await evalStart(store, args);
    else if (command === "eval-complete") await evalComplete(store, args);
    else if (command === "receipt") {
      const receipt = await buildAssetReceipt(store, stringArg(args, "task-id"));
      if (args.format === "json") json(receipt);
      else process.stdout.write(`${renderReceiptMarkdown(receipt)}\n`);
    } else if (command === "report") {
      if (typeof args["task-id"] === "string" && typeof args.tasks === "string") {
        throw new Error("--task-id and --tasks cannot be used together");
      }
      const taskIds = typeof args.tasks === "string" ? readTaskIds(path.resolve(args.tasks)) : undefined;
      const allRuns = (await store.listAssetEvalRuns({}, { limit: 10000, offset: 0 })).items;
      const reportRun = typeof args["run-id"] === "string" ? await store.getAssetEvalRun(args["run-id"]) : null;
      if (typeof args["run-id"] === "string" && !reportRun) throw new Error("eval run not found");
      const runs = reportRun
        ? allRuns.filter((run) => run.eval_run_id === reportRun.eval_run_id || run.eval_run_id === reportRun.baseline_run_id)
        : taskIds ? allRuns.filter((run) => taskIds.has(run.task_id)) : allRuns;
      const receiptTaskId = reportRun?.task_id ?? (typeof args["task-id"] === "string" ? args["task-id"] : undefined);
      const receipt = receiptTaskId
        ? await buildAssetReceipt(store, receiptTaskId, reportRun?.eval_run_id)
        : undefined;
      const lifecycleSummary = receipt?.summary ?? await buildAssetLifecycleSummary(
        store,
        taskIds ? [...taskIds] : undefined,
      );
      const output = path.resolve(stringArg(args, "output"));
      writeFileSync(output, renderTeamAssetHtmlReport(runs, receipt, lifecycleSummary));
      json({
        output,
        eval_runs: runs.length,
        task_id: receipt?.taskId ?? null,
        eval_run_id: reportRun?.eval_run_id ?? null,
        task_filter: typeof args.tasks === "string" ? path.resolve(args.tasks) : null,
      });
    } else throw new Error(`unknown command: ${command}`);
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`team-assets: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
