export interface CounterfactualSourceRun {
  taskId: string;
  outcome: "resolved" | "unresolved" | "empty_patch" | "infrastructure_error" | "unknown";
  selectedAssetIds: string[];
  usedAssetIds: string[];
  validatedAssetIds?: string[];
}

export interface CounterfactualRunPlan {
  taskId: string;
  selectedAssetIds: string[];
  ablateAssetId: string;
  reason: string;
}

/** Only validated positive runs can become contribution candidates. */
export function planCounterfactualRuns(
  sourceRuns: CounterfactualSourceRun[],
  maxRuns = 50,
): CounterfactualRunPlan[] {
  const plans: CounterfactualRunPlan[] = [];
  const seen = new Set<string>();
  for (const run of sourceRuns) {
    if (run.outcome !== "resolved") continue;
    const validated = new Set(run.validatedAssetIds ?? run.usedAssetIds);
    for (const assetId of run.usedAssetIds) {
      if (!validated.has(assetId)) continue;
      const key = `${run.taskId}\0${assetId}`;
      if (seen.has(key)) continue;
      plans.push({
        taskId: run.taskId,
        selectedAssetIds: [...new Set(run.selectedAssetIds)],
        ablateAssetId: assetId,
        reason: "asset_was_used_and_source_run_passed_validation",
      });
      seen.add(key);
      if (plans.length >= maxRuns) return plans;
    }
  }
  return plans;
}
