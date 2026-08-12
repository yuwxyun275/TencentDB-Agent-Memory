import { createHash } from "node:crypto";

export interface SweBenchSourceRow {
  instance_id?: unknown;
  repo?: unknown;
  problem_statement?: unknown;
  patch?: unknown;
  test_patch?: unknown;
  base_commit?: unknown;
  version?: unknown;
  created_at?: unknown;
  FAIL_TO_PASS?: unknown;
  PASS_TO_PASS?: unknown;
  [key: string]: unknown;
}

export interface SweBenchSourceSelectionOptions {
  limit: number;
  seed: number;
  excludedTaskIds?: Set<string>;
  requireTestPatch?: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stableRank(seed: number, value: string): string {
  return createHash("sha256").update(`${seed}:${value}`).digest("hex");
}

export function isUsableSweBenchSourceRow(
  row: SweBenchSourceRow,
  options: Pick<SweBenchSourceSelectionOptions, "excludedTaskIds" | "requireTestPatch"> = {},
): boolean {
  const taskId = text(row.instance_id);
  if (!taskId || !text(row.repo) || !text(row.problem_statement)) return false;
  if (!text(row.patch).includes("diff --git ")) return false;
  if (options.requireTestPatch && !text(row.test_patch).includes("diff --git ")) return false;
  return !options.excludedTaskIds?.has(taskId);
}

/** Deterministic, repository-balanced pilot selection with test-bearing rows preferred. */
export function selectSweBenchSourceRows(
  rows: SweBenchSourceRow[],
  options: SweBenchSourceSelectionOptions,
): SweBenchSourceRow[] {
  const groups = new Map<string, SweBenchSourceRow[]>();
  for (const row of rows) {
    if (!isUsableSweBenchSourceRow(row, options)) continue;
    const repository = text(row.repo);
    const group = groups.get(repository) ?? [];
    group.push(row);
    groups.set(repository, group);
  }
  for (const group of groups.values()) {
    group.sort((left, right) => {
      const leftHasTest = text(left.test_patch).includes("diff --git ") ? 1 : 0;
      const rightHasTest = text(right.test_patch).includes("diff --git ") ? 1 : 0;
      if (leftHasTest !== rightHasTest) return rightHasTest - leftHasTest;
      return stableRank(options.seed, text(left.instance_id))
        .localeCompare(stableRank(options.seed, text(right.instance_id)));
    });
  }
  const repositories = [...groups.keys()].sort((left, right) => (
    stableRank(options.seed, left).localeCompare(stableRank(options.seed, right))
  ));
  const selected: SweBenchSourceRow[] = [];
  let round = 0;
  while (selected.length < options.limit) {
    let added = 0;
    for (const repository of repositories) {
      const row = groups.get(repository)?.[round];
      if (!row) continue;
      selected.push(row);
      added += 1;
      if (selected.length >= options.limit) break;
    }
    if (added === 0) break;
    round += 1;
  }
  return selected;
}

function contractValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    const normalized = value.trim();
    if (["[]", "{}", "null"].includes(normalized)) return undefined;
    return normalized;
  }
  if (Array.isArray(value) && value.length > 0) return JSON.stringify(value);
  return undefined;
}

/**
 * Converts an official SWE-bench train row into the accepted-history protocol.
 * This is intentionally separate from normalizeTrajectory(): an arbitrary
 * agent-generated `patch` must never be promoted to an accepted project change.
 */
export function prepareSweBenchSourceRecord(
  row: SweBenchSourceRow,
  source: { dataset: string; revision: string; split: "train" | "dev" },
): Record<string, unknown> {
  if (!isUsableSweBenchSourceRow(row)) {
    throw new Error(`SWE-bench row is missing a usable task, repository, issue, or reference patch`);
  }
  const taskId = text(row.instance_id);
  const repository = text(row.repo);
  const problem = text(row.problem_statement);
  const patch = text(row.patch);
  const testPatch = text(row.test_patch);
  const failToPass = contractValue(row.FAIL_TO_PASS);
  const passToPass = contractValue(row.PASS_TO_PASS);
  const version = text(row.version);
  const baseCommit = text(row.base_commit);
  const createdAt = text(row.created_at);
  const metadataLines = [
    `repository=${repository}`,
    version ? `version=${version}` : "",
    baseCommit ? `base_commit=${baseCommit}` : "",
    createdAt ? `created_at=${createdAt}` : "",
  ].filter(Boolean);
  const contractLines = [
    failToPass ? `FAIL_TO_PASS=${failToPass}` : "",
    passToPass ? `PASS_TO_PASS=${passToPass}` : "",
  ].filter(Boolean);

  return {
    instance_id: taskId,
    repo: repository,
    problem_statement: problem,
    base_commit: baseCommit || undefined,
    version: version || undefined,
    created_at: createdAt || undefined,
    // The merged PR is accepted historical evidence. The verifier still keeps
    // this at source_verified unless an executable test event is present.
    resolved: true,
    accepted_patch: patch,
    accepted_test_patch: testPatch || undefined,
    events: [
      { id: "problem-statement", source: "user", content: problem },
      { id: "reference-metadata", source: "system", content: metadataLines.join("\n") },
      ...(contractLines.length > 0
        ? [{
          id: "reference-test-contract",
          source: "tool",
          tool_name: "reference_test_contract",
          content: contractLines.join("\n"),
        }]
        : []),
    ],
    source_type: "swebench_reference",
    source_dataset: source.dataset,
    source_dataset_revision: source.revision,
    source_split: source.split,
    reference_patch_available: true,
    reference_test_patch_available: Boolean(testPatch),
  };
}
