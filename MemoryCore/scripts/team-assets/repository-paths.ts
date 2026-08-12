import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { extractTaskSignals } from "../../src/team-assets/task-signals.js";

const execFileAsync = promisify(execFile);

export interface RepositoryPathCandidate {
  path: string;
  score: number;
  strongTerms: string[];
  domainTerms: string[];
  definitionTerms: string[];
}

export interface RepositoryPathInference {
  paths: string[];
  promptPaths: string[];
  candidates: RepositoryPathCandidate[];
}

interface MutableCandidate {
  score: number;
  strongTerms: Set<string>;
  domainTerms: Set<string>;
  definitionTerms: Set<string>;
}

function sourcePrior(file: string): number {
  if (/(?:^|\/)readme(?:\.|$)/i.test(file)) return -4;
  if (/(?:^|\/)(?:docs?|examples?|news|changelog|changes)(?:\/|\.|$)/i.test(file)) return -4;
  if (/(?:^|\/)(?:test|tests|testing)(?:\/|_|\.)/i.test(file)) return -5;
  if (/(?:^|\/)(?:src|lib|packages?)(?:\/|$)/i.test(file)) return 2;
  if (/\.(?:c|cc|cpp|go|h|hpp|java|js|jsx|php|py|rb|rs|ts|tsx)$/.test(file)) return 1;
  return 0;
}

export function selectRepositoryPromptPaths(
  ranked: RepositoryPathCandidate[],
  explicitPaths: string[],
): string[] {
  const explicit = new Set(explicitPaths);
  const eligible = ranked.filter((item) => sourcePrior(item.path) >= 0 || explicit.has(item.path));
  const explicitRanked = eligible.filter((item) => explicit.has(item.path));
  if (explicitRanked.length > 0) return explicitRanked.slice(0, 3).map((item) => item.path);

  const top = eligible[0];
  if (!top) return [];
  if (top.definitionTerms.length > 0) return [top.path];
  if (top.strongTerms.length > 0 && top.score >= 20) return [top.path];

  const runnerUp = eligible[1];
  const scoreGap = top.score - (runnerUp?.score ?? 0);
  if (top.domainTerms.length < 3 || top.score < 15 || scoreGap < 3) return [];
  if (!runnerUp || runnerUp.score < top.score * 0.75) return [top.path];
  const sharedDomainTerms = runnerUp.domainTerms.filter((term) => top.domainTerms.includes(term));
  return sharedDomainTerms.length >= 2 ? [top.path, runnerUp.path] : [top.path];
}

function parseGrepLine(line: string): { file: string; content: string } | undefined {
  const match = line.match(/^(.+?):\d+:(.*)$/);
  return match ? { file: match[1], content: match[2] } : undefined;
}

function isDefinition(content: string, term: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(term)) return false;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b(?:async\\s+def|def|class|function|interface|type|enum)\\s+${escaped}\\b`, "i").test(content);
}

async function grepTerm(
  workspace: string,
  term: string,
  ignoreCase: boolean,
): Promise<Array<{ file: string; content: string }>> {
  let stdout = "";
  try {
    const args = ["grep", "-n", "-I"];
    if (ignoreCase) args.push("-i");
    args.push("-F", "-e", term, "--");
    ({ stdout } = await execFileAsync("git", args, {
      cwd: workspace,
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (error) {
    stdout = (error as { stdout?: string }).stdout ?? "";
  }
  return stdout.split(/\r?\n/).map(parseGrepLine).filter((row): row is { file: string; content: string } => Boolean(row));
}

/**
 * Cheap repository grounding inspired by hierarchical localization: exact
 * symbols and definitions dominate, while domain terms only win through
 * co-occurrence. The agent sees at most three high-confidence paths.
 */
export async function inferRepositoryPathEvidence(workspace: string, query: string): Promise<RepositoryPathInference> {
  const signals = extractTaskSignals(query);
  let trackedFiles = new Set<string>();
  try {
    const { stdout } = await execFileAsync("git", ["ls-files"], {
      cwd: workspace,
      maxBuffer: 10 * 1024 * 1024,
    });
    trackedFiles = new Set(stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean));
  } catch {
    // A missing git index leaves path inference empty instead of injecting
    // unverified paths copied from issue logs or external environments.
  }
  const explicitPaths = signals.paths.filter((file) => trackedFiles.has(file));
  const expandedTerms = signals.strongTerms.flatMap((term) => {
    const normalized = term.replace(/\(\)$/, "");
    const leaf = normalized.split(".").at(-1) ?? normalized;
    const distinctiveLeaf = (leaf.match(/_/g) ?? []).length >= 2 || /[a-z][A-Z]/.test(leaf);
    return leaf !== normalized && leaf.length >= 4 && distinctiveLeaf ? [normalized, leaf] : [normalized];
  });
  const strongTerms = [...new Set(expandedTerms)]
    .map((term) => term.replace(/\(\)$/, ""))
    .filter((term) => term.length >= 4)
    .slice(0, 12);
  const domainTerms = [...new Set(signals.domainTerms)]
    .filter((term) => term.length >= 4 || /^\d{3}$/.test(term))
    .slice(0, 8);
  const candidates = new Map<string, MutableCandidate>();
  const ensure = (file: string): MutableCandidate => {
    const existing = candidates.get(file);
    if (existing) return existing;
    const created = {
      score: sourcePrior(file),
      strongTerms: new Set<string>(),
      domainTerms: new Set<string>(),
      definitionTerms: new Set<string>(),
    };
    candidates.set(file, created);
    return created;
  };

  for (const file of explicitPaths) ensure(file).score += 100;
  for (const term of strongTerms) {
    const rows = (await grepTerm(workspace, term, false)).filter((row) => trackedFiles.has(row.file));
    const files = new Set(rows.map((row) => row.file));
    if (files.size === 0 || files.size > 80) continue;
    const rarity = Math.max(1, Math.log2((trackedFiles.size + 1) / (files.size + 1)));
    for (const row of rows) {
      const candidate = ensure(row.file);
      if (!candidate.strongTerms.has(term)) candidate.score += 4 * rarity;
      candidate.strongTerms.add(term);
      if (sourcePrior(row.file) >= 0 && isDefinition(row.content, term) && !candidate.definitionTerms.has(term)) {
        candidate.definitionTerms.add(term);
        candidate.score += 10;
      }
    }
  }
  for (const term of domainTerms) {
    const rows = (await grepTerm(workspace, term, true)).filter((row) => trackedFiles.has(row.file));
    const files = new Set(rows.map((row) => row.file));
    if (files.size === 0 || files.size > 200) continue;
    const rarity = Math.max(0.5, Math.log2((trackedFiles.size + 1) / (files.size + 1)) / 3);
    for (const file of files) {
      const candidate = ensure(file);
      if (!candidate.domainTerms.has(term)) candidate.score += rarity;
      candidate.domainTerms.add(term);
    }
  }
  for (const candidate of candidates.values()) {
    if (candidate.strongTerms.size >= 2) candidate.score += 4 * (candidate.strongTerms.size - 1);
    if (candidate.domainTerms.size >= 2) candidate.score += 3 * (candidate.domainTerms.size - 1);
  }

  for (const [file, candidate] of candidates) {
    const basename = file.split("/").at(-1)?.replace(/\.[^.]+$/, "").toLowerCase() ?? "";
    if (strongTerms.some((term) => {
      const leaf = term.split(".").at(-1)?.toLowerCase() ?? "";
      return leaf.length >= 4 && (basename === leaf || basename.includes(leaf));
    })) candidate.score += 12;
  }

  const ranked = [...candidates.entries()]
    .map(([file, candidate]) => ({
      path: file,
      score: Math.round(candidate.score * 100) / 100,
      strongTerms: [...candidate.strongTerms],
      domainTerms: [...candidate.domainTerms],
      definitionTerms: [...candidate.definitionTerms],
    }))
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
  const paths = [...new Set([...explicitPaths, ...ranked.slice(0, 8).map((item) => item.path)])];
  const promptPaths = selectRepositoryPromptPaths(ranked, explicitPaths);
  return { paths, promptPaths, candidates: ranked.slice(0, 20) };
}

export async function inferRepositoryPaths(workspace: string, query: string): Promise<string[]> {
  return (await inferRepositoryPathEvidence(workspace, query)).paths;
}
