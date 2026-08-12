import type { AssetRankResult, AssetSelectionCandidate } from "./types.js";

export function applyRelevanceRankerResult(
  candidates: AssetSelectionCandidate[],
  rankedCandidates: AssetSelectionCandidate[],
  result: AssetRankResult,
  minimumScore = 0,
): void {
  const rankedInputIds = new Set(rankedCandidates.map((candidate) => candidate.asset.asset_id));
  const selectedIds = new Set(result.orderedAssetIds);
  for (const candidate of candidates) {
    const assetId = candidate.asset.asset_id;
    if (!rankedInputIds.has(assetId)) continue;
    if (!selectedIds.has(assetId)) {
      candidate.blockedReasons.push("relevance_reranker_not_top_n");
      continue;
    }
    const score = result.scores.get(assetId);
    if (score === undefined) {
      candidate.blockedReasons.push("relevance_reranker_missing_score");
      continue;
    }
    candidate.relevanceRankerScore = score;
    if (score < minimumScore) {
      candidate.blockedReasons.push("relevance_reranker_below_threshold");
      continue;
    }
    // Qwen establishes relevance ordering, while the deterministic score keeps
    // trust, compatibility and token cost visible in the final decision.
    const normalizedScore = Math.max(0, Math.min(1, score));
    candidate.selectionScore = Math.round((normalizedScore * 70 + candidate.selectionScore * 0.3) * 100) / 100;
  }
}

export function applyRelevanceRankerUnavailable(candidates: AssetSelectionCandidate[]): void {
  // Current-project and approved shared assets retain the deterministic
  // fallback. Cross-project transfer fails closed without semantic reranking.
  for (const candidate of candidates) {
    if (candidate.retrievalPool === "cross_project_abstract") {
      candidate.blockedReasons.push("cross_project_relevance_reranker_unavailable");
    }
  }
}
