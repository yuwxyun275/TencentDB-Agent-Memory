import type { AssetEntity, AssetEvidenceState } from "../metadata/types.js";
import type { AssetApplicability, AssetSelectionFeatures, CodingTaskContext } from "./types.js";
import { repositoryApplies } from "./applicability.js";

export interface BaselineWeights {
  relevance: number;
  trust: number;
  pathMatch: number;
  codeGraphMatch: number;
  actionability: number;
  signalMatch: number;
  domainMatch: number;
  distinctiveDomainMatch: number;
  taskTypeMatch: number;
  versionCompatibility: number;
  freshness: number;
  historicalEffect: number;
  tokenPenalty: number;
}

export const DEFAULT_BASELINE_WEIGHTS: BaselineWeights = {
  relevance: 0.20,
  trust: 0.12,
  pathMatch: 0.07,
  codeGraphMatch: 0.15,
  actionability: 0.08,
  signalMatch: 0.08,
  domainMatch: 0.12,
  distinctiveDomainMatch: 0.10,
  taskTypeMatch: 0.03,
  versionCompatibility: 0.05,
  freshness: 0.01,
  historicalEffect: 0.01,
  tokenPenalty: 0.08,
};

const TRUST_BY_STATE: Record<AssetEvidenceState, number> = {
  candidate: 0.10,
  source_verified: 0.40,
  test_validated: 0.80,
  reviewed: 0.88,
  authoritative: 1,
  corrected: 0,
  deprecated: 0,
};

export function evidenceTrust(state: AssetEvidenceState, sourceCount: number): number {
  return Math.min(1, TRUST_BY_STATE[state] + Math.min(0.08, Math.max(0, sourceCount - 1) * 0.02));
}

export function freshnessScore(updatedAt: string, now = new Date()): number {
  const ageDays = Math.max(0, (now.getTime() - new Date(updatedAt).getTime()) / 86_400_000);
  return Math.max(0, 1 - ageDays / 365);
}

export function pathMatchScore(taskPaths: string[] = [], assetPaths: string[] = []): number {
  // Missing path evidence is unknown, not a partial match. The previous
  // 0.4/0.5 defaults systematically promoted generic assets.
  if (assetPaths.length === 0 || taskPaths.length === 0) return 0;
  const normalizedTask = taskPaths.map((path) => path.replace(/^\.\//, ""));
  const scores = assetPaths.map((assetPath) => {
    const normalized = assetPath.replace(/^\.\//, "").replace(/\*+$/, "").replace(/\/$/, "");
    let best = 0;
    for (const taskPath of normalizedTask) {
      if (taskPath === normalized) best = Math.max(best, 1);
      else if (normalized.includes(".") && taskPath.includes(".") && taskPath.split("/").slice(0, -1).join("/") === normalized.split("/").slice(0, -1).join("/")) {
        const directoryDepth = normalized.split("/").length - 1;
        best = Math.max(best, directoryDepth >= 2 ? 0.3 : 0.1);
      } else if (taskPath.startsWith(`${normalized}/`) || normalized.startsWith(`${taskPath}/`)) {
        best = Math.max(best, 0.25);
      }
    }
    return best;
  });
  return scores.reduce((sum, score) => sum + score, 0) / Math.max(1, scores.length);
}

function majorVersion(value: string): number | undefined {
  const match = value.match(/\d+/);
  return match ? Number(match[0]) : undefined;
}

export function versionCompatibilityScore(taskVersion?: string, assetVersions: string[] = []): number {
  if (!taskVersion || assetVersions.length === 0) return 0.5;
  if (assetVersions.some((version) => version === "*" || /\b(?:all|any)\b/i.test(version))) return 0.8;
  if (assetVersions.some((version) => version.trim() === taskVersion.trim())) return 1;
  const taskMajor = majorVersion(taskVersion);
  const assetMajors = assetVersions.map(majorVersion).filter((value): value is number => value !== undefined);
  if (taskMajor === undefined || assetMajors.length === 0) return 0.3;
  const distance = Math.min(...assetMajors.map((value) => Math.abs(value - taskMajor)));
  if (distance === 0) return 0.9;
  if (distance === 1) return 0.3;
  return 0;
}

export function hardGateAsset(
  asset: AssetEntity,
  evidenceState: AssetEvidenceState,
  task: CodingTaskContext,
  applicability: AssetApplicability,
  options: { allowRepositoryMismatch?: boolean } = {},
): string[] {
  const reasons: string[] = [];
  if (["deprecated", "archived", "failed"].includes(asset.status)) reasons.push(`asset_status:${asset.status}`);
  if (evidenceState === "candidate") reasons.push("unverified_candidate_asset");
  if (["corrected", "deprecated"].includes(evidenceState)) reasons.push(`evidence_state:${evidenceState}`);
  if (asset.expires_at && new Date(asset.expires_at).getTime() <= Date.now()) reasons.push("expired");
  if (!options.allowRepositoryMismatch && !repositoryApplies(applicability, task.repository)) {
    reasons.push("repository_mismatch");
  }
  return reasons;
}

export function calculateSelectionScore(
  features: AssetSelectionFeatures,
  tokenBudget: number,
  weights: BaselineWeights = DEFAULT_BASELINE_WEIGHTS,
): number {
  const normalizedCost = Math.min(1, features.tokenCost / Math.max(1, tokenBudget));
  const weighted =
    features.relevance * weights.relevance
    + features.trust * weights.trust
    + features.pathMatch * weights.pathMatch
    + features.codeGraphMatch * weights.codeGraphMatch
    + features.actionability * weights.actionability
    + features.signalMatch * weights.signalMatch
    + features.domainMatch * weights.domainMatch
    + Math.min(1, features.distinctiveDomainMatchCount) * weights.distinctiveDomainMatch
    + features.taskTypeMatch * weights.taskTypeMatch
    + features.versionCompatibility * weights.versionCompatibility
    + features.freshness * weights.freshness
    + features.historicalEffect * weights.historicalEffect
    - normalizedCost * weights.tokenPenalty;
  return Math.round(Math.max(0, Math.min(1, weighted)) * 10000) / 100;
}
