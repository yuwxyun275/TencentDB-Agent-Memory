import { hasConcreteImplementationPlan } from "./task-signals.js";
import type { AssetRerankResult, AssetSelectionCandidate } from "./types.js";

const SOLUTION_LIKE_KINDS = new Set(["historical_solution", "failure_pattern", "code_knowledge"]);
const WEAK_HISTORICAL_EVIDENCE = new Set(["candidate", "source_verified"]);
const MIN_RERANKER_CONFIDENCE = 0.8;

export function isRerankerApproved(candidate: AssetSelectionCandidate): boolean {
  const judgment = candidate.judgment;
  if (!judgment) return false;
  const relationshipApproved = judgment.relationship === undefined
    || judgment.relationship === "exact_problem"
    || judgment.relationship === "same_mechanism";
  return judgment.relevant
    && judgment.addsNewInformation
    && judgment.changesAction
    && judgment.novelAspects.length > 0
    && Boolean(judgment.expectedActionChange)
    && judgment.confidence >= MIN_RERANKER_CONFIDENCE
    && relationshipApproved
    && judgment.utilityType !== "none";
}

export function applyTaskPlanEvidenceGate(query: string, candidates: AssetSelectionCandidate[]): void {
  if (!hasConcreteImplementationPlan(query)) return;
  for (const candidate of candidates) {
    if (
      WEAK_HISTORICAL_EVIDENCE.has(candidate.revision.evidence_state)
      && SOLUTION_LIKE_KINDS.has(candidate.revision.asset_kind)
    ) {
      candidate.blockedReasons.push("task_plan_requires_stronger_evidence");
    }
  }
}

export function applyRerankerResult(
  candidates: AssetSelectionCandidate[],
  shortlist: AssetSelectionCandidate[],
  result: AssetRerankResult,
): void {
  const shortlistedIds = new Set(shortlist.map((candidate) => candidate.asset.asset_id));
  for (const candidate of candidates) {
    if (!shortlistedIds.has(candidate.asset.asset_id)) {
      candidate.blockedReasons.push("semantic_reranker_not_shortlisted");
      continue;
    }
    const judgment = result.judgments.get(candidate.asset.asset_id);
    if (!judgment) {
      candidate.blockedReasons.push("semantic_reranker_missing_decision");
      continue;
    }
    candidate.judgment = judgment;
    if (!judgment.relevant || judgment.confidence < MIN_RERANKER_CONFIDENCE) {
      candidate.blockedReasons.push("semantic_reranker_rejected");
    } else if (
      judgment.relationship !== undefined
      && !["exact_problem", "same_mechanism"].includes(judgment.relationship)
    ) {
      candidate.blockedReasons.push("semantic_relationship_too_weak");
    } else if (!judgment.addsNewInformation || judgment.novelAspects.length === 0) {
      candidate.blockedReasons.push("no_marginal_information_gain");
    } else if (
      !judgment.changesAction
      || !judgment.expectedActionChange
      || judgment.utilityType === "none"
    ) {
      candidate.blockedReasons.push("no_expected_action_change");
    } else {
      candidate.selectionScore = Math.min(
        100,
        Math.round((candidate.selectionScore + judgment.confidence * 10) * 100) / 100,
      );
    }
  }
}

export function applyRerankerUnavailable(candidates: AssetSelectionCandidate[]): void {
  for (const candidate of candidates) candidate.blockedReasons.push("semantic_reranker_unavailable");
}
