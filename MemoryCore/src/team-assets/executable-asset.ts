import type { ExecutableAssetPlaybook } from "./types.js";

function stringList(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  const values = Array.isArray(value) ? value : [value];
  const normalized = values.map(String).map((item) => item.trim()).filter(Boolean);
  return normalized.length > 0 ? [...new Set(normalized)] : undefined;
}

export function normalizeExecutablePlaybook(value: unknown): ExecutableAssetPlaybook | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const playbook: ExecutableAssetPlaybook = {
    symptoms: stringList(raw.symptoms),
    targetPaths: stringList(raw.target_paths ?? raw.targetPaths),
    targetSymbols: stringList(raw.target_symbols ?? raw.targetSymbols),
    steps: stringList(raw.steps),
    tests: stringList(raw.tests),
    avoid: stringList(raw.avoid),
    expectedOutcome: typeof (raw.expected_outcome ?? raw.expectedOutcome) === "string"
      ? String(raw.expected_outcome ?? raw.expectedOutcome).trim()
      : undefined,
  };
  return Object.values(playbook).some((item) => Array.isArray(item) ? item.length > 0 : Boolean(item))
    ? playbook
    : undefined;
}

export function playbookActionability(playbook?: ExecutableAssetPlaybook): number {
  if (!playbook) return 0;
  const signals = [
    Boolean(playbook.symptoms?.length),
    Boolean(playbook.targetPaths?.length || playbook.targetSymbols?.length),
    Boolean(playbook.steps?.length),
    Boolean(playbook.tests?.length),
    Boolean(playbook.avoid?.length),
    Boolean(playbook.expectedOutcome),
  ];
  return signals.filter(Boolean).length / signals.length;
}

export function renderPlaybookSearchText(playbook?: ExecutableAssetPlaybook): string {
  if (!playbook) return "";
  return [
    ...(playbook.symptoms ?? []),
    ...(playbook.targetPaths ?? []),
    ...(playbook.targetSymbols ?? []),
    ...(playbook.steps ?? []),
    ...(playbook.tests ?? []),
    ...(playbook.avoid ?? []),
    playbook.expectedOutcome ?? "",
  ].filter(Boolean).join("\n");
}
