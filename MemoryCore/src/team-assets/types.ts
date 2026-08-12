import type {
  AssetEntity,
  AssetRevisionEntity,
  AssetSourceEntity,
  AssetEvidenceState,
  TeamAssetKind,
} from "../metadata/types.js";

export interface CodingTaskContext {
  taskId: string;
  query: string;
  teamId: string;
  /** Project boundary inside a team. Required by the production projection path. */
  projectId?: string;
  repository?: string;
  /** Optional product boundary used by product-level assets. */
  productId?: string;
  /** Optional organization boundary used by organization-level assets. */
  organizationId?: string;
  branch?: string;
  version?: string;
  /** Immutable repository snapshot used for time-respecting source eligibility. */
  baseCommit?: string;
  /** Task creation time used to prevent future issue/session evidence leakage. */
  createdAt?: string;
  paths?: string[];
  taskType?: CodingTaskType;
  symbols?: string[];
  errors?: string[];
  /** Distinguishes initial task retrieval from evidence-triggered runtime retrieval. */
  contextPhase?: "task" | "runtime";
  tokenBudget: number;
  maxAssets?: number;
  /** Human-reviewed upper-bound assets. Only used by the oracle evaluation mode. */
  oracleAssetIds?: string[];
  /** Assets removed by a counterfactual run. */
  excludedAssetIds?: string[];
}

export type CodingTaskType = "bug_fix" | "feature" | "test" | "docs" | "config" | "performance" | "unknown";

/** Governance boundary of an asset. This is independent from its retrieval view. */
export type AssetScopeLevel = "project" | "team" | "product" | "organization";

/** The three evidence pools used by online retrieval. */
export type AssetRetrievalPool = "current_project" | "approved_shared" | "cross_project_abstract";

/** Which representation of an asset is safe to expose to retrieval and injection. */
export type AssetRetrievalView = "project_detail" | "shared_asset" | "cross_project_abstract";

export interface CodingTaskSignals {
  taskType: CodingTaskType;
  paths: string[];
  symbols: string[];
  errors: string[];
  strongTerms: string[];
  /** Discriminative problem terms such as proxy/auth/407 or teardown/skip/pdb. */
  domainTerms: string[];
  /** Terms from explicit exception messages; empty means the task supplied no error signature. */
  symptomTerms: string[];
}

export interface AssetApplicability {
  /** Four-level governance scope. Legacy assetScope is still accepted below. */
  scopeLevel?: AssetScopeLevel;
  /** Whether the asset depends on one concrete repository or is generalized for reuse across repositories. */
  assetScope?: "project_specific" | "team_general";
  teams?: string[];
  products?: string[];
  organizations?: string[];
  repositories?: string[];
  paths?: string[];
  versions?: string[];
  taskTypes?: string[];
  prerequisites?: string[];
  risks?: string[];
}

/** A compact, source-grounded playbook that can directly change an agent action. */
export interface ExecutableAssetPlaybook {
  symptoms?: string[];
  targetPaths?: string[];
  targetSymbols?: string[];
  steps?: string[];
  tests?: string[];
  avoid?: string[];
  expectedOutcome?: string;
}

/** Repository-independent causal representation used for offline grouping, not direct injection. */
export interface AssetMechanismSignature {
  family?: string;
  trigger: string;
  rootCause: string;
  action: string;
  validation: string;
  boundary?: string;
  novelty?: string;
}

/** Exact, accepted historical change evidence. This is evidence, not a suggested patch. */
export interface HistoricalChangeEvidence {
  sourceEventId: string;
  testSourceEventId?: string;
  paths: string[];
  patchExcerpt: string;
  testExcerpt?: string;
}

/** One-factor-at-a-time calls derived from a current reproducer and an accepted historical test. */
export interface HistoricalRegressionIntersection {
  currentCall: string;
  priorCall: string;
  /** Metadata ownership inferred from an accepted historical implementation delta. */
  ownershipInvariant?: {
    sourceName: string;
    sourceArgumentPosition: number;
    metadataField: string;
    fallback: string;
  };
  variants: Array<{
    argumentPosition: number;
    call: string;
  }>;
}

export interface AssetSelectionFeatures {
  lexicalRelevance: number;
  semanticRelevance: number;
  relevance: number;
  trust: number;
  pathMatch: number;
  codeGraphMatch: number;
  actionability: number;
  signalMatch: number;
  domainMatch: number;
  domainMatchCount: number;
  distinctiveDomainMatchCount: number;
  taskTypeMatch: number;
  /** -1 means no task error signature; otherwise 0..1 measures explicit symptom overlap. */
  symptomMatch: number;
  versionCompatibility: number;
  freshness: number;
  historicalEffect: number;
  tokenCost: number;
}

export interface AssetSelectionCandidate {
  asset: AssetEntity;
  revision: AssetRevisionEntity;
  sources: AssetSourceEntity[];
  applicability: AssetApplicability;
  playbook?: ExecutableAssetPlaybook;
  mechanismSignature?: AssetMechanismSignature;
  historicalChange?: HistoricalChangeEvidence;
  features: AssetSelectionFeatures;
  selectionScore: number;
  /** Pool/view metadata makes cross-project transfer explicit and auditable. */
  scopeLevel?: AssetScopeLevel;
  retrievalPool?: AssetRetrievalPool;
  retrievalView?: AssetRetrievalView;
  poolRank?: number;
  rrfScore?: number;
  relevanceRankerScore?: number;
  /** Exact representation supplied to retrieval/reranking. */
  searchText?: string;
  learnedScore?: number;
  codeGraphNodes?: string[];
  blockedReasons: string[];
  judgment?: AssetRelevanceJudgment;
}

export interface AssetRelevanceJudgment {
  relevant: boolean;
  /** True only when the asset contributes useful information absent from the task statement. */
  addsNewInformation: boolean;
  /** Whether the new information changes a code, test, or risk-mitigation action. */
  changesAction: boolean;
  confidence: number;
  reason: string;
  matchedAspects: string[];
  novelAspects: string[];
  expectedActionChange?: string;
  /** Semantic relationship between the historical asset and the current task. */
  relationship?: "exact_problem" | "same_mechanism" | "same_component" | "superficial" | "unrelated";
  /** Concrete way the asset would change the coding-agent run. */
  utilityType?: "code_change" | "test_choice" | "risk_check" | "none";
  /** Short source-grounded fact supporting the judgment, not a free-form chain of thought. */
  evidenceFact?: string;
}

export interface AssetRerankUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  candidateCount: number;
}

export interface AssetRerankResult {
  judgments: Map<string, AssetRelevanceJudgment>;
  usage: AssetRerankUsage;
}

/** Relevance-only ranking result. It does not claim that an asset changed an action. */
export interface AssetRankResult {
  orderedAssetIds: string[];
  scores: Map<string, number>;
  usage: AssetRerankUsage;
}

export interface AssetCandidateRanker {
  rank(task: CodingTaskContext, candidates: AssetSelectionCandidate[], topN: number): Promise<AssetRankResult>;
}

export interface AssetCandidateReranker {
  rerank(task: CodingTaskContext, candidates: AssetSelectionCandidate[]): Promise<AssetRerankResult>;
}

export interface AssetContextItem {
  assetId: string;
  revision: number;
  kind: TeamAssetKind;
  title: string;
  claim: string;
  evidenceState: AssetEvidenceState;
  sourceRefs: string[];
  applicability: AssetApplicability;
  scopeLevel?: AssetScopeLevel;
  retrievalPool?: AssetRetrievalPool;
  retrievalView?: AssetRetrievalView;
  poolRank?: number;
  rrfScore?: number;
  relevanceRankerScore?: number;
  playbook?: ExecutableAssetPlaybook;
  selectionScore: number;
  estimatedTokens: number;
  risks: string[];
  selectionReason?: string;
  selectionConfidence?: number;
  novelAspects?: string[];
  /** Evidence-aligned subset of an asset used for runtime injection. */
  actionDeltas?: string[];
  /** A prior issue/PR explicitly referenced by the current task; context, not a fix instruction. */
  historicalContext?: string;
  historicalChange?: HistoricalChangeEvidence;
  regressionIntersection?: HistoricalRegressionIntersection;
  expectedActionChange?: string;
}

export interface AssetContextPackage {
  taskId: string;
  generatedAt: string;
  tokenBudget: number;
  estimatedTokens: number;
  recalled: number;
  selected: AssetContextItem[];
  rejected: Array<{ assetId: string; reasons: string[] }>;
  markdown: string;
  relevanceRankerUsage?: AssetRerankUsage;
  relevanceRankerError?: string;
  rerankUsage?: AssetRerankUsage;
  rerankError?: string;
  selectionFunnel?: AssetSelectionFunnel;
  policyDecision?: AdaptiveContextDecision;
  cache?: {
    status: "disabled" | "hit" | "miss" | "fallback";
    key: string;
  };
}

export type AssetContextStrategy = "minimal" | "ranked" | "full" | "oracle";

export interface AdaptiveContextDecision {
  tier: "none" | "low" | "medium" | "high" | "oracle";
  tokenBudget: number;
  maxAssets: number;
  confidence: number;
  reason: string;
}

export interface AssetSelectionFunnel {
  recalled: number;
  hardGateEligible: number;
  staticGateEligible: number;
  relevanceRankerCandidates?: number;
  relevanceRankerSelected?: number;
  rerankerShortlisted: number;
  rerankerJudged: number;
  rerankerRelevant: number;
  rerankerActionable: number;
  selected: number;
}

export interface TrajectoryEvent {
  eventId: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  exitCode?: number;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

export interface NormalizedTrajectory {
  trajectoryId: string;
  repository?: string;
  issue?: string;
  version?: string;
  events: TrajectoryEvent[];
  patch?: string;
  resolved?: boolean;
  metadata: Record<string, unknown>;
}

export interface ExtractedAssetCandidate {
  kind: TeamAssetKind;
  title: string;
  claim: string;
  applicability: AssetApplicability;
  playbook?: ExecutableAssetPlaybook;
  mechanismSignature?: AssetMechanismSignature;
  sourceEventIds: string[];
  evidenceSummary?: string;
  testEvidence?: Array<{ eventId: string; command?: string; passed: boolean }>;
  extractionRubric?: {
    faithfulness: number;
    specificity: number;
    applicability: number;
    actionability: number;
  };
  risks?: string[];
}

export interface VerifiedAssetCandidate extends ExtractedAssetCandidate {
  contentHash: string;
  evidenceState: AssetEvidenceState;
  historicalChange?: HistoricalChangeEvidence;
  verification: {
    sourceRefsExist: boolean;
    testsVerified: boolean;
    sourceOutcomeVerified: boolean;
    repositoryPathsVerified: boolean;
    acceptedChangeVerified: boolean;
    warnings: string[];
  };
}
