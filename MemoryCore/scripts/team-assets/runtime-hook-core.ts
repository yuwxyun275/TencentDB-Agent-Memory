import path from "node:path";
import { createHash } from "node:crypto";

const SOURCE_EXTENSIONS = "c|cc|cpp|css|go|h|hpp|html|java|js|json|jsx|md|mjs|php|py|rb|rs|sh|sql|ts|tsx|txt|xml|yaml|yml";
const PATH_PATTERN = new RegExp(
  `(?:^|[\\s\\"'=(])((?:\\.{0,2}\\/|\\/)?(?:[\\w.@+-]+\\/)+[\\w.@+-]+\\.(?:${SOURCE_EXTENSIONS})(?::\\d+)?)`,
  "gim",
);
const ERROR_PATTERN = /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception|Warning)\b/g;
const DECLARATION_PATTERN = /\b(?:class|def|function|interface|type|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const DIAGNOSTIC_LINE_PATTERN = /(?:Traceback|FAILED|FAILURE|\bERROR\b|AssertionError|assertion failed|tests? failed|exit code [1-9]|command failed)/i;

export type RuntimeRetrievalPhase = "localization" | "diagnostic";

export interface PostToolUseInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
}

export interface RuntimeEvidence {
  toolName: string;
  paths: string[];
  symbols: string[];
  errors: string[];
  excerpts: string[];
  fingerprint: string;
  strength: number;
  phase?: RuntimeRetrievalPhase;
}

export interface RuntimeHookState {
  version: 1;
  taskId: string;
  invocations: number;
  retrievalAttempts: number;
  attemptedPhases: RuntimeRetrievalPhase[];
  injectedAssetIds: string[];
  injectedAtInvocation?: number;
  actionReminderSent?: boolean;
  contractReminderSent?: boolean;
  observedPaths: string[];
  observedSymbols: string[];
  observedErrors: string[];
  observedExcerpts: string[];
  lastAttemptFingerprint?: string;
  lastContextPath?: string;
  updatedAt: string;
}

function unique(values: string[], limit: number): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, limit);
}

function stringsFrom(value: unknown, output: string[] = [], depth = 0): string[] {
  if (output.join("").length >= 50_000 || depth > 5) return output;
  if (typeof value === "string") {
    output.push(value.slice(0, 30_000));
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 100)) stringsFrom(item, output, depth + 1);
    return output;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>).slice(0, 100)) {
      stringsFrom(item, output, depth + 1);
    }
  }
  return output;
}

function normalizeRepositoryPath(candidate: string, cwd: string): string | undefined {
  const withoutLine = candidate.replace(/:\d+$/, "").replace(/^\.\//, "");
  const absolute = path.isAbsolute(withoutLine) ? path.normalize(withoutLine) : path.resolve(cwd, withoutLine);
  const relative = path.relative(cwd, absolute).replaceAll(path.sep, "/");
  if (!relative || relative === "." || relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
  return relative;
}

function explicitInputPaths(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const input = value as Record<string, unknown>;
  return [input.file_path, input.path]
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function extractPaths(text: string, cwd: string, directPaths: string[]): string[] {
  const matches: string[] = [...directPaths];
  PATH_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(PATH_PATTERN)) matches.push(match[1]);
  return unique(matches
    .map((candidate) => normalizeRepositoryPath(candidate, cwd))
    .filter((candidate): candidate is string => Boolean(candidate)), 16);
}

function extractDiagnosticExcerpts(text: string): string[] {
  const useful = text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => (
      line.length >= 4
      && DIAGNOSTIC_LINE_PATTERN.test(line)
    ))
    .map((line) => line.slice(0, 260));
  return unique(useful, 10);
}

function extractSymbols(text: string, toolInput: unknown): string[] {
  const symbols: string[] = [];
  DECLARATION_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(DECLARATION_PATTERN)) symbols.push(match[1]);
  if (toolInput && typeof toolInput === "object") {
    const input = toolInput as Record<string, unknown>;
    if (typeof input.pattern === "string") {
      symbols.push(...(input.pattern.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []));
    }
  }
  return unique(symbols, 16);
}

export function extractRuntimeEvidence(input: PostToolUseInput, configuredCwd?: string): RuntimeEvidence {
  const cwd = path.resolve(configuredCwd ?? input.cwd ?? process.cwd());
  const toolName = String(input.tool_name ?? "");
  const responseText = stringsFrom(input.tool_response).join("\n").slice(0, 50_000);
  const inputText = stringsFrom(input.tool_input).join("\n").slice(0, 8_000);
  const combined = `${inputText}\n${responseText}`;
  const paths = extractPaths(combined, cwd, explicitInputPaths(input.tool_input));
  const symbols = extractSymbols(combined, input.tool_input);
  const diagnosticOutput = toolName === "Bash" && DIAGNOSTIC_LINE_PATTERN.test(responseText);
  const errors = diagnosticOutput ? unique(responseText.match(ERROR_PATTERN) ?? [], 10) : [];
  const excerpts = diagnosticOutput ? extractDiagnosticExcerpts(responseText) : [];
  let phase: RuntimeRetrievalPhase | undefined;
  let strength = 0;
  if (diagnosticOutput) {
    phase = "diagnostic";
    strength = 3;
  }
  else if (paths.length > 0 && symbols.length > 0 && ["Read", "Grep", "LSP"].includes(toolName)) {
    phase = "localization";
    strength = 2;
  }
  else if (paths.length > 0 && toolName === "Glob") strength = 1;
  else if (paths.length > 0) strength = 1;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ paths, symbols, errors, excerpts }))
    .digest("hex")
    .slice(0, 16);
  return { toolName, paths, symbols, errors, excerpts, fingerprint, strength, phase };
}

export function createRuntimeHookState(taskId: string): RuntimeHookState {
  return {
    version: 1,
    taskId,
    invocations: 0,
    retrievalAttempts: 0,
    attemptedPhases: [],
    injectedAssetIds: [],
    observedPaths: [],
    observedSymbols: [],
    observedErrors: [],
    observedExcerpts: [],
    updatedAt: new Date().toISOString(),
  };
}

export function mergeRuntimeEvidence(state: RuntimeHookState, evidence: RuntimeEvidence): RuntimeHookState {
  return {
    ...state,
    invocations: state.invocations + 1,
    observedPaths: unique([...state.observedPaths, ...evidence.paths], 20),
    observedSymbols: unique([...state.observedSymbols, ...evidence.symbols], 20),
    observedErrors: unique([...state.observedErrors, ...evidence.errors], 12),
    observedExcerpts: unique([...state.observedExcerpts, ...evidence.excerpts], 12),
    updatedAt: new Date().toISOString(),
  };
}

export function runtimeEvidenceFingerprint(state: RuntimeHookState): string {
  return createHash("sha256").update(JSON.stringify({
    paths: state.observedPaths,
    symbols: state.observedSymbols,
    errors: state.observedErrors,
    excerpts: state.observedExcerpts,
  })).digest("hex").slice(0, 16);
}

export function shouldAttemptRuntimeRetrieval(
  state: RuntimeHookState,
  evidence: RuntimeEvidence,
  maxAttempts: number,
): boolean {
  if (state.injectedAssetIds.length > 0 || state.retrievalAttempts >= maxAttempts) return false;
  if (evidence.strength < 2 || !evidence.phase) return false;
  if ((state.attemptedPhases ?? []).includes(evidence.phase)) return false;
  const fingerprint = runtimeEvidenceFingerprint(state);
  if (fingerprint === state.lastAttemptFingerprint) return false;
  return state.observedPaths.length > 0 || state.observedErrors.length > 0;
}

export function buildRuntimeRetrievalQuery(problemStatement: string, state: RuntimeHookState): string {
  const observations = [
    "Runtime repository evidence observed by the coding agent:",
    state.observedPaths.length ? `Files: ${state.observedPaths.join(", ")}` : "",
    state.observedSymbols.length ? `Symbols/search terms: ${state.observedSymbols.join(", ")}` : "",
    state.observedErrors.length ? `Errors: ${state.observedErrors.join(", ")}` : "",
    state.observedExcerpts.length ? `Diagnostic excerpts: ${state.observedExcerpts.join(" | ")}` : "",
    "Use the historical asset only if it adds a concrete action beyond both these observations and the issue statement.",
  ].filter(Boolean).join("\n");
  return `${observations}\n\nCurrent issue:\n${problemStatement}`;
}
