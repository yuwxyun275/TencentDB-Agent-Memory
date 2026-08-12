import type {
  AdaptiveContextDecision,
  AssetContextStrategy,
  AssetSelectionCandidate,
  CodingTaskContext,
} from "./types.js";

export interface AdaptiveContextPolicyOptions {
  lowConfidence?: number;
  mediumConfidence?: number;
  highConfidence?: number;
  lowBudget?: number;
  mediumBudget?: number;
  highBudget?: number;
  lowMaxAssets?: number;
  mediumMaxAssets?: number;
  highMaxAssets?: number;
}

function confidenceOf(candidate: AssetSelectionCandidate): number {
  return Math.max(
    candidate.selectionScore / 100,
    candidate.judgment?.confidence ?? 0,
  );
}

export function decideAdaptiveContext(
  task: CodingTaskContext,
  eligible: AssetSelectionCandidate[],
  strategy: AssetContextStrategy,
  options: AdaptiveContextPolicyOptions = {},
): AdaptiveContextDecision {
  if (strategy === "full") {
    return {
      tier: "high",
      tokenBudget: task.tokenBudget,
      maxAssets: Number.MAX_SAFE_INTEGER,
      confidence: 1,
      reason: "full_context_control",
    };
  }
  if (strategy === "ranked") {
    return {
      tier: "high",
      tokenBudget: task.tokenBudget,
      maxAssets: task.maxAssets ?? 0,
      confidence: eligible.length > 0 ? 1 : 0,
      reason: "qwen_ranked_top_k_control",
    };
  }
  if (strategy === "oracle") {
    return {
      tier: "oracle",
      tokenBudget: task.tokenBudget,
      maxAssets: task.oracleAssetIds?.length ?? task.maxAssets ?? 0,
      confidence: 1,
      reason: task.excludedAssetIds?.length
        ? "frozen_counterfactual_assignment"
        : "human_reviewed_oracle_assignment",
    };
  }
  const confidence = eligible.length > 0 ? Math.max(...eligible.map(confidenceOf)) : 0;
  const low = options.lowConfidence ?? 0.62;
  const medium = options.mediumConfidence ?? 0.78;
  const high = options.highConfidence ?? 0.9;
  if (confidence < low) {
    return { tier: "none", tokenBudget: 0, maxAssets: 0, confidence, reason: "below_confidence_gate" };
  }
  if (confidence >= high) {
    return {
      tier: "high",
      tokenBudget: Math.min(task.tokenBudget, options.highBudget ?? 1_400),
      maxAssets: Math.min(task.maxAssets ?? 6, options.highMaxAssets ?? 6),
      confidence,
      reason: "high_confidence_actionable_asset",
    };
  }
  if (confidence >= medium) {
    return {
      tier: "medium",
      tokenBudget: Math.min(task.tokenBudget, options.mediumBudget ?? 900),
      maxAssets: Math.min(task.maxAssets ?? 4, options.mediumMaxAssets ?? 4),
      confidence,
      reason: "medium_confidence_actionable_asset",
    };
  }
  return {
    tier: "low",
    tokenBudget: Math.min(task.tokenBudget, options.lowBudget ?? 500),
    maxAssets: Math.min(task.maxAssets ?? 3, options.lowMaxAssets ?? 3),
    confidence,
    reason: "low_confidence_single_asset_probe",
  };
}
