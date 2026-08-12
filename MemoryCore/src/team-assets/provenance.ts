import type { AssetSourceEntity } from "../metadata/types.js";
import type { CodingTaskContext } from "./types.js";

function safeMetadata(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Enforce chronology when a benchmark supplies a task timestamp. Unknown
 * source chronology is rejected rather than treated as historical evidence.
 */
export function sourcePredatesTask(source: AssetSourceEntity, task: CodingTaskContext): boolean {
  if (!task.createdAt) return true;
  const sourceCreatedAt = safeMetadata(source.metadata_json).source_created_at;
  if (typeof sourceCreatedAt !== "string") return false;
  const sourceTime = Date.parse(sourceCreatedAt);
  const taskTime = Date.parse(task.createdAt);
  return Number.isFinite(sourceTime) && Number.isFinite(taskTime) && sourceTime < taskTime;
}

function normalizeRepository(value: string): string {
  return value.trim().toLowerCase().replace(/\.git$/, "");
}

/**
 * Git ancestry is meaningful only when the source and target belong to the
 * same repository. Missing repository metadata remains fail-closed so legacy
 * sources cannot silently bypass the benchmark leakage guard.
 */
export function sourceRequiresCommitAncestry(
  source: AssetSourceEntity,
  task: CodingTaskContext,
): boolean {
  const sourceRepository = safeMetadata(source.metadata_json).repository;
  if (
    typeof sourceRepository !== "string"
    || !sourceRepository.trim()
    || !task.repository?.trim()
  ) {
    return true;
  }
  return normalizeRepository(sourceRepository) === normalizeRepository(task.repository);
}
