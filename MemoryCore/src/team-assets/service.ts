import type { IMetadataStore } from "../metadata/store/interface.js";
import { withSpan } from "../core/report/trace-middleware.js";
import {
  buildContextPackage,
  minimalGateReasons,
  rerankerShortlistGateReasons,
} from "./context-builder.js";
import { decideAdaptiveContext, type AdaptiveContextPolicyOptions } from "./adaptive-policy.js";
import {
  applyRerankerResult,
  applyRerankerUnavailable,
  applyTaskPlanEvidenceGate,
  isRerankerApproved,
} from "./rerank-policy.js";
import {
  applyRelevanceRankerResult,
  applyRelevanceRankerUnavailable,
} from "./relevance-ranker-policy.js";
import { TeamAssetRetriever, type TeamAssetRetrieverOptions } from "./retriever.js";
import type {
  AssetCandidateRanker,
  AssetCandidateReranker,
  AssetContextPackage,
  AssetContextStrategy,
  AssetSelectionCandidate,
  CodingTaskContext,
} from "./types.js";

export interface TeamAssetContextServiceOptions extends TeamAssetRetrieverOptions {
  /** Fast relevance-only Qwen reranker applied to the three fused pools. */
  relevanceRanker?: AssetCandidateRanker;
  relevanceRankerTopN?: number;
  relevanceRankerMinimumScore?: number;
  reranker?: AssetCandidateReranker;
  rerankerCandidateLimit?: number;
  adaptiveBudget?: boolean;
  adaptivePolicy?: AdaptiveContextPolicyOptions;
  /**
   * Static task descriptions that already prescribe a patch require stronger
   * evidence. Runtime retrieval can disable this gate after the agent has
   * observed concrete repository evidence; the semantic verifier remains the
   * final fail-closed decision point.
   */
  taskPlanEvidenceGate?: boolean;
  /** Additional fail-closed policy for a specific injection channel. */
  candidateGate?: (candidate: AssetSelectionCandidate, task: CodingTaskContext) => string[];
  /** Channel-specific final minimal-context gate. Defaults to the global gate. */
  minimalGate?: (candidate: AssetSelectionCandidate, task: CodingTaskContext) => string[];
}

export class TeamAssetContextService {
  private readonly retriever: TeamAssetRetriever;
  private readonly relevanceRanker?: AssetCandidateRanker;
  private readonly relevanceRankerTopN: number;
  private readonly relevanceRankerMinimumScore: number;
  private readonly reranker?: AssetCandidateReranker;
  private readonly rerankerCandidateLimit: number;
  private readonly adaptiveBudget: boolean;
  private readonly adaptivePolicy: AdaptiveContextPolicyOptions;
  private readonly taskPlanEvidenceGate: boolean;
  private readonly candidateGate?: TeamAssetContextServiceOptions["candidateGate"];
  private readonly minimalGate: NonNullable<TeamAssetContextServiceOptions["minimalGate"]>;

  constructor(
    private readonly store: IMetadataStore,
    options: TeamAssetContextServiceOptions = {},
  ) {
    this.retriever = new TeamAssetRetriever(store, options);
    this.relevanceRanker = options.relevanceRanker;
    this.relevanceRankerTopN = options.relevanceRankerTopN ?? 20;
    // Qwen is a relative candidate ranker, not the final applicability judge.
    // An absolute provider score must not veto a candidate unless a caller has
    // explicitly calibrated and configured such a threshold.
    this.relevanceRankerMinimumScore = options.relevanceRankerMinimumScore ?? 0;
    this.reranker = options.reranker;
    this.rerankerCandidateLimit = options.rerankerCandidateLimit ?? 20;
    this.adaptiveBudget = options.adaptiveBudget ?? false;
    this.adaptivePolicy = options.adaptivePolicy ?? {};
    this.taskPlanEvidenceGate = options.taskPlanEvidenceGate ?? true;
    this.candidateGate = options.candidateGate;
    this.minimalGate = options.minimalGate ?? ((candidate) => minimalGateReasons(candidate));
  }

  async buildForTask(
    task: CodingTaskContext,
    actorId = "context-engine",
    strategy: AssetContextStrategy = "minimal",
    traceId?: string,
    cacheScope = actorId,
  ): Promise<AssetContextPackage> {
    return withSpan("team_assets.context.build", {
      "team_asset.team_id": task.teamId,
      "team_asset.task_id": task.taskId,
      "team_asset.repository": task.repository ?? "",
      "team_asset.strategy": strategy,
      "team_asset.token_budget": task.tokenBudget,
      "team_asset.max_assets": task.maxAssets ?? 0,
      "team_asset.context_phase": task.contextPhase ?? "task",
    }, async (span) => {
    const retrieval = await this.retriever.retrieveResult(task, cacheScope);
    const candidates = retrieval.candidates;
    const eventTraceId = traceId || span.spanContext?.().traceId || undefined;
    span.setAttribute("team_asset.cache.status", retrieval.cache.status);
    span.setAttribute("team_asset.recalled", candidates.length);
    if (this.candidateGate) {
      for (const candidate of candidates) {
        candidate.blockedReasons.push(...this.candidateGate(candidate, task));
      }
    }
    if (strategy === "oracle") {
      const oracleIds = new Set(task.oracleAssetIds ?? []);
      if (task.oracleAssetIds === undefined) throw new Error(`oracle task ${task.taskId} has no reviewed asset assignment`);
      const found = new Set(candidates.map((candidate) => candidate.asset.asset_id));
      const missing = [...oracleIds].filter((assetId) => !found.has(assetId));
      if (missing.length > 0) {
        throw new Error(`oracle task ${task.taskId} references unavailable assets: ${missing.join(", ")}`);
      }
      for (const candidate of candidates) {
        if (!oracleIds.has(candidate.asset.asset_id)) candidate.blockedReasons.push("not_in_oracle_assignment");
      }
    }
    if (strategy === "minimal" && this.taskPlanEvidenceGate) applyTaskPlanEvidenceGate(task.query, candidates);
    const hardGateEligible = candidates.filter((candidate) => candidate.blockedReasons.length === 0).length;
    let relevanceRankerCandidates: AssetSelectionCandidate[] = [];
    let relevanceRankerUsage: AssetContextPackage["relevanceRankerUsage"];
    let relevanceRankerError: string | undefined;
    if ((strategy === "minimal" || strategy === "ranked") && this.relevanceRanker) {
      relevanceRankerCandidates = candidates.filter((candidate) => candidate.blockedReasons.length === 0);
      try {
        const ranked = await this.relevanceRanker.rank(
          task,
          relevanceRankerCandidates,
          this.relevanceRankerTopN,
        );
        relevanceRankerUsage = ranked.usage;
        applyRelevanceRankerResult(
          candidates,
          relevanceRankerCandidates,
          ranked,
          this.relevanceRankerMinimumScore,
        );
      } catch (error) {
        relevanceRankerError = error instanceof Error ? error.message : String(error);
        if (strategy === "ranked") {
          throw new Error(`Qwen ranked Top-K is unavailable: ${relevanceRankerError}`);
        }
        applyRelevanceRankerUnavailable(candidates);
      }
    }
    const staticGateEligible = strategy === "minimal"
      ? candidates.filter((candidate) => (
        candidate.blockedReasons.length === 0 && this.minimalGate(candidate, task).length === 0
      )).length
      : hardGateEligible;
    let shortlist: AssetSelectionCandidate[] = [];
    let rerankUsage: AssetContextPackage["rerankUsage"];
    let rerankError: string | undefined;
    if (strategy === "minimal" && this.reranker) {
      const hasRelevanceRanker = Boolean(this.relevanceRanker);
      shortlist = candidates
        .filter((candidate) => (
          candidate.blockedReasons.length === 0
          && (
            hasRelevanceRanker
              ? candidate.relevanceRankerScore !== undefined
              : (
                candidate.features.relevance >= 0.25
                && rerankerShortlistGateReasons(candidate).length === 0
              )
          )
        ))
        .sort((left, right) => (
          (right.relevanceRankerScore ?? -1) - (left.relevanceRankerScore ?? -1)
          || right.selectionScore - left.selectionScore
        ))
        .slice(0, this.rerankerCandidateLimit);
      try {
        const reranked = await this.reranker.rerank(task, shortlist);
        rerankUsage = reranked.usage;
        applyRerankerResult(candidates, shortlist, reranked);
      } catch (error) {
        rerankError = error instanceof Error ? error.message : String(error);
        // The safe fallback for minimal context is zero injection. A failed
        // judge must never silently let broad first-stage matches through.
        applyRerankerUnavailable(candidates);
      }
    }
    const eligible = candidates.filter((candidate) => (
      candidate.blockedReasons.length === 0
      && (strategy !== "minimal" || this.minimalGate(candidate, task).length === 0)
    ));
    const policyDecision = decideAdaptiveContext(
      task,
      eligible,
      strategy,
      this.adaptiveBudget || strategy === "oracle"
        ? this.adaptivePolicy
        : {
          lowConfidence: 0,
          mediumConfidence: 0,
          highConfidence: 0,
          highBudget: task.tokenBudget,
          highMaxAssets: task.maxAssets,
        },
    );
    const effectiveTask: CodingTaskContext = {
      ...task,
      tokenBudget: policyDecision.tokenBudget,
      // Minimal context is deliberately capped at three final assets. The
      // semantic judge may approve more candidates, but the coding agent must
      // receive only the smallest actionable set. Full/oracle controls retain
      // their explicit limits for evaluation.
      maxAssets: strategy === "minimal"
        ? Math.min(3, policyDecision.maxAssets)
        : policyDecision.maxAssets,
    };
    for (const candidate of candidates) {
      await this.store.appendAssetEvent({
        asset_id: candidate.asset.asset_id,
        task_id: task.taskId,
        event_type: "recalled",
        actor_id: actorId,
        trace_id: eventTraceId,
        relevance_score: candidate.features.relevance,
        selection_score: candidate.selectionScore,
        token_cost: candidate.features.tokenCost,
        detail_json: JSON.stringify({
          blocked_reasons: candidate.blockedReasons,
          features: candidate.features,
          learned_score: candidate.learnedScore,
          code_graph_nodes: candidate.codeGraphNodes,
          judgment: candidate.judgment,
          scope_level: candidate.scopeLevel,
          retrieval_pool: candidate.retrievalPool,
          retrieval_view: candidate.retrievalView,
          pool_rank: candidate.poolRank,
          rrf_score: candidate.rrfScore,
          relevance_ranker_score: candidate.relevanceRankerScore,
          policy_decision: policyDecision,
        }),
      });
    }
    const contextPackage = buildContextPackage(
      effectiveTask,
      candidates,
      strategy,
      (candidate) => this.minimalGate(candidate, task),
    );
    contextPackage.policyDecision = policyDecision;
    contextPackage.relevanceRankerUsage = relevanceRankerUsage;
    contextPackage.relevanceRankerError = relevanceRankerError;
    contextPackage.rerankUsage = rerankUsage;
    contextPackage.rerankError = rerankError;
    contextPackage.cache = retrieval.cache;
    contextPackage.selectionFunnel = {
      recalled: candidates.length,
      hardGateEligible,
      staticGateEligible,
      relevanceRankerCandidates: relevanceRankerCandidates.length,
      relevanceRankerSelected: candidates.filter((candidate) => candidate.relevanceRankerScore !== undefined).length,
      rerankerShortlisted: shortlist.length,
      rerankerJudged: candidates.filter((candidate) => Boolean(candidate.judgment)).length,
      rerankerRelevant: candidates.filter((candidate) => candidate.judgment?.relevant === true).length,
      rerankerActionable: candidates.filter(isRerankerApproved).length,
      selected: contextPackage.selected.length,
    };
    for (const item of contextPackage.selected) {
      await this.store.appendAssetEvent({
        asset_id: item.assetId,
        task_id: task.taskId,
        event_type: "selected",
        actor_id: actorId,
        trace_id: eventTraceId,
        selection_score: item.selectionScore,
        token_cost: item.estimatedTokens,
      });
    }
    span.setAttribute("team_asset.selected", contextPackage.selected.length);
    span.setAttribute("team_asset.estimated_tokens", contextPackage.estimatedTokens);
    span.setAttribute("team_asset.policy_tier", contextPackage.policyDecision?.tier ?? "none");
    return contextPackage;
    });
  }

  async markInjected(contextPackage: AssetContextPackage, actorId = "codebuddy-proxy", traceId?: string): Promise<void> {
    for (const item of contextPackage.selected) {
      await this.store.appendAssetEvent({
        asset_id: item.assetId,
        task_id: contextPackage.taskId,
        event_type: "injected",
        actor_type: "system",
        actor_id: actorId,
        trace_id: traceId,
        token_cost: item.estimatedTokens,
      });
    }
  }
}
