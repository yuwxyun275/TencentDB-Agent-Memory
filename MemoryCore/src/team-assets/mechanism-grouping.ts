import { createHash } from "node:crypto";
import type { MechanismPairJudgment } from "./mechanism-judge.js";
import type { MechanismLabelPair } from "./mechanism-similarity.js";

export interface JudgedMechanismPair extends MechanismLabelPair {
  judgment: MechanismPairJudgment;
}

export interface MechanismCandidateGroup {
  groupId: string;
  assetIds: string[];
  repositories: string[];
  independentSources: string[];
  edgeCount: number;
  similarity: { min: number; average: number; max: number };
  confidence: { min: number; average: number; max: number };
  eligible: boolean;
  rejectionReasons: string[];
}

export interface MechanismGroupingResult {
  positiveEdges: number;
  positiveAssets: number;
  groups: MechanismCandidateGroup[];
  eligibleGroups: MechanismCandidateGroup[];
}

function average(values: number[]): number {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

/**
 * Builds connected candidate components from pair judgments. Components are
 * only proposal inputs: a second group-level judge must split/reject bridges
 * before any team-general candidate is created.
 */
export function buildMechanismCandidateGroups(
  rows: JudgedMechanismPair[],
  options: {
    minConfidence?: number;
    minIndependentSources?: number;
    minRepositories?: number;
  } = {},
): MechanismGroupingResult {
  const minConfidence = options.minConfidence ?? 0.8;
  const minIndependentSources = Math.max(2, options.minIndependentSources ?? 3);
  const minRepositories = Math.max(2, options.minRepositories ?? 2);
  const positive = rows.filter((row) => (
    row.judgment.label === "same_mechanism" && row.judgment.confidence >= minConfidence
  ));
  const parent = new Map<string, string>();
  const metadata = new Map<string, MechanismLabelPair["left"]>();
  const find = (id: string): string => {
    if (!parent.has(id)) parent.set(id, id);
    const current = parent.get(id)!;
    if (current !== id) parent.set(id, find(current));
    return parent.get(id)!;
  };
  const union = (left: string, right: string): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };
  for (const row of positive) {
    metadata.set(row.left.asset_id, row.left);
    metadata.set(row.right.asset_id, row.right);
    union(row.left.asset_id, row.right.asset_id);
  }
  const componentIds = new Map<string, string[]>();
  for (const assetId of parent.keys()) {
    const root = find(assetId);
    componentIds.set(root, [...(componentIds.get(root) ?? []), assetId]);
  }
  const groups = [...componentIds.values()].map((assetIds) => {
    const sortedAssetIds = [...assetIds].sort();
    const memberSet = new Set(sortedAssetIds);
    const edges = positive.filter((row) => (
      memberSet.has(row.left.asset_id) && memberSet.has(row.right.asset_id)
    ));
    const repositories = [...new Set(sortedAssetIds.map((id) => metadata.get(id)!.repository))].sort();
    const independentSources = [...new Set(sortedAssetIds.map((id) => metadata.get(id)!.independent_source))].sort();
    const similarities = edges.map((edge) => edge.similarity);
    const confidences = edges.map((edge) => edge.judgment.confidence);
    const rejectionReasons: string[] = [];
    if (independentSources.length < minIndependentSources) rejectionReasons.push("insufficient_independent_sources");
    if (repositories.length < minRepositories) rejectionReasons.push("insufficient_repository_diversity");
    return {
      groupId: createHash("sha256").update(sortedAssetIds.join("\u0000")).digest("hex").slice(0, 20),
      assetIds: sortedAssetIds,
      repositories,
      independentSources,
      edgeCount: edges.length,
      similarity: {
        min: Math.min(...similarities),
        average: average(similarities),
        max: Math.max(...similarities),
      },
      confidence: {
        min: Math.min(...confidences),
        average: average(confidences),
        max: Math.max(...confidences),
      },
      eligible: rejectionReasons.length === 0,
      rejectionReasons,
    };
  }).sort((left, right) => right.assetIds.length - left.assetIds.length || left.groupId.localeCompare(right.groupId));
  return {
    positiveEdges: positive.length,
    positiveAssets: parent.size,
    groups,
    eligibleGroups: groups.filter((group) => group.eligible),
  };
}
