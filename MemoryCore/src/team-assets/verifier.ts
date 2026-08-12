import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ExtractedAssetCandidate, NormalizedTrajectory, VerifiedAssetCandidate } from "./types.js";
import { buildHistoricalChangeEvidence } from "./historical-change.js";
import { isTeamGeneralApplicability } from "./applicability.js";

function hashCandidate(candidate: ExtractedAssetCandidate, historicalChange: VerifiedAssetCandidate["historicalChange"]): string {
  return createHash("sha256").update(JSON.stringify({
    kind: candidate.kind,
    claim: candidate.claim,
    applicability: candidate.applicability,
    playbook: candidate.playbook,
    mechanismSignature: candidate.mechanismSignature,
    sources: [...candidate.sourceEventIds].sort(),
    historicalChange,
  })).digest("hex");
}

function pathInside(root: string, candidatePath: string): string | null {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(root, candidatePath);
  return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`) ? resolved : null;
}

export function verifyExtractedAsset(
  trajectory: NormalizedTrajectory,
  candidate: ExtractedAssetCandidate,
  repositoryRoot?: string,
): VerifiedAssetCandidate {
  const events = new Map(trajectory.events.map((event) => [event.eventId, event]));
  // Exact diffs remain provenance for generalized knowledge, but must not be
  // injected as if paths and edits transferred to another repository.
  const historicalChange = isTeamGeneralApplicability(candidate.applicability)
    ? undefined
    : buildHistoricalChangeEvidence(trajectory, candidate);
  const warnings: string[] = [];
  const sourceRefsExist = candidate.sourceEventIds.length > 0 && candidate.sourceEventIds.every((eventId) => events.has(eventId));
  if (!sourceRefsExist) warnings.push("one_or_more_source_events_missing");

  const tests = candidate.testEvidence ?? [];
  const testsVerified = tests.length > 0 && tests.every((test) => {
    const event = events.get(test.eventId);
    const referenceArtifact = [
      "accepted_historical_patch",
      "accepted_historical_test_patch",
      "reference_test_contract",
    ].includes(event?.toolName ?? "");
    return test.passed && event?.role === "tool" && event.exitCode === 0 && !referenceArtifact;
  });
  if (tests.length > 0 && !testsVerified) warnings.push("claimed_test_result_not_machine_verified");

  const solutionLike = ["historical_solution", "skill", "workflow"].includes(candidate.kind);
  const referenceOnlySource = trajectory.metadata.source_type === "swebench_reference";
  const citesSubmittedPatch = candidate.sourceEventIds.some((eventId) => {
    const event = events.get(eventId);
    return event != null && /(?:^|\n)diff --git\s|\bsubmit\b/i.test(event.content);
  });
  const citesSuccessfulValidation = !referenceOnlySource && tests.some((test) => (
    test.passed && events.has(test.eventId)
  ));
  const sourceOutcomeVerified = trajectory.resolved === true
    && solutionLike
    && (Boolean(historicalChange) || citesSubmittedPatch || citesSuccessfulValidation);
  if (referenceOnlySource && sourceOutcomeVerified && !testsVerified) {
    warnings.push("accepted_reference_patch_not_executable_test_verified");
  }

  const paths = [...new Set([
    ...(candidate.applicability.paths ?? []),
    ...(candidate.playbook?.targetPaths ?? []),
  ])];
  let repositoryPathsVerified = paths.length === 0;
  if (paths.length > 0 && repositoryRoot) {
    repositoryPathsVerified = paths.every((candidatePath) => {
      const safePath = pathInside(repositoryRoot, candidatePath);
      return safePath != null && existsSync(safePath);
    });
    if (!repositoryPathsVerified) warnings.push("one_or_more_repository_paths_missing");
  } else if (paths.length > 0) {
    warnings.push("repository_paths_not_checked");
  }

  let evidenceState: VerifiedAssetCandidate["evidenceState"] = sourceRefsExist
    ? testsVerified || (sourceOutcomeVerified && !referenceOnlySource)
      ? "test_validated"
      : "source_verified"
    : "candidate";
  if (
    trajectory.resolved !== true
    && solutionLike
    && evidenceState !== "test_validated"
  ) {
    evidenceState = "candidate";
    warnings.push("source_task_not_resolved");
  }
  return {
    ...candidate,
    historicalChange,
    contentHash: hashCandidate(candidate, historicalChange),
    evidenceState,
    verification: {
      sourceRefsExist,
      testsVerified,
      sourceOutcomeVerified,
      repositoryPathsVerified,
      acceptedChangeVerified: Boolean(historicalChange),
      warnings,
    },
  };
}
