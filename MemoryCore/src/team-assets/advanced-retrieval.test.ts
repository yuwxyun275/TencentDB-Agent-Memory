import { describe, expect, it } from "vitest";
import { decideAdaptiveContext } from "./adaptive-policy.js";
import { matchAssetCodeGraph } from "./code-graph.js";
import { planCounterfactualRuns } from "./counterfactual.js";
import { minimalGateReasons, rerankerShortlistGateReasons } from "./context-builder.js";
import {
  normalizeExecutablePlaybook,
  playbookActionability,
  renderPlaybookSearchText,
} from "./executable-asset.js";
import {
  LinearAssetRanker,
  trainPairwiseLinearRanker,
  type LearningToRankRow,
} from "./learning-to-rank.js";
import { indexOracleAssignments, normalizeOracleAssignment } from "./oracle.js";
import { extractTaskSignals } from "./task-signals.js";
import type { AssetSelectionCandidate, AssetSelectionFeatures, CodingTaskContext } from "./types.js";

function features(overrides: Partial<AssetSelectionFeatures> = {}): AssetSelectionFeatures {
  return {
    lexicalRelevance: 0,
    semanticRelevance: 0,
    relevance: 0,
    trust: 0.5,
    pathMatch: 0,
    codeGraphMatch: 0,
    actionability: 0,
    signalMatch: 0,
    domainMatch: 0,
    domainMatchCount: 0,
    distinctiveDomainMatchCount: 0,
    taskTypeMatch: 0,
    symptomMatch: -1,
    versionCompatibility: 0.5,
    freshness: 1,
    historicalEffect: 0.5,
    tokenCost: 100,
    ...overrides,
  };
}

function candidate(id: string, score: number, overrides: Partial<AssetSelectionFeatures> = {}): AssetSelectionCandidate {
  return {
    asset: { asset_id: id } as AssetSelectionCandidate["asset"],
    revision: {} as AssetSelectionCandidate["revision"],
    sources: [],
    applicability: {},
    features: features(overrides),
    selectionScore: score,
    blockedReasons: [],
  };
}

const task: CodingTaskContext = {
  taskId: "task-1",
  teamId: "team-1",
  query: "Fix authentication cache invalidation in src/auth/session.ts",
  tokenBudget: 800,
  maxAssets: 3,
};

describe("executable asset cards", () => {
  it("normalizes source-grounded action fields and measures actionability", () => {
    const playbook = normalizeExecutablePlaybook({
      symptoms: ["Authentication remains stale after login state changes."],
      target_paths: ["src/auth/session.ts"],
      target_symbols: ["clearSessionCache"],
      steps: ["Invalidate cache after the auth state changes."],
      tests: ["pytest tests/test_session.py"],
      avoid: ["Do not clear unrelated user caches."],
      expected_outcome: "The next request observes the new authentication state.",
    });
    expect(playbook?.targetPaths).toEqual(["src/auth/session.ts"]);
    expect(playbookActionability(playbook)).toBeGreaterThanOrEqual(0.8);
    expect(renderPlaybookSearchText(playbook)).toContain("clearSessionCache");
  });
});

describe("lightweight code graph", () => {
  it("prefers exact paths and symbols over unrelated files", () => {
    const signals = extractTaskSignals("Fix clearSessionCache in src/auth/session.ts");
    const related = matchAssetCodeGraph(signals, { paths: ["src/auth/session.ts"] }, {
      targetSymbols: ["clearSessionCache"],
    });
    const unrelated = matchAssetCodeGraph(signals, { paths: ["src/ui/chart.ts"] });
    expect(related.score).toBe(1);
    expect(related.matchedNodes).toContain("path:src/auth/session.ts");
    expect(unrelated.score).toBe(0);
  });
});

describe("adaptive context policy", () => {
  it("returns zero context for weak candidates and expands only for high confidence", () => {
    expect(decideAdaptiveContext(task, [candidate("weak", 40)], "minimal").tier).toBe("none");
    const decision = decideAdaptiveContext(task, [candidate("strong", 95)], "minimal");
    expect(decision).toMatchObject({ tier: "high", tokenBudget: 800, maxAssets: 3 });
  });

  it("preserves reviewed oracle assignments", () => {
    const decision = decideAdaptiveContext({ ...task, oracleAssetIds: ["a", "b"] }, [], "oracle");
    expect(decision).toMatchObject({ tier: "oracle", maxAssets: 2 });
  });
});

describe("semantic reranker gating", () => {
  it("lets a high Qwen score ground a mechanism-bearing current-project asset", () => {
    const item = candidate("current-project-qwen", 75, { relevance: 0.2 });
    item.revision = {
      asset_kind: "historical_solution",
      evidence_state: "source_verified",
    } as AssetSelectionCandidate["revision"];
    item.retrievalPool = "current_project";
    item.relevanceRankerScore = 0.95;
    item.mechanismSignature = {
      trigger: "A cache entry survives credential rotation.",
      rootCause: "Cache lifetime is not tied to credential generation.",
      action: "Invalidate the cache when credential generation changes.",
      validation: "Rotate credentials and verify the prior entry is rejected.",
    };
    expect(minimalGateReasons(item)).not.toContain("no_concrete_task_match");
  });

  it("lets the semantic judge inspect a strong same-mechanism candidate before final rejection", () => {
    const item = candidate("cross-version-regression", 61, {
      lexicalRelevance: 0.95,
      relevance: 0.95,
      actionability: 1,
      signalMatch: 0.6,
      domainMatch: 1,
      domainMatchCount: 5,
      distinctiveDomainMatchCount: 2,
      symptomMatch: 0,
      versionCompatibility: 0,
    });
    item.revision = {
      asset_kind: "historical_solution",
      evidence_state: "test_validated",
    } as AssetSelectionCandidate["revision"];
    item.applicability = { repositories: ["pytest-dev/pytest"] };

    expect(minimalGateReasons(item)).toEqual(expect.arrayContaining([
      "version_incompatible_asset",
      "symptom_mismatch",
    ]));
    expect(rerankerShortlistGateReasons(item)).toEqual([]);

    item.judgment = {
      relevant: true,
      addsNewInformation: true,
      changesAction: true,
      confidence: 0.93,
      reason: "The history covers the same unittest skip and --pdb teardown mechanism.",
      matchedAspects: ["unittest skip", "--pdb", "tearDown"],
      novelAspects: ["Cover both class-level and method-level skips."],
      expectedActionChange: "Reuse the regression-test shape and inspect the same runtest guard.",
      relationship: "same_mechanism",
      utilityType: "test_choice",
    };

    expect(minimalGateReasons(item)).toEqual([]);
  });

  it("never makes the reranker prefilter narrower than the final static gate", () => {
    const item = candidate("lexical-only", 72, {
      lexicalRelevance: 0.9,
      semanticRelevance: 0.75,
      relevance: 0.84,
      actionability: 1,
      signalMatch: 0,
      pathMatch: 0.3,
      domainMatch: 0.5,
      domainMatchCount: 2,
      distinctiveDomainMatchCount: 1,
    });
    item.revision = {
      asset_kind: "historical_solution",
      evidence_state: "test_validated",
    } as AssetSelectionCandidate["revision"];
    item.applicability = { repositories: ["pytest-dev/pytest"] };

    expect(minimalGateReasons(item)).toEqual([]);
    expect(rerankerShortlistGateReasons(item)).toEqual([]);
  });

  it("does not treat a nearby code-graph node as the same problem by itself", () => {
    const item = candidate("same-file-different-problem", 80, {
      lexicalRelevance: 0.8,
      semanticRelevance: 0.8,
      relevance: 0.8,
      pathMatch: 1,
      codeGraphMatch: 1,
      actionability: 1,
      domainMatchCount: 2,
      distinctiveDomainMatchCount: 0,
      signalMatch: 0,
      symptomMatch: 0.5,
    });
    item.revision = {
      asset_kind: "historical_solution",
      evidence_state: "test_validated",
    } as AssetSelectionCandidate["revision"];
    item.applicability = { repositories: ["astropy/astropy"], paths: ["astropy/units/core.py"] };

    expect(rerankerShortlistGateReasons(item)).toContain("insufficient_grounding_for_semantic_rerank");
  });
});

describe("lightweight learning to rank", () => {
  it("learns a deterministic pairwise preference without model fine-tuning", () => {
    const rows: LearningToRankRow[] = [
      {
        queryId: "q1",
        assetId: "positive",
        label: 1,
        features: features({ codeGraphMatch: 1, actionability: 1, pathMatch: 1, relevance: 0.9 }),
      },
      {
        queryId: "q1",
        assetId: "negative",
        label: 0,
        features: features({ codeGraphMatch: 0, actionability: 0, pathMatch: 0, relevance: 0.2 }),
      },
    ];
    const ranker = new LinearAssetRanker(trainPairwiseLinearRanker(rows, { epochs: 100 }));
    expect(ranker.score(rows[0].features, 50)).toBeGreaterThan(ranker.score(rows[1].features, 50));
  });
});

describe("oracle and counterfactual protocols", () => {
  it("requires reviewed oracle labels and rejects duplicate task assignments", () => {
    const assignment = normalizeOracleAssignment({
      task_id: "task-1",
      asset_ids: ["a", "a", "b"],
      rationale: "These assets contain the validated mechanism and test.",
      annotator: "reviewer-1",
      reviewed_at: "2026-08-09T00:00:00Z",
    });
    expect(assignment.assetIds).toEqual(["a", "b"]);
    expect(normalizeOracleAssignment({
      task_id: "task-with-no-relevant-assets",
      asset_ids: [],
      rationale: "No reviewed asset adds information beyond the task statement.",
      annotator: "reviewer-1",
      reviewed_at: "2026-08-09T00:00:00Z",
    }).assetIds).toEqual([]);
    expect(() => indexOracleAssignments([
      { ...assignment, task_id: "task-1" },
      { ...assignment, task_id: "task-1" },
    ])).toThrow(/duplicate/);
  });

  it("plans ablation only after an asset was used and its source run passed", () => {
    const plans = planCounterfactualRuns([
      { taskId: "passed", outcome: "resolved", selectedAssetIds: ["a", "b"], usedAssetIds: ["a"] },
      { taskId: "failed", outcome: "unresolved", selectedAssetIds: ["c"], usedAssetIds: ["c"] },
    ]);
    expect(plans).toEqual([expect.objectContaining({ taskId: "passed", ablateAssetId: "a" })]);
  });
});
