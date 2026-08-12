import { renderPlaybookSearchText } from "./executable-asset.js";
import type {
  AssetContextItem,
  AssetContextPackage,
  AssetContextStrategy,
  AssetSelectionCandidate,
  CodingTaskContext,
} from "./types.js";
import { isTeamGeneralApplicability } from "./applicability.js";
import { renderMechanismSignature } from "./mechanism.js";
import { isRerankerApproved } from "./rerank-policy.js";
import { explicitlyReferencesAssetSource } from "./source-lineage.js";
import { jaccardSimilarity, tokenize } from "./tokenizer.js";
import { deriveHistoricalRegressionIntersection } from "./regression-intersection.js";

const RUNTIME_ANCHOR_STOP_WORDS = new Set([
  "class", "code", "def", "error", "exception", "file", "from", "function", "import",
  "index", "interface", "lib", "models", "path", "python", "return", "src", "struct",
  "test", "tests", "warning",
]);

export function estimateTokens(text: string): number {
  const cjk = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  return Math.max(1, Math.ceil(cjk * 1.25 + (text.length - cjk) / 4));
}

function runtimeAnchors(task: CodingTaskContext): Set<string> {
  const values = [
    ...(task.paths ?? []).flatMap((value) => {
      const basename = value.replaceAll("\\", "/").split("/").at(-1) ?? value;
      return [basename, basename.replace(/\.[^.]+$/, "")];
    }),
    ...(task.symbols ?? []).flatMap((value) => [value, ...value.replace(/\(\)$/, "").split(".")]),
    ...(task.errors ?? []),
  ];
  return new Set(values.flatMap(tokenize).filter((token) => (
    token.length >= 3 && !RUNTIME_ANCHOR_STOP_WORDS.has(token)
  )));
}

function matchesRuntimeAnchors(value: string, anchors: Set<string>): boolean {
  return tokenize(value).some((token) => anchors.has(token));
}

function sliceRuntimePlaybook(
  playbook: AssetSelectionCandidate["playbook"],
  task: CodingTaskContext,
): AssetSelectionCandidate["playbook"] {
  if (!playbook || task.contextPhase !== "runtime") return playbook;
  const anchors = runtimeAnchors(task);
  if (anchors.size === 0) return playbook;
  const observedPaths = new Set((task.paths ?? []).map((value) => (
    value.replaceAll("\\", "/").replace(/^\.\//, "")
  )));
  const steps = (playbook.steps ?? []).filter((value) => matchesRuntimeAnchors(value, anchors)).slice(0, 2);
  const tests = (playbook.tests ?? []).filter((value) => matchesRuntimeAnchors(value, anchors));
  return {
    symptoms: (playbook.symptoms ?? []).filter((value) => matchesRuntimeAnchors(value, anchors)).slice(0, 1),
    targetPaths: (playbook.targetPaths ?? []).filter((value) => (
      observedPaths.has(value.replaceAll("\\", "/").replace(/^\.\//, ""))
    )),
    targetSymbols: (playbook.targetSymbols ?? []).filter((value) => matchesRuntimeAnchors(value, anchors)),
    steps,
    tests: (tests.length > 0 ? tests : playbook.tests ?? []).slice(0, 1),
    avoid: (playbook.avoid ?? []).filter((value) => matchesRuntimeAnchors(value, anchors)).slice(0, 1),
    expectedOutcome: playbook.expectedOutcome && matchesRuntimeAnchors(playbook.expectedOutcome, anchors)
      ? playbook.expectedOutcome
      : undefined,
  };
}

function toContextItem(candidate: AssetSelectionCandidate, task: CodingTaskContext): AssetContextItem {
  const crossProjectAbstract = candidate.retrievalView === "cross_project_abstract";
  const sourceRefs = candidate.sources.map((source) =>
    source.source_span ? `${source.source_uri}#${source.source_span}` : source.source_uri,
  );
  const referencedHistory = task.contextPhase === "runtime"
    && explicitlyReferencesAssetSource(candidate, task);
  const slicedPlaybook = sliceRuntimePlaybook(candidate.playbook, task);
  const playbook = referencedHistory && slicedPlaybook
    ? { ...slicedPlaybook, steps: [] }
    : slicedPlaybook;
  const regressionIntersection = referencedHistory && candidate.historicalChange?.testExcerpt
    ? deriveHistoricalRegressionIntersection(
      task.query,
      candidate.historicalChange.testExcerpt,
      [candidate.asset.name, candidate.revision.claim, renderPlaybookSearchText(playbook)].join("\n"),
      candidate.historicalChange.patchExcerpt,
    )
    : undefined;
  const actionDeltas = task.contextPhase === "runtime" ? playbook?.steps?.slice(0, 2) ?? [] : undefined;
  const risks = task.contextPhase === "runtime"
    ? (candidate.applicability.risks ?? []).filter((value) => matchesRuntimeAnchors(value, runtimeAnchors(task))).slice(0, 1)
    : candidate.applicability.risks ?? [];
  const estimatedTokens = estimateTokens([
    crossProjectAbstract ? `Cross-project mechanism: ${candidate.mechanismSignature?.family ?? candidate.revision.asset_kind}` : candidate.asset.name,
    crossProjectAbstract ? renderMechanismSignature(candidate.mechanismSignature) : candidate.revision.claim,
    renderPlaybookSearchText(playbook),
    sourceRefs.join(" "),
    referencedHistory ? candidate.historicalChange?.patchExcerpt ?? "" : "",
    referencedHistory ? candidate.historicalChange?.testExcerpt ?? "" : "",
    regressionIntersection ? JSON.stringify(regressionIntersection) : "",
  ].join("\n"));
  return {
    assetId: candidate.asset.asset_id,
    revision: candidate.revision.revision,
    kind: candidate.revision.asset_kind,
    title: crossProjectAbstract
      ? `Cross-project mechanism: ${candidate.mechanismSignature?.family ?? candidate.revision.asset_kind}`
      : candidate.asset.name,
    claim: crossProjectAbstract
      ? renderMechanismSignature(candidate.mechanismSignature)
      : candidate.revision.claim,
    evidenceState: candidate.revision.evidence_state,
    sourceRefs,
    applicability: candidate.applicability,
    scopeLevel: candidate.scopeLevel,
    retrievalPool: candidate.retrievalPool,
    retrievalView: candidate.retrievalView,
    poolRank: candidate.poolRank,
    rrfScore: candidate.rrfScore,
    relevanceRankerScore: candidate.relevanceRankerScore,
    playbook,
    selectionScore: candidate.selectionScore,
    estimatedTokens,
    risks: crossProjectAbstract
      ? [...new Set([...risks, "Cross-project abstract view: verify applicability against the current repository before adoption."])]
      : risks,
    selectionReason: candidate.judgment?.reason,
    selectionConfidence: candidate.judgment?.confidence,
    novelAspects: candidate.judgment?.novelAspects ?? [],
    actionDeltas,
    historicalContext: referencedHistory
      ? candidate.historicalChange
        ? "The current task explicitly references this accepted historical change."
        : candidate.revision.claim
      : undefined,
    historicalChange: referencedHistory ? candidate.historicalChange : undefined,
    regressionIntersection,
    expectedActionChange: referencedHistory ? undefined : candidate.judgment?.expectedActionChange,
  };
}

function renderRegressionContract(item: AssetContextItem): string {
  if (!item.historicalContext || !item.historicalChange) return "";
  const scope = item.playbook?.targetSymbols?.length
    ? `Keep the fix scoped to the originating symbol(s): ${item.playbook.targetSymbols.join(", ")}.`
    : item.playbook?.targetPaths?.length
      ? `Keep the fix scoped to the originating path(s): ${item.playbook.targetPaths.join(", ")}.`
      : "Keep the fix at the narrowest API boundary responsible for the regression.";
  const intersection = item.regressionIntersection;
  const ownership = intersection?.ownershipInvariant;
  const intersectionLines = intersection
    ? [
      "- Mandatory next action: run the derived one-factor cross call and add its focused assertion before any broader search:",
      `  Current: ${intersection.currentCall}`,
      `  Prior: ${intersection.priorCall}`,
      ...intersection.variants.map((variant) => (
        `  Cross, change only positional argument ${variant.argumentPosition}: ${variant.call}`
      )),
      ...(ownership ? [
        `- Accepted-delta invariant: output ${ownership.metadataField} belongs to positional argument ${ownership.sourceArgumentPosition} (${ownership.sourceName}); its missing-value fallback is ${ownership.fallback}.`,
        `- In a cross case where that owner is scalar, assert ${ownership.fallback} at every output metadata layer implicated by this issue; never inherit another input's sentinel.`,
        `- Make that check machine-verifiable with direct assertions for both result.${ownership.metadataField} and one result.<member-or-coordinate>.${ownership.metadataField}.`,
      ] : []),
      "- Adapt fixture names if needed, but preserve the one-factor substitution. A patch without this cross-case is not validated against the asset.",
    ]
    : [
      "- Test the Cartesian intersection of the prior edge case and the current symptom, not only each case separately.",
      "- Start from the current reproducer and replace exactly the historical edge-case role; keep every other role metadata-bearing with a distinct sentinel.",
    ];
  return [
    "Regression contract:",
    "- Preserve the prior accepted test while satisfying the current report.",
    "- Build an ownership matrix for each output layer (container, member, coordinate) using distinguishable metadata on every input.",
    ...intersectionLines,
    "- Keep every other semantic input metadata-bearing: collapsing it to a scalar removes the competing source and hides ownership leakage.",
    "- Metadata may come only from the API-designated source; if that source is scalar, keep it empty rather than inherit from another input.",
    `- ${scope}`,
    "- Do not change a shared downstream helper unless its direct callers require the same semantics.",
  ].join("\n");
}

export function renderCodeBuddyContext(
  items: AssetContextItem[],
  strategy: "minimal" | "full" = "minimal",
): string {
  if (items.length === 0) return "";
  if (strategy === "full") {
    const lines = [
      "<team_assets>",
      "Available team assets. Verify each asset against the current code before use and cite adopted assets as [asset:ID].",
    ];
    for (const item of items) {
      lines.push(
        "",
        `[asset:${item.assetId}@${item.revision}] ${item.title}`,
        `Type: ${item.kind} | Evidence: ${item.evidenceState} | Selection score: ${item.selectionScore}`,
        `Scope: ${item.scopeLevel ?? "project"} | Pool: ${item.retrievalPool ?? "legacy"} | View: ${item.retrievalView ?? "project_detail"}`,
        `Claim: ${item.claim}`,
        item.applicability.paths?.length ? `Paths: ${item.applicability.paths.join(", ")}` : "",
        item.applicability.versions?.length ? `Historical versions: ${item.applicability.versions.join(", ")}` : "",
        item.applicability.prerequisites?.length ? `Prerequisites: ${item.applicability.prerequisites.join("; ")}` : "",
        item.playbook?.targetSymbols?.length ? `Symbols: ${item.playbook.targetSymbols.join(", ")}` : "",
        item.playbook?.steps?.length ? `Steps: ${item.playbook.steps.join("; ")}` : "",
        item.playbook?.tests?.length ? `Tests: ${item.playbook.tests.join("; ")}` : "",
        item.playbook?.avoid?.length ? `Avoid: ${item.playbook.avoid.join("; ")}` : "",
        `Sources: ${item.sourceRefs.join(", ") || "not provided"}`,
        item.risks.length ? `Risks: ${item.risks.join("; ")}` : "",
      );
    }
    lines.push("</team_assets>");
    return lines.filter((line) => line !== "").join("\n");
  }
  const lines = [
    "<team_assets>",
    "Only the actionable delta beyond the task statement is shown. Check current code once; do not add work solely because an asset was supplied.",
  ];
  for (const item of items) {
    const runtimeItem = item.actionDeltas !== undefined;
    const delta = item.actionDeltas?.length
      ? item.actionDeltas.join("; ")
      : item.novelAspects?.length
        ? item.novelAspects.join("; ")
        : runtimeItem
          ? ""
          : item.claim;
    const action = item.expectedActionChange ?? delta;
    lines.push(
      "",
      item.retrievalView === "cross_project_abstract"
        ? "Cross-project mechanism candidate; transfer the mechanism only and verify it against current code."
        : "",
      item.historicalContext
        ? `[asset:${item.assetId}@${item.revision}] Referenced history: ${item.historicalContext}`
        : action
          ? `[asset:${item.assetId}@${item.revision}] Action: ${action}`
          : `[asset:${item.assetId}@${item.revision}]`,
      item.historicalContext ? "Use as regression context; inspect its prior change, but do not reapply it as the current fix." : "",
      item.historicalChange?.patchExcerpt ? `Prior accepted delta (exact historical diff):\n${item.historicalChange.patchExcerpt}` : "",
      item.historicalChange?.testExcerpt ? `Prior accepted regression test (exact historical diff):\n${item.historicalChange.testExcerpt}` : "",
      renderRegressionContract(item),
      item.expectedActionChange && delta && delta !== item.expectedActionChange ? `Why: ${delta}` : "",
      item.playbook?.targetPaths?.length ? `Inspect: ${item.playbook.targetPaths.join(", ")}` : "",
      item.playbook?.targetSymbols?.length ? `Symbols: ${item.playbook.targetSymbols.join(", ")}` : "",
      !item.actionDeltas?.length && item.playbook?.steps?.length ? `Steps: ${item.playbook.steps.join("; ")}` : "",
      item.playbook?.tests?.length ? `Validate: ${item.playbook.tests.join("; ")}` : "",
      item.playbook?.avoid?.length ? `Avoid: ${item.playbook.avoid.join("; ")}` : "",
      item.risks.length ? `Constraint: ${item.risks.join("; ")}` : "",
    );
  }
  lines.push("</team_assets>");
  return lines.filter((line) => line !== "").join("\n");
}

export function minimalGateReasons(candidate: AssetSelectionCandidate): string[] {
  const reasons: string[] = [];
  const { features, applicability, revision } = candidate;
  const repositorySpecific = !isTeamGeneralApplicability(applicability);
  const strongEvidence = ["test_validated", "reviewed", "authoritative"].includes(revision.evidence_state);
  const rerankerApproved = isRerankerApproved(candidate);
  const crossProjectAbstract = candidate.retrievalPool === "cross_project_abstract";
  const currentProject = candidate.retrievalPool === "current_project";
  const approvedShared = candidate.retrievalPool === "approved_shared" && strongEvidence;
  const relevanceRankerGrounded = Boolean(candidate.mechanismSignature) && (
    (crossProjectAbstract && (candidate.relevanceRankerScore ?? -1) >= 0.1)
    || ((currentProject || approvedShared) && (candidate.relevanceRankerScore ?? -1) >= 0.8)
  );
  const semanticApproved = rerankerApproved || relevanceRankerGrounded;
  const graphGrounded = features.codeGraphMatch >= 0.75 && features.actionability >= 0.5;
  const problemSpecificMatch =
    features.distinctiveDomainMatchCount >= 1
    || (features.domainMatchCount >= 2 && features.signalMatch >= 0.5)
    || graphGrounded;
  const hasConcreteMatch =
    semanticApproved
    || problemSpecificMatch
    || (
      features.pathMatch >= 0.75
      && features.domainMatchCount >= 1
      && (features.lexicalRelevance >= 0.7 || features.semanticRelevance >= 0.75)
    )
    || (
      strongEvidence
      && (problemSpecificMatch || features.signalMatch >= 0.5 || features.pathMatch >= 0.75)
      && (
        (features.lexicalRelevance >= 0.8 && features.semanticRelevance === 0)
        ||
        (features.lexicalRelevance >= 0.75 && features.semanticRelevance >= 0.68)
        || (features.lexicalRelevance >= 0.55 && features.semanticRelevance >= 0.82)
      )
    );
  if (features.relevance < 0.38 && !semanticApproved) reasons.push("insufficient_relevance");
  if (crossProjectAbstract && candidate.relevanceRankerScore === undefined) {
    reasons.push("cross_project_requires_relevance_rerank");
  }
  if (revision.evidence_state === "candidate") reasons.push("unverified_candidate_asset");
  if (
    !semanticApproved
    &&
    features.versionCompatibility === 0
    && ["historical_solution", "failure_pattern", "code_knowledge", "product_knowledge"].includes(revision.asset_kind)
  ) reasons.push("version_incompatible_asset");
  if (
    !semanticApproved
    &&
    features.symptomMatch >= 0
    && features.symptomMatch < 1
    && ["historical_solution", "failure_pattern", "code_knowledge"].includes(revision.asset_kind)
  ) reasons.push("symptom_mismatch");
  if (!hasConcreteMatch) reasons.push("no_concrete_task_match");
  if (!repositorySpecific && !strongEvidence) reasons.push("generic_unverified_asset");
  if (
    revision.asset_kind === "code_knowledge"
    && revision.evidence_state === "source_verified"
    && features.pathMatch < 0.75
    && features.signalMatch < 0.5
  ) reasons.push("code_knowledge_not_grounded_in_target");
  if (
    ["workflow", "skill"].includes(revision.asset_kind)
    && features.pathMatch < 0.75
    && features.signalMatch < 0.5
  ) reasons.push("generic_agent_workflow");
  if (candidate.selectionScore < 38 && !semanticApproved) reasons.push("below_absolute_score");
  return reasons;
}

/**
 * The first-stage shortlist is deliberately broader than the final gate.
 * Version and symptom heuristics are useful rejection signals, but they must
 * not prevent the semantic judge from recognizing an exact problem or the
 * same underlying mechanism.
 */
export function rerankerShortlistGateReasons(candidate: AssetSelectionCandidate): string[] {
  const finalGateReasons = minimalGateReasons(candidate);
  // The semantic verifier may be stricter than the deterministic gate, but
  // its prefilter must never be narrower. Otherwise enabling the verifier can
  // silently discard candidates that the documented baseline would accept.
  if (finalGateReasons.length === 0) return [];
  const reasons = finalGateReasons.filter((reason) => ![
    "insufficient_relevance",
    "version_incompatible_asset",
    "symptom_mismatch",
    "no_concrete_task_match",
  ].includes(reason));
  const { features } = candidate;
  const groundedByPath = features.pathMatch >= 0.75 && (
    features.signalMatch >= 0.4
    || features.distinctiveDomainMatchCount >= 2
    || (features.symptomMatch === 1 && features.domainMatchCount >= 2)
  );
  const groundedByMechanism = features.signalMatch >= 0.5
    && features.distinctiveDomainMatchCount >= 2
    || (
      candidate.retrievalPool === "cross_project_abstract"
      && Boolean(candidate.mechanismSignature)
      && candidate.relevanceRankerScore !== undefined
    );
  if (!groundedByPath && !groundedByMechanism) {
    reasons.push("insufficient_grounding_for_semantic_rerank");
  }
  return reasons;
}

function diversifiedCandidateOrder(candidates: AssetSelectionCandidate[]): AssetSelectionCandidate[] {
  const sorted = [...candidates].sort((left, right) => (
    right.selectionScore - left.selectionScore
    || (left.poolRank ?? Number.MAX_SAFE_INTEGER) - (right.poolRank ?? Number.MAX_SAFE_INTEGER)
  ));
  const softCaps = {
    current_project: 3,
    approved_shared: 2,
    cross_project_abstract: 2,
  } as const;
  const poolOrdinals = new Map<string, number>();
  const priority = new Map<AssetSelectionCandidate, number>();
  for (const candidate of sorted) {
    const pool = candidate.retrievalPool;
    if (!pool) {
      priority.set(candidate, candidate.selectionScore);
      continue;
    }
    const ordinal = (poolOrdinals.get(pool) ?? 0) + 1;
    poolOrdinals.set(pool, ordinal);
    const overflow = Math.max(0, ordinal - softCaps[pool]);
    // This is deliberately a penalty, not a hard quota: if another pool has
    // no useful evidence, a strong asset can still fill the remaining budget.
    priority.set(candidate, candidate.selectionScore - overflow * 8);
  }
  return sorted.sort((left, right) => (
    (priority.get(right) ?? 0) - (priority.get(left) ?? 0)
    || right.selectionScore - left.selectionScore
  ));
}

function qwenRankedCandidateOrder(candidates: AssetSelectionCandidate[]): AssetSelectionCandidate[] {
  return [...candidates].sort((left, right) => (
    (right.relevanceRankerScore ?? -1) - (left.relevanceRankerScore ?? -1)
    || right.selectionScore - left.selectionScore
    || left.asset.asset_id.localeCompare(right.asset.asset_id)
  ));
}

/** Selects a non-duplicated set under the token budget. */
export function buildContextPackage(
  task: CodingTaskContext,
  candidates: AssetSelectionCandidate[],
  strategy: AssetContextStrategy = "minimal",
  minimalGate: (candidate: AssetSelectionCandidate) => string[] = minimalGateReasons,
): AssetContextPackage {
  const selected: AssetContextItem[] = [];
  const rejected: Array<{ assetId: string; reasons: string[] }> = [];
  let tokens = 0;
  const maxAssets = task.maxAssets ?? 6;
  let bestScore = 0;

  const orderedCandidates = strategy === "ranked"
    ? qwenRankedCandidateOrder(candidates)
    : diversifiedCandidateOrder(candidates);
  for (const candidate of orderedCandidates) {
    if (candidate.blockedReasons.length > 0) {
      rejected.push({ assetId: candidate.asset.asset_id, reasons: candidate.blockedReasons });
      continue;
    }
    if (strategy === "minimal") {
      let gateReasons = minimalGate(candidate);
      const selectedSources = new Set(selected.flatMap((item) => item.sourceRefs.map((source) => source.split("#", 1)[0])));
      const candidateSources = candidate.sources.map((source) => source.source_uri);
      const supportsSelectedEvidence =
        selected.length > 0
        && candidate.features.relevance >= 0.7
        && candidate.selectionScore >= 32
        && candidateSources.some((source) => selectedSources.has(source));
      if (supportsSelectedEvidence) {
        gateReasons = gateReasons.filter((reason) => !["no_concrete_task_match", "below_absolute_score"].includes(reason));
      }
      if (gateReasons.length > 0) {
        rejected.push({ assetId: candidate.asset.asset_id, reasons: gateReasons });
        continue;
      }
    }
    const item = toContextItem(candidate, task);
    if (selected.length === 0) bestScore = item.selectionScore;
    if (
      strategy === "minimal"
      && selected.length > 0
      && item.selectionScore < bestScore * 0.8
      && candidate.features.relevance < 0.6
    ) {
      rejected.push({ assetId: item.assetId, reasons: ["low_marginal_value"] });
      continue;
    }
    if (strategy !== "full" && selected.some((existing) => jaccardSimilarity(existing.claim, item.claim) >= 0.82)) {
      rejected.push({ assetId: item.assetId, reasons: ["near_duplicate"] });
      continue;
    }
    if (strategy !== "full" && selected.length >= maxAssets) {
      rejected.push({ assetId: item.assetId, reasons: ["max_assets"] });
      continue;
    }
    if (strategy !== "full" && tokens + item.estimatedTokens > task.tokenBudget) {
      rejected.push({ assetId: item.assetId, reasons: ["token_budget"] });
      continue;
    }
    selected.push(item);
    tokens += item.estimatedTokens;
  }

  const markdown = renderCodeBuddyContext(selected, strategy === "full" ? "full" : "minimal");
  return {
    taskId: task.taskId,
    generatedAt: new Date().toISOString(),
    tokenBudget: task.tokenBudget,
    // The prompt budget is measured from what is actually injected, while
    // per-item estimates remain available in receipts and event attribution.
    estimatedTokens: markdown ? estimateTokens(markdown) : 0,
    recalled: candidates.length,
    selected,
    rejected,
    markdown,
  };
}
