export interface RankedItem {
  id: string;
  score: number;
}

/**
 * Reciprocal Rank Fusion combines independently calibrated result lists by
 * rank, so BM25 and embedding scores do not need to share a numeric scale.
 */
export function reciprocalRankFusion(
  lists: RankedItem[][],
  options: { k?: number; weights?: number[] } = {},
): Map<string, number> {
  const k = options.k ?? 60;
  const weights = options.weights ?? [];
  const fused = new Map<string, number>();
  lists.forEach((list, listIndex) => {
    const weight = weights[listIndex] ?? 1;
    [...list]
      .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
      .forEach((item, index) => {
        fused.set(item.id, (fused.get(item.id) ?? 0) + weight / (k + index + 1));
      });
  });
  return fused;
}
