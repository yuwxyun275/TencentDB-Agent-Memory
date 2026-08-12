import type { AssetApplicability, AssetScopeLevel } from "./types.js";

function stringArray(value: unknown): string[] | undefined {
  const values = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const normalized = values.map(String).map((item) => item.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

/** Normalize the untrusted LLM/JSON boundary before scoring or rendering. */
export function normalizeAssetApplicability(value: unknown): AssetApplicability {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const rawScope = raw.assetScope ?? raw.asset_scope ?? raw.scope;
  const assetScope = rawScope === "team_general" || rawScope === "project_specific"
    ? rawScope
    : undefined;
  const rawScopeLevel = raw.scopeLevel ?? raw.scope_level;
  const explicitScopeLevel = ["project", "team", "product", "organization"].includes(String(rawScopeLevel))
    ? rawScopeLevel as AssetScopeLevel
    : undefined;
  return {
    scopeLevel: explicitScopeLevel,
    assetScope,
    teams: stringArray(raw.teams ?? raw.team_ids),
    products: stringArray(raw.products ?? raw.product_ids),
    organizations: stringArray(raw.organizations ?? raw.organization_ids),
    repositories: stringArray(raw.repositories),
    paths: stringArray(raw.paths),
    versions: stringArray(raw.versions),
    taskTypes: stringArray(raw.taskTypes ?? raw.task_types) as AssetApplicability["taskTypes"],
    prerequisites: stringArray(raw.prerequisites),
    risks: stringArray(raw.risks),
  };
}

const GENERAL_REPOSITORIES = new Set(["*", "any", "any git repository"]);

export function assetScopeLevel(applicability: AssetApplicability): AssetScopeLevel {
  if (applicability.scopeLevel) return applicability.scopeLevel;
  return isTeamGeneralApplicability(applicability) ? "team" : "project";
}

export function isTeamGeneralApplicability(applicability: AssetApplicability): boolean {
  if (["team", "product", "organization"].includes(applicability.scopeLevel ?? "")) return true;
  if (applicability.assetScope === "team_general") return true;
  return (applicability.repositories ?? []).some((repository) => (
    GENERAL_REPOSITORIES.has(repository.trim().toLowerCase())
  ));
}

export function isSharedApplicability(applicability: AssetApplicability): boolean {
  return assetScopeLevel(applicability) !== "project";
}

export function repositoryApplies(applicability: AssetApplicability, repository?: string): boolean {
  if (!repository || isTeamGeneralApplicability(applicability)) return true;
  const repositories = applicability.repositories ?? [];
  return repositories.length === 0 || repositories.includes(repository);
}
