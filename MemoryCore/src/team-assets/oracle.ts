export interface OracleAssetAssignment {
  taskId: string;
  assetIds: string[];
  rationale: string;
  annotator: string;
  reviewedAt: string;
}

export function normalizeOracleAssignment(value: unknown): OracleAssetAssignment {
  if (!value || typeof value !== "object") throw new Error("oracle assignment must be an object");
  const raw = value as Record<string, unknown>;
  const taskId = String(raw.task_id ?? raw.taskId ?? "").trim();
  const rawAssetIds = raw.asset_ids ?? raw.assetIds;
  const assetIds = Array.isArray(rawAssetIds)
    ? [...new Set(rawAssetIds.map(String).map((item) => item.trim()).filter(Boolean))]
    : [];
  const rationale = String(raw.rationale ?? "").trim();
  const annotator = String(raw.annotator ?? "").trim();
  const reviewedAt = String(raw.reviewed_at ?? raw.reviewedAt ?? "").trim();
  if (!taskId) throw new Error("oracle assignment is missing task_id");
  if (!rationale) throw new Error(`oracle assignment ${taskId} has no rationale`);
  if (!annotator) throw new Error(`oracle assignment ${taskId} has no annotator`);
  if (!reviewedAt || Number.isNaN(Date.parse(reviewedAt))) {
    throw new Error(`oracle assignment ${taskId} has an invalid reviewed_at`);
  }
  return { taskId, assetIds, rationale, annotator, reviewedAt };
}

export function indexOracleAssignments(values: unknown[]): Map<string, OracleAssetAssignment> {
  const indexed = new Map<string, OracleAssetAssignment>();
  for (const value of values) {
    const assignment = normalizeOracleAssignment(value);
    if (indexed.has(assignment.taskId)) throw new Error(`duplicate oracle assignment for ${assignment.taskId}`);
    indexed.set(assignment.taskId, assignment);
  }
  return indexed;
}
