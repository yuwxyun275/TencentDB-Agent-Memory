import type {
  ExtractedAssetCandidate,
  HistoricalChangeEvidence,
  NormalizedTrajectory,
} from "./types.js";

interface DiffSection {
  path: string;
  lines: string[];
}

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^[ab]\//, "");
}

function parseSections(diff: string): DiffSection[] {
  const sections: DiffSection[] = [];
  let current: DiffSection | undefined;
  for (const line of diff.split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      current = { path: normalizePath(header[2]), lines: [line] };
      sections.push(current);
      continue;
    }
    current?.lines.push(line);
  }
  return sections;
}

function changedLineExcerpt(sections: DiffSection[], maxChars: number): string {
  const lines: string[] = [];
  for (const section of sections) {
    lines.push(`File: ${section.path}`);
    for (const line of section.lines) {
      if (
        line.startsWith("@@")
        || ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"))
      ) {
        lines.push(line);
      }
    }
  }
  const value = lines.join("\n").trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 24)).trimEnd()}\n...[diff truncated]`;
}

export function buildHistoricalChangeEvidence(
  trajectory: NormalizedTrajectory,
  candidate: ExtractedAssetCandidate,
): HistoricalChangeEvidence | undefined {
  if (candidate.kind !== "historical_solution") return undefined;
  const patchEvent = trajectory.events.find((event) => event.eventId === "accepted-patch");
  if (!patchEvent) return undefined;
  const allPatchSections = parseSections(patchEvent.content);
  const candidatePaths = new Set([
    ...(candidate.applicability.paths ?? []),
    ...(candidate.playbook?.targetPaths ?? []),
  ].map(normalizePath));
  const selectedPatchSections = candidatePaths.size > 0
    ? allPatchSections.filter((section) => candidatePaths.has(section.path))
    : allPatchSections;
  if (selectedPatchSections.length === 0) return undefined;

  const testEvent = trajectory.events.find((event) => event.eventId === "accepted-test-patch");
  const testSections = testEvent ? parseSections(testEvent.content) : [];
  const patchExcerpt = changedLineExcerpt(selectedPatchSections, 1_200);
  if (!patchExcerpt) return undefined;
  const testExcerpt = changedLineExcerpt(testSections, 900) || undefined;
  return {
    sourceEventId: patchEvent.eventId,
    testSourceEventId: testExcerpt ? testEvent?.eventId : undefined,
    paths: selectedPatchSections.map((section) => section.path),
    patchExcerpt,
    testExcerpt,
  };
}

export function normalizeHistoricalChangeEvidence(value: unknown): HistoricalChangeEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<HistoricalChangeEvidence>;
  if (typeof raw.sourceEventId !== "string" || typeof raw.patchExcerpt !== "string") return undefined;
  const paths = Array.isArray(raw.paths) ? raw.paths.map(String).filter(Boolean) : [];
  return {
    sourceEventId: raw.sourceEventId,
    testSourceEventId: typeof raw.testSourceEventId === "string" ? raw.testSourceEventId : undefined,
    paths,
    patchExcerpt: raw.patchExcerpt,
    testExcerpt: typeof raw.testExcerpt === "string" ? raw.testExcerpt : undefined,
  };
}
