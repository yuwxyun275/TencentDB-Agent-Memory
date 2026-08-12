import type { EmbeddingService } from "../core/store/embedding.js";
import type { IMetadataStore } from "../metadata/store/interface.js";
import type { AssetEntity, AssetEventEntity, AssetSourceEntity } from "../metadata/types.js";
import { assetScopeLevel, normalizeAssetApplicability, repositoryApplies } from "./applicability.js";
import { scoreBm25 } from "./bm25.js";
import { matchAssetCodeGraph } from "./code-graph.js";
import { estimateTokens } from "./context-builder.js";
import { normalizeExecutablePlaybook, playbookActionability, renderPlaybookSearchText } from "./executable-asset.js";
import { normalizeHistoricalChangeEvidence } from "./historical-change.js";
import type { AssetFeatureRanker } from "./learning-to-rank.js";
import { normalizeMechanismSignature, renderMechanismSignature } from "./mechanism.js";
import {
  decodeFloat32Base64,
  hashMechanismEmbeddingInput,
  MECHANISM_EMBEDDING_PROMPT_VERSION,
  renderMechanismEmbeddingInput,
  renderMechanismQueryInput,
} from "./mechanism-similarity.js";
import { reciprocalRankFusion, type RankedItem } from "./rrf.js";
import type { AssetCacheResult, AssetRetrievalCache } from "./retrieval-cache.js";
import {
  calculateSelectionScore,
  evidenceTrust,
  freshnessScore,
  hardGateAsset,
  pathMatchScore,
  versionCompatibilityScore,
  type BaselineWeights,
} from "./scoring.js";
import {
  buildTaskRetrievalQuery,
  domainMatchedTerms,
  domainMatchScore,
  extractTaskSignals,
  signalMatchScore,
  symptomMatchScore,
  taskTypeMatchScore,
} from "./task-signals.js";
import type {
  AssetApplicability,
  AssetMechanismSignature,
  AssetRetrievalPool,
  AssetRetrievalView,
  AssetScopeLevel,
  AssetSelectionCandidate,
  CodingTaskContext,
  ExecutableAssetPlaybook,
} from "./types.js";

export interface TeamAssetRetrieverOptions {
  embedding?: EmbeddingService;
  weights?: BaselineWeights;
  ranker?: AssetFeatureRanker;
  /** Maximum BM25+embedding RRF results retained from each retrieval pool. */
  poolSize?: number;
  /** Standard RRF smoothing constant. */
  rrfK?: number;
  /**
   * Retain every usable current-repository asset instead of only the
   * first-stage Top K. This is reserved for the repository-dump stress
   * control; production retrieval should leave it disabled.
   */
  includeAllCurrentProject?: boolean;
  /** Called before ranking. The HTTP layer should bind this to the existing ACL service. */
  canUseAsset?: (assetId: string) => boolean | Promise<boolean>;
  /** Optional time/branch provenance gate. One usable source is sufficient. */
  canUseAssetSource?: (source: AssetSourceEntity, task: CodingTaskContext) => boolean | Promise<boolean>;
  /** Optional read-through cache. The scope must include the authenticated caller. */
  cache?: AssetRetrievalCache;
  /**
   * Optional production prefilter. It returns a tenant-scoped asset id set so
   * large teams do not require a full metadata scan before hybrid ranking.
   */
  candidateProvider?: AssetCandidateProvider;
}

export interface AssetCandidateProvider {
  findCandidateAssetIds(task: CodingTaskContext, limit: number): Promise<string[]>;
}

export interface TeamAssetRetrievalResult {
  candidates: AssetSelectionCandidate[];
  cache: Pick<AssetCacheResult, "status" | "key">;
}

interface RetrievalRecord {
  asset: AssetEntity;
  revision: NonNullable<Awaited<ReturnType<IMetadataStore["getLatestAssetRevision"]>>>;
  sources: Awaited<ReturnType<IMetadataStore["listAssetSources"]>>["items"];
  events: Awaited<ReturnType<IMetadataStore["listAssetEvents"]>>["items"];
  applicability: AssetApplicability;
  candidateApplicability: AssetApplicability;
  playbook?: ExecutableAssetPlaybook;
  candidatePlaybook?: ExecutableAssetPlaybook;
  mechanismSignature?: AssetMechanismSignature;
  historicalChange?: AssetSelectionCandidate["historicalChange"];
  scopeLevel: AssetScopeLevel;
  retrievalPool: AssetRetrievalPool;
  retrievalView: AssetRetrievalView;
  searchText: string;
  sourceUnavailable: boolean;
  scopeBlockedReasons: string[];
}

async function hasUsableSource(
  sources: AssetSourceEntity[],
  task: CodingTaskContext,
  predicate?: TeamAssetRetrieverOptions["canUseAssetSource"],
): Promise<boolean> {
  if (!predicate) return true;
  for (const source of sources) {
    if (await predicate(source, task)) return true;
  }
  return false;
}

function safeJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function cosine(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let l2Left = 0;
  let l2Right = 0;
  for (let i = 0; i < left.length; i += 1) {
    dot += left[i] * right[i];
    l2Left += left[i] ** 2;
    l2Right += right[i] ** 2;
  }
  const denominator = Math.sqrt(l2Left) * Math.sqrt(l2Right);
  return denominator === 0 ? 0 : Math.max(0, Math.min(1, dot / denominator));
}

function historicalEffect(events: AssetEventEntity[]): number {
  const positive = events.filter((event) => event.event_type === "validated" || event.event_type === "contributed").length;
  const negative = events.filter((event) => event.event_type === "corrected").length;
  return (positive + 1) / (positive + negative + 2);
}

function abstractPlaybook(signature?: AssetMechanismSignature): ExecutableAssetPlaybook | undefined {
  if (!signature) return undefined;
  return {
    symptoms: [signature.trigger],
    steps: [signature.action],
    tests: [signature.validation],
    avoid: signature.boundary ? [signature.boundary] : undefined,
    expectedOutcome: signature.novelty,
  };
}

function abstractApplicability(applicability: AssetApplicability): AssetApplicability {
  return {
    scopeLevel: "project",
    taskTypes: applicability.taskTypes,
    prerequisites: applicability.prerequisites,
    risks: applicability.risks,
  };
}

function scopeBoundaryReasons(
  scopeLevel: AssetScopeLevel,
  applicability: AssetApplicability,
  task: CodingTaskContext,
): string[] {
  if (scopeLevel === "product" && applicability.products?.length) {
    if (!task.productId) return ["product_scope_unknown"];
    if (!applicability.products.includes(task.productId)) return ["product_scope_mismatch"];
  }
  if (scopeLevel === "organization" && applicability.organizations?.length) {
    if (!task.organizationId) return ["organization_scope_unknown"];
    if (!applicability.organizations.includes(task.organizationId)) return ["organization_scope_mismatch"];
  }
  return [];
}

function retrievalPlacement(
  applicability: AssetApplicability,
  task: CodingTaskContext,
  mechanismSignature?: AssetMechanismSignature,
): {
  scopeLevel: AssetScopeLevel;
  retrievalPool: AssetRetrievalPool;
  retrievalView: AssetRetrievalView;
} | undefined {
  const scopeLevel = assetScopeLevel(applicability);
  if (scopeLevel !== "project") {
    return { scopeLevel, retrievalPool: "approved_shared", retrievalView: "shared_asset" };
  }
  if (repositoryApplies(applicability, task.repository)) {
    return { scopeLevel, retrievalPool: "current_project", retrievalView: "project_detail" };
  }
  // Cross-project L1 assets are eligible only through an explicitly extracted,
  // repository-independent mechanism view. Detailed claims and paths stay out.
  if (!mechanismSignature) return undefined;
  return { scopeLevel, retrievalPool: "cross_project_abstract", retrievalView: "cross_project_abstract" };
}

function rankedItems(scores: Map<string, number>, limit: number): RankedItem[] {
  return [...scores]
    .filter(([, score]) => Number.isFinite(score) && score > 0)
    .map(([id, score]) => ({ id, score }))
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .slice(0, limit);
}

export class TeamAssetRetriever {
  private readonly documentEmbeddingCache = new Map<string, Float32Array>();
  private embeddingCacheWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: IMetadataStore,
    private readonly options: TeamAssetRetrieverOptions = {},
  ) {}

  private async listAllAssets(teamId: string): Promise<AssetEntity[]> {
    const assets: AssetEntity[] = [];
    const pageSize = 250;
    for (let offset = 0; ; offset += pageSize) {
      const page = await this.store.listAssetsByTeam(teamId, { limit: pageSize, offset });
      assets.push(...page.items);
      if (assets.length >= page.total || page.items.length === 0) break;
    }
    return assets;
  }

  private async listCandidateAssets(task: CodingTaskContext): Promise<AssetEntity[]> {
    if (!this.options.candidateProvider) return this.listAllAssets(task.teamId);
    const ids = await this.options.candidateProvider.findCandidateAssetIds(
      task,
      Math.max(50, (this.options.poolSize ?? 50) * 4),
    );
    const assets = await Promise.all(ids.map((assetId) => this.store.getAssetById(assetId)));
    // The provider is only a performance hint. This team check keeps the
    // metadata store as the final authority if an index row is stale.
    return assets.filter((asset): asset is AssetEntity => Boolean(asset && asset.team_id === task.teamId));
  }

  private async embedDocuments(texts: string[], embedder: EmbeddingService): Promise<Float32Array[]> {
    const update = this.embeddingCacheWrite.then(async () => {
      const missing = [...new Set(texts.filter((text) => !this.documentEmbeddingCache.has(text)))];
      if (missing.length === 0) return;
      const vectors = await embedder.embedBatch(missing);
      missing.forEach((text, index) => this.documentEmbeddingCache.set(text, vectors[index]));
    });
    // Keep future writes usable if an optional embedding call fails. The
    // current caller still receives the error and falls back to BM25.
    this.embeddingCacheWrite = update.catch(() => undefined);
    await update;
    return texts.map((text) => this.documentEmbeddingCache.get(text) as Float32Array);
  }

  async retrieve(task: CodingTaskContext, cacheScope = "anonymous"): Promise<AssetSelectionCandidate[]> {
    return (await this.retrieveResult(task, cacheScope)).candidates;
  }

  async retrieveResult(task: CodingTaskContext, cacheScope = "anonymous"): Promise<TeamAssetRetrievalResult> {
    if (!this.options.cache) {
      return {
        candidates: await this.retrieveUncached(task),
        cache: { status: "disabled", key: "" },
      };
    }
    const result = await this.options.cache.getOrLoad(
      task,
      cacheScope,
      () => this.retrieveUncached(task),
    );
    return {
      candidates: result.candidates,
      cache: { status: result.status, key: result.key },
    };
  }

  private async retrieveUncached(task: CodingTaskContext): Promise<AssetSelectionCandidate[]> {
    const extractedSignals = extractTaskSignals(task.query);
    const suppliedSignals = extractTaskSignals([...(task.symbols ?? []), ...(task.errors ?? [])].join(" "));
    const repositoryTerms = new Set((task.repository ?? "").toLowerCase().split(/[\/_.-]+/).filter(Boolean));
    const signals = {
      ...extractedSignals,
      taskType: task.taskType ?? extractedSignals.taskType,
      paths: [...new Set([...(task.paths ?? []), ...extractedSignals.paths])],
      symbols: [...new Set([...(task.symbols ?? []), ...extractedSignals.symbols])],
      errors: [...new Set([...(task.errors ?? []), ...extractedSignals.errors])],
      strongTerms: [...new Set([...extractedSignals.strongTerms, ...suppliedSignals.strongTerms])],
      domainTerms: extractedSignals.domainTerms.filter((term) => !repositoryTerms.has(term)),
    };
    const retrievalQuery = buildTaskRetrievalQuery(task.query, signals);
    const abstractRetrievalQuery = [
      task.query.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "",
      signals.domainTerms.join(" "),
      signals.strongTerms.join(" "),
      signals.errors.join(" "),
      signals.symptomTerms.join(" "),
    ].filter(Boolean).join("\n");
    const assets = await this.listCandidateAssets(task);
    const records: RetrievalRecord[] = [];

    for (const asset of assets) {
      const revision = await this.store.getLatestAssetRevision(asset.asset_id);
      if (!revision) continue;
      if (this.options.canUseAsset && !(await this.options.canUseAsset(asset.asset_id))) continue;
      const sources = (await this.store.listAssetSources(asset.asset_id, { limit: 100, offset: 0 })).items;
      const sourceUnavailable = !(await hasUsableSource(sources, task, this.options.canUseAssetSource));
      const events = (await this.store.listAssetEvents({ asset_id: asset.asset_id }, { limit: 1000, offset: 0 })).items;
      const applicability = normalizeAssetApplicability(safeJson<AssetApplicability>(revision.applicability_json, {}));
      const revisionMetadata = safeJson<{
        playbook?: unknown;
        historicalChange?: unknown;
        mechanismSignature?: unknown;
      }>(revision.metadata_json, {});
      const playbook = normalizeExecutablePlaybook(revisionMetadata.playbook);
      const historicalChange = normalizeHistoricalChangeEvidence(revisionMetadata.historicalChange);
      const mechanismSignature = normalizeMechanismSignature(revisionMetadata.mechanismSignature);
      const placement = retrievalPlacement(applicability, task, mechanismSignature);
      if (!placement) continue;
      const isAbstract = placement.retrievalView === "cross_project_abstract";
      const candidatePlaybook = isAbstract ? abstractPlaybook(mechanismSignature) : playbook;
      const candidateApplicability = isAbstract ? abstractApplicability(applicability) : applicability;
      const searchText = isAbstract
        ? renderMechanismSignature(mechanismSignature)
        : [
          asset.name,
          asset.description,
          revision.claim,
          revision.evidence_summary,
          renderPlaybookSearchText(playbook),
          renderMechanismSignature(mechanismSignature),
        ].filter(Boolean).join("\n");
      if (!searchText.trim()) continue;
      const scopeBlockedReasons = scopeBoundaryReasons(placement.scopeLevel, applicability, task);
      if (
        placement.retrievalPool === "approved_shared"
        && !["test_validated", "reviewed", "authoritative"].includes(revision.evidence_state)
      ) {
        scopeBlockedReasons.push("shared_asset_not_approved");
      }
      records.push({
        asset,
        revision,
        sources,
        events,
        applicability,
        candidateApplicability,
        playbook,
        candidatePlaybook,
        mechanismSignature,
        historicalChange: isAbstract ? undefined : historicalChange,
        scopeLevel: placement.scopeLevel,
        retrievalPool: placement.retrievalPool,
        retrievalView: placement.retrievalView,
        searchText,
        sourceUnavailable,
        scopeBlockedReasons,
      });
    }

    const lexical = new Map<string, number>();
    const semantic = new Map<string, number>();
    const embedder = this.options.embedding;
    if (embedder?.isReady() && records.length > 0) {
      try {
        const detailedRecords = records.filter((record) => record.retrievalView !== "cross_project_abstract");
        const abstractRecords = records.filter((record) => record.retrievalView === "cross_project_abstract");
        const queryInputs = [
          ...(detailedRecords.length > 0 ? [retrievalQuery] : []),
          ...(abstractRecords.length > 0 ? [renderMechanismQueryInput(abstractRetrievalQuery)] : []),
        ];
        const queryVectors = await Promise.all(queryInputs.map((input) => embedder.embed(input)));
        let queryIndex = 0;
        if (detailedRecords.length > 0) {
          const queryVector = queryVectors[queryIndex++];
          const documentVectors = await this.embedDocuments(
            detailedRecords.map((record) => record.searchText),
            embedder,
          );
          detailedRecords.forEach((record, index) => (
            semantic.set(record.asset.asset_id, cosine(queryVector, documentVectors[index]))
          ));
        }
        if (abstractRecords.length > 0) {
          const queryVector = queryVectors[queryIndex];
          const { provider, model } = embedder.getProviderInfo();
          const dimensions = embedder.getDimensions();
          const cachedPage = await this.store.listAssetMechanismEmbeddings(
            {
              provider,
              model,
              dimensions,
              prompt_version: MECHANISM_EMBEDDING_PROMPT_VERSION,
            },
            { limit: 100_000, offset: 0 },
          );
          const cachedByRevision = new Map(cachedPage.items.map((item) => [
            `${item.asset_id}\u0000${item.revision_id}`,
            item,
          ]));
          const missingRecords: RetrievalRecord[] = [];
          const missingInputs: string[] = [];
          for (const record of abstractRecords) {
            const inputText = renderMechanismEmbeddingInput(record.mechanismSignature as AssetMechanismSignature);
            const cached = cachedByRevision.get(`${record.asset.asset_id}\u0000${record.revision.revision_id}`);
            if (cached?.input_hash === hashMechanismEmbeddingInput(inputText)) {
              try {
                const vector = decodeFloat32Base64(cached.vector_base64, dimensions);
                semantic.set(record.asset.asset_id, cosine(queryVector, vector));
                continue;
              } catch {
                // Corrupt or dimension-mismatched cache entries fall back to the provider.
              }
            }
            missingRecords.push(record);
            missingInputs.push(inputText);
          }
          if (missingRecords.length > 0) {
            const vectors = await this.embedDocuments(missingInputs, embedder);
            missingRecords.forEach((record, index) => (
              semantic.set(record.asset.asset_id, cosine(queryVector, vectors[index]))
            ));
          }
        }
      } catch {
        // Embeddings are optional. Every pool retains a BM25-only fallback.
      }
    }

    const poolSize = Math.max(1, this.options.poolSize ?? 20);
    const rrfK = Math.max(1, this.options.rrfK ?? 60);
    const poolRank = new Map<string, number>();
    const rrfScores = new Map<string, number>();
    const selectedIds = new Set<string>();
    const pools: AssetRetrievalPool[] = ["current_project", "approved_shared", "cross_project_abstract"];
    for (const pool of pools) {
      const poolRecords = records.filter((record) => record.retrievalPool === pool);
      if (poolRecords.length === 0) continue;
      const poolLexical = scoreBm25(
        pool === "cross_project_abstract" ? abstractRetrievalQuery : retrievalQuery,
        poolRecords.map((record) => ({ id: record.asset.asset_id, text: record.searchText })),
      );
      poolLexical.forEach((score, id) => lexical.set(id, score));
      const lexicalList = rankedItems(poolLexical, poolSize);
      const semanticList = rankedItems(
        new Map(poolRecords.map((record) => [record.asset.asset_id, semantic.get(record.asset.asset_id) ?? 0])),
        poolSize,
      );
      const lists = [lexicalList, semanticList].filter((list) => list.length > 0);
      if (lists.length === 0) continue;
      const fused = reciprocalRankFusion(lists, { k: rrfK });
      [...fused]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .slice(0, poolSize)
        .forEach(([id, score], index) => {
          selectedIds.add(id);
          poolRank.set(id, index + 1);
          rrfScores.set(id, score);
        });
    }

    if (this.options.includeAllCurrentProject) {
      let fallbackRank = poolSize;
      for (const record of records) {
        if (record.retrievalPool !== "current_project") continue;
        selectedIds.add(record.asset.asset_id);
        if (!poolRank.has(record.asset.asset_id)) {
          fallbackRank += 1;
          poolRank.set(record.asset.asset_id, fallbackRank);
          rrfScores.set(record.asset.asset_id, 0);
        }
      }
    }

    const selectedRecords = records.filter((record) => selectedIds.has(record.asset.asset_id));
    const projectRecords = selectedRecords.filter((record) => record.retrievalPool === "current_project");
    const repositorySourceCount = new Set(projectRecords.map((record) => record.asset.source_ref ?? record.asset.asset_id)).size;
    const distinctiveThreshold = Math.max(1, Math.floor(repositorySourceCount * 0.15));
    const domainDocumentFrequency = new Map(signals.domainTerms.map((term) => [
      term,
      new Set(projectRecords
        .filter((record) => domainMatchedTerms({ ...signals, domainTerms: [term] }, record.searchText).length > 0)
        .map((record) => record.asset.source_ref ?? record.asset.asset_id)).size,
    ]));

    return selectedRecords.map((record) => {
      const lexicalRelevance = lexical.get(record.asset.asset_id) ?? 0;
      const semanticRelevance = semantic.get(record.asset.asset_id) ?? 0;
      const relevance = semantic.size > 0
        ? lexicalRelevance * 0.6 + semanticRelevance * 0.4
        : lexicalRelevance;
      const isAbstract = record.retrievalView === "cross_project_abstract";
      const assetSignalText = isAbstract
        ? record.searchText
        : [record.searchText, JSON.stringify(record.candidateApplicability.paths ?? [])].join("\n");
      const codeGraph = isAbstract
        ? { score: 0, matchedNodes: [] }
        : matchAssetCodeGraph(signals, record.candidateApplicability, record.candidatePlaybook);
      const matchedDomainTerms = domainMatchedTerms(signals, record.searchText);
      const distinctiveDomainMatchCount = record.retrievalPool === "current_project"
        ? matchedDomainTerms.filter((term) => {
          const frequency = domainDocumentFrequency.get(term) ?? 0;
          return frequency > 0 && frequency <= distinctiveThreshold;
        }).length
        : 0;
      const features = {
        lexicalRelevance,
        semanticRelevance,
        relevance,
        trust: evidenceTrust(record.revision.evidence_state, record.sources.length),
        pathMatch: isAbstract ? 0 : pathMatchScore(signals.paths, record.candidateApplicability.paths),
        codeGraphMatch: codeGraph.score,
        actionability: playbookActionability(record.candidatePlaybook),
        signalMatch: signalMatchScore(signals, assetSignalText),
        domainMatch: domainMatchScore(signals, record.searchText),
        domainMatchCount: matchedDomainTerms.length,
        distinctiveDomainMatchCount,
        taskTypeMatch: taskTypeMatchScore(signals.taskType, record.candidateApplicability),
        symptomMatch: symptomMatchScore(signals, record.searchText),
        versionCompatibility: isAbstract
          ? 0.5
          : versionCompatibilityScore(task.version, record.candidateApplicability.versions),
        freshness: freshnessScore(record.asset.updated_at),
        historicalEffect: historicalEffect(record.events),
        tokenCost: estimateTokens(record.searchText),
      };
      const blockedReasons = hardGateAsset(
        record.asset,
        record.revision.evidence_state,
        task,
        record.applicability,
        { allowRepositoryMismatch: isAbstract },
      );
      blockedReasons.push(...record.scopeBlockedReasons);
      if (record.sourceUnavailable) blockedReasons.push("source_not_available_at_task_commit");
      if (task.excludedAssetIds?.includes(record.asset.asset_id)) blockedReasons.push("counterfactual_exclusion");
      const baselineScore = calculateSelectionScore(features, task.tokenBudget, this.options.weights);
      const learnedScore = this.options.ranker?.score(features, baselineScore);
      return {
        asset: record.asset,
        revision: record.revision,
        sources: record.sources,
        applicability: record.candidateApplicability,
        playbook: record.candidatePlaybook,
        mechanismSignature: record.mechanismSignature,
        historicalChange: record.historicalChange,
        features,
        selectionScore: learnedScore ?? baselineScore,
        learnedScore,
        scopeLevel: record.scopeLevel,
        retrievalPool: record.retrievalPool,
        retrievalView: record.retrievalView,
        poolRank: poolRank.get(record.asset.asset_id),
        rrfScore: rrfScores.get(record.asset.asset_id),
        searchText: record.searchText,
        codeGraphNodes: codeGraph.matchedNodes,
        blockedReasons: [...new Set(blockedReasons)],
      } satisfies AssetSelectionCandidate;
    });
  }
}
