import type { AssetSelectionCandidate, CodingTaskContext } from "./types.js";

function explicitlyReferencedIssueIds(query: string): Set<string> {
  const ids = new Set<string>();
  for (const match of query.matchAll(/(?:#|\/(?:issues|pull)\/)(\d{2,})\b/gi)) ids.add(match[1]);
  return ids;
}

function trailingSourceIssueId(value: string): string | undefined {
  return value.match(/-(\d{2,})(?:$|[#/:])/i)?.[1];
}

/** True only when the current issue explicitly points to this historical issue/PR. */
export function explicitlyReferencesAssetSource(
  candidate: AssetSelectionCandidate,
  task: CodingTaskContext,
): boolean {
  const referencedIds = explicitlyReferencedIssueIds(task.query ?? "");
  if (referencedIds.size === 0) return false;
  const sources = [
    candidate.asset.source_ref,
    ...candidate.sources.map((source) => source.source_uri),
  ].filter((value): value is string => Boolean(value));
  return sources.some((source) => {
    const issueId = trailingSourceIssueId(source);
    return issueId !== undefined && referencedIds.has(issueId);
  });
}
