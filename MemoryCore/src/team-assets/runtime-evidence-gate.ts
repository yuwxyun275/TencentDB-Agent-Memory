import type { AssetSelectionCandidate, CodingTaskContext } from "./types.js";
import { minimalGateReasons } from "./context-builder.js";
import { hasConcreteImplementationPlan } from "./task-signals.js";
import { explicitlyReferencesAssetSource } from "./source-lineage.js";
import { tokenize } from "./tokenizer.js";

const SOLUTION_KINDS = new Set(["historical_solution", "failure_pattern", "code_knowledge"]);
const DIRECT_SOLUTION_KINDS = new Set(["historical_solution", "code_knowledge"]);
const RUNTIME_KINDS = new Set([...SOLUTION_KINDS, "test_strategy", "project_convention"]);
const STRONG_EVIDENCE = new Set(["test_validated", "reviewed", "authoritative"]);
const CONSTRAINT_STOP_WORDS = new Set([
  "asking", "change", "code", "current", "django", "implementation", "intend", "intending",
  "proposing", "should", "trying", "would",
]);

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function hasObservedAssetPath(candidate: AssetSelectionCandidate, task: CodingTaskContext): boolean {
  const observed = new Set((task.paths ?? []).map(normalizePath));
  return [
    ...(candidate.applicability.paths ?? []),
    ...(candidate.playbook?.targetPaths ?? []),
  ].some((value) => observed.has(normalizePath(value)));
}

function candidateActionText(candidate: AssetSelectionCandidate): string {
  return [
    candidate.asset.name,
    candidate.revision.claim,
    ...(candidate.playbook?.steps ?? []),
    ...(candidate.playbook?.avoid ?? []),
  ].join(" ").toLowerCase();
}

function conflictsWithExplicitTaskConstraint(
  candidate: AssetSelectionCandidate,
  task: CodingTaskContext,
): boolean {
  const assetTokens = new Set(tokenize(candidateActionText(candidate)));
  const clauses = [
    ...task.query.matchAll(/\b(?:i|we)\s+(?:am|are)?\s*(?:not|never)\s+(?:asking|proposing|suggesting|trying|intending)\s+to\s+([^.!?\n]{3,180})/gi),
    ...task.query.matchAll(/\b(?:must|should)\s+not\s+([^.!?\n]{3,180})/gi),
  ];
  return clauses.some((match) => {
    const terms = tokenize(match[1]).filter((term) => (
      term.length >= 4 && !CONSTRAINT_STOP_WORDS.has(term)
    ));
    return terms.filter((term) => assetTokens.has(term)).length >= 2;
  });
}

/**
 * A runtime observation makes a path trustworthy, not every historical fact
 * about that path. Injection therefore also requires a mechanism-level signal.
 */
export function runtimeEvidenceGate(
  candidate: AssetSelectionCandidate,
  _task: CodingTaskContext,
): string[] {
  const reasons: string[] = [];
  const kind = candidate.revision.asset_kind;
  const { features } = candidate;
  const lineageGrounded = explicitlyReferencesAssetSource(candidate, _task);
  if (!RUNTIME_KINDS.has(kind)) reasons.push("runtime_asset_kind_not_actionable");
  if (!hasObservedAssetPath(candidate, _task)) reasons.push("runtime_path_not_observed");
  const mechanismGrounded =
    lineageGrounded
    || features.signalMatch >= 0.1
    || features.distinctiveDomainMatchCount >= 1;
  if (!mechanismGrounded) reasons.push("runtime_mechanism_not_observed");
  if (
    DIRECT_SOLUTION_KINDS.has(kind)
    && !lineageGrounded
    && hasConcreteImplementationPlan(_task.query ?? "")
  ) {
    reasons.push("runtime_task_already_prescribes_fix");
  }
  if (conflictsWithExplicitTaskConstraint(candidate, _task)) {
    reasons.push("runtime_conflicts_with_task_constraint");
  }
  if (SOLUTION_KINDS.has(kind) && !STRONG_EVIDENCE.has(candidate.revision.evidence_state)) {
    reasons.push("runtime_solution_not_test_validated");
  }
  return reasons;
}

/**
 * Git ancestry is enforced before this gate. With an exact observed path and
 * strong evidence, the source commit is a better compatibility signal than a
 * free-form release label such as "3.2" versus "4.2".
 */
export function runtimeMinimalGateReasons(
  candidate: AssetSelectionCandidate,
  task: CodingTaskContext,
): string[] {
  const reasons = minimalGateReasons(candidate);
  const mayCrossReleaseLabel =
    hasObservedAssetPath(candidate, task)
    && STRONG_EVIDENCE.has(candidate.revision.evidence_state)
    && (
      candidate.features.signalMatch >= 0.1
      || candidate.features.distinctiveDomainMatchCount >= 1
    );
  return mayCrossReleaseLabel
    ? reasons.filter((reason) => reason !== "version_incompatible_asset")
    : reasons;
}
