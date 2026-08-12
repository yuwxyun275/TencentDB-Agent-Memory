import type { AssetApplicability, CodingTaskSignals, ExecutableAssetPlaybook } from "./types.js";

export interface CodeGraphMatch {
  score: number;
  matchedNodes: string[];
}

function normalizePath(value: string): string {
  return value.trim().replace(/^\.\//, "").replace(/\\/g, "/").replace(/\*+$/, "").replace(/\/$/, "");
}

function pathNodes(value: string): Map<string, number> {
  const normalized = normalizePath(value);
  const nodes = new Map<string, number>();
  if (!normalized) return nodes;
  nodes.set(`path:${normalized}`, 1);
  const parts = normalized.split("/").filter(Boolean);
  const file = parts.at(-1) ?? "";
  const stem = file.replace(/\.[^.]+$/, "").replace(/^test_/, "").replace(/_test$/, "");
  if (stem.length >= 3) nodes.set(`stem:${stem.toLowerCase()}`, 0.85);
  for (let depth = 2; depth < parts.length; depth += 1) {
    nodes.set(`dir:${parts.slice(0, depth).join("/")}`, Math.min(0.75, 0.4 + depth * 0.08));
  }
  return nodes;
}

function graphNodes(
  paths: string[],
  symbols: string[],
): Map<string, number> {
  const nodes = new Map<string, number>();
  for (const path of paths) {
    for (const [node, weight] of pathNodes(path)) nodes.set(node, Math.max(nodes.get(node) ?? 0, weight));
  }
  for (const symbol of symbols) {
    const normalized = symbol.trim().toLowerCase();
    if (normalized.length >= 3) nodes.set(`symbol:${normalized}`, 1);
  }
  return nodes;
}

/**
 * Match task entities against a lightweight path/symbol/test graph. Directory
 * ancestors are intentionally weaker than exact files and symbols.
 */
export function matchAssetCodeGraph(
  signals: CodingTaskSignals,
  applicability: AssetApplicability,
  playbook?: ExecutableAssetPlaybook,
): CodeGraphMatch {
  const task = graphNodes(signals.paths, signals.symbols);
  const asset = graphNodes(
    [...(applicability.paths ?? []), ...(playbook?.targetPaths ?? []), ...(playbook?.tests ?? [])],
    playbook?.targetSymbols ?? [],
  );
  const matches = [...task.keys()].filter((node) => asset.has(node));
  if (matches.length === 0) return { score: 0, matchedNodes: [] };
  const weighted = matches.map((node) => Math.min(task.get(node) ?? 0, asset.get(node) ?? 0));
  const best = Math.max(...weighted);
  const corroboration = Math.min(0.15, Math.max(0, matches.length - 1) * 0.05);
  return {
    score: Math.round(Math.min(1, best + corroboration) * 10_000) / 10_000,
    matchedNodes: matches.sort(),
  };
}
