import type { AssetApplicability, CodingTaskSignals, CodingTaskType } from "./types.js";

const PATH_PATTERN = /(?<![\w.-])(?:\.\.?\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.(?:c|cc|cpp|css|go|h|hpp|html|java|js|json|jsx|md|mjs|php|py|rb|rs|sh|sql|ts|tsx|txt|xml|yaml|yml)(?::\d+)?/gi;
const BACKTICK_PATTERN = /`([^`\n]{2,120})`/g;
const ERROR_PATTERN = /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception|Warning)\b/g;
const SYMBOL_PATTERN = /\b(?:[A-Za-z_][A-Za-z0-9_]*\.)+[A-Za-z_][A-Za-z0-9_]*\b|\b[A-Za-z_][A-Za-z0-9_]{2,}\(\)/g;
const STANDALONE_IDENTIFIER_PATTERN = /\b(?:[A-Z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)\b/g;
const GENERIC_IDENTIFIERS = new Set([
  "ActualResults", "AdditionalContext", "BugDescription", "ExpectedBehavior", "ExpectedResults",
  "MinimalCompleteVerifiableExample", "NoResponse", "ProblemDescription", "ProposedSolution",
  "SystemInformation",
]);
const GENERIC_ERROR_NAMES = new Set([
  "AttributeError", "IndexError", "KeyError", "NameError", "RuntimeError", "TypeError", "ValueError",
]);

const DOMAIN_STOP_WORDS = new Set([
  "add", "after", "and", "are", "attributeerror", "before", "can", "cannot", "case", "check", "checking",
  "data", "deprecationwarning", "did", "doesn", "don", "empty", "false", "field", "first", "for", "has", "how",
  "include", "including", "incorrect", "indexerror", "its", "line", "may", "must", "name", "not", "now", "objects",
  "only", "out", "over", "range", "return", "returns", "runtimewarning", "same", "selected", "too", "true", "under",
  "use", "used", "userwarning", "value", "valueerror", "values", "variables", "working", "wrong",
  "about", "actual", "also", "been", "being", "between", "bug", "change", "code", "could", "current",
  "does", "doing", "error", "example", "expected", "fails", "failure", "feature", "fixed", "from", "have",
  "into", "issue", "library", "more", "other", "problem", "project", "python", "result", "running", "should",
  "status", "system", "test", "tests", "than", "that", "their", "there", "these", "this", "using", "version",
  "when", "where", "which", "with", "would", "works", "request", "pytest", "any", "assuming", "been", "but",
  "new", "pass",
  "docs", "even", "executed", "fine", "get", "html", "https", "minimal", "org", "properly", "seems", "the", "was",
]);

function unique(values: string[], limit = Number.MAX_SAFE_INTEGER): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, limit);
}

function normalizePath(value: string): string {
  const withoutLine = value.replace(/^\.\//, "").replace(/:\d+$/, "");
  const githubBlob = withoutLine.match(/(?:^|\/)github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+)$/i)
    ?? withoutLine.match(/\/blob\/[^/]+\/(.+)$/i);
  return githubBlob?.[1] ?? withoutLine;
}

function isExternalUrlPath(value: string): boolean {
  const first = value.replace(/^\.\//, "").split("/", 1)[0];
  return /\.(?:com|io|net|org)$/i.test(first);
}

function normalizeDomainToken(value: string): string {
  let token = value.toLowerCase().replace(/^--?/, "").replace(/[^a-z0-9_-]/g, "");
  if (/^auth(?:entication|orization|enticate|enticated|enticating)?$/.test(token)) token = "auth";
  else if (/^proxies?$/.test(token)) token = "proxy";
  else if (/^skip(?:ped|ping|s)?$/.test(token)) token = "skip";
  else if (/^collect(?:ed|ing|ion|ions)?$/.test(token)) token = "collect";
  else if (/^ignor(?:e|ed|es|ing)$/.test(token)) token = "ignore";
  else if (/^unicodedecodeerror$/.test(token)) token = "unicodeerror";
  else if (/^headers?$/.test(token)) token = "header";
  else if (/^caches?$/.test(token)) token = "cache";
  else if (/^sessions?$/.test(token)) token = "session";
  else if (/^credentials?$/.test(token)) token = "credential";
  return token;
}

function domainTokens(text: string): string[] {
  return (text.match(/[A-Za-z][A-Za-z0-9_-]{2,}|\b\d{3}\b/g) ?? [])
    .map(normalizeDomainToken)
    .filter((token) => token.length >= 3 && !DOMAIN_STOP_WORDS.has(token));
}

function coreProblemText(query: string): string {
  const withoutComments = query.replace(/<!--[\s\S]*?-->/g, " ");
  const withoutCodeBlocks = withoutComments.replace(/```[\s\S]*?```/g, " ");
  return withoutCodeBlocks
    .split(/\n\s*(?:#{1,6}\s*)?(?:system information|environment(?: info)?|os\s*\/\s*environment|pip freeze|dependencies|additional dependencies|traceback|versions?|pylint version|output of|screenshots?|additional context)\b/i, 1)[0]
    .slice(0, 2400);
}

export function buildTaskRetrievalQuery(query: string, signals = extractTaskSignals(query)): string {
  const headline = query.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  return unique([
    headline,
    coreProblemText(query),
    signals.domainTerms.join(" "),
    signals.strongTerms.join(" "),
    signals.errors.join(" "),
    signals.symptomTerms.join(" "),
  ]).join("\n");
}

/** Detects tasks that already prescribe a concrete implementation direction. */
export function hasConcreteImplementationPlan(query: string): boolean {
  // Proposed fixes often follow a long reproduction or traceback. Detection
  // must inspect more than the retrieval-oriented prefix used elsewhere.
  const text = query
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .slice(0, 20_000);
  return /\b(?:i|we)\s+(?:propose|suggest|recommend)\b/i.test(text)
    || /\bproposed\s+(?:solution|fix|change|implementation)\b/i.test(text)
    || /\bpatch\b.{0,200}\b(?:adds?|changes?|removes?|replaces?|uses?)\b/is.test(text)
    || /\b(?:solution|fix|workaround)\s+(?:is|would be)\s+to\s+(?:add|change|remove|replace|skip|use)\b/i.test(text)
    || /(?:建议|方案是|改为|替换为|修改为).{0,120}(?:代码|条件|调用|实现|方法)?/s.test(text);
}

export function classifyTaskType(query: string): CodingTaskType {
  const text = query.toLowerCase();
  const headline = text.split(/\r?\n/, 1)[0] ?? text;
  if (/\b(performance|slow|latency|optimi[sz]e|benchmark)\b|性能|延迟|优化/.test(headline)) return "performance";
  if (
    /\b(bug|fix|fail(?:s|ed|ure)?|error|exception|incorrect|wrong|regression|crash|raises?)\b|修复|报错|异常|错误|失败/.test(text)
    || /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception|Warning)\b/.test(query)
  ) return "bug_fix";
  if (/\[enh\]|proposed solution|\b(add|allow|implement|introduce|support|feature|new)\b|新增|支持|实现|功能/.test(headline)) return "feature";
  if (/\b(documentation|readme|changelog)\b|\[docs?\]|文档|说明/.test(headline)) return "docs";
  if (/\b(config(?:uration)?|setting|environment variable|yaml|toml)\b|配置|环境变量/.test(headline)) return "config";
  if (/\b(test|pytest|spec|coverage|assertion)\b|测试|用例|覆盖率/.test(headline)) return "test";
  return "unknown";
}

export function isStrongSignalTerm(term: string): boolean {
  if (/^(?:self|other|cls|none)\./i.test(term)) return false;
  if (/\.(?:com|org|net)$/i.test(term) || /(?:^|\/)[^/]+\.(?:gif|jpe?g|png|py)$/i.test(term)) return false;
  if (term.endsWith("()") || term.includes("/") || term.includes(".")) return true;
  return term.includes("_") || /[a-z][A-Z]/.test(term);
}

export function extractTaskSignals(query: string): CodingTaskSignals {
  const problemText = coreProblemText(query);
  const paths = unique(
    [...query.matchAll(PATH_PATTERN)]
      .map((match) => normalizePath(match[0]))
      .filter((value) => !isExternalUrlPath(value)),
    20,
  );
  const errors = unique([...query.matchAll(ERROR_PATTERN)].map((match) => match[0]), 10);
  // Tool snippets are useful reproduction evidence but usually contain many
  // generic library calls. Navigation signals come from the prose and inline
  // identifiers so imports such as np.zeros_like do not dominate localization.
  const backticks = [...problemText.matchAll(BACKTICK_PATTERN)].map((match) => match[1].trim());
  const structuredSymbols = [...problemText.matchAll(SYMBOL_PATTERN)].map((match) => match[0]);
  const qualifiedLeaves = new Set(structuredSymbols
    .filter((value) => value.includes("."))
    .map((value) => value.replace(/\(\)$/, "").split(".").at(-1))
    .filter((value): value is string => Boolean(value)));
  const standaloneIdentifiers = [...problemText.matchAll(STANDALONE_IDENTIFIER_PATTERN)]
    .map((match) => match[0])
    .filter((value) => (
      !GENERIC_IDENTIFIERS.has(value)
      && !GENERIC_ERROR_NAMES.has(value)
      && !qualifiedLeaves.has(value)
    ));
  const symbols = unique([
    ...backticks.filter((value) => !value.includes("/") && /^[A-Za-z_][\w.:-]*(?:\(\))?$/.test(value)),
    ...structuredSymbols,
    ...standaloneIdentifiers,
  ], 20);
  const pathTerms = paths.flatMap((item) => {
    const basename = item.split("/").at(-1) ?? item;
    const genericBasenames = new Set(["__init__.py", "index.js", "index.ts", "test.py", "tests.py"]);
    return genericBasenames.has(basename.toLowerCase()) ? [item] : [item, basename];
  });
  const strongTerms = unique([
    ...errors.filter((error) => !GENERIC_ERROR_NAMES.has(error)),
    ...symbols,
    ...pathTerms,
  ].filter(isStrongSignalTerm), 30);
  const headline = query.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const headlineTerms = domainTokens(headline);
  const fallbackTerms = headlineTerms.length >= 2 ? [] : domainTokens(coreProblemText(query));
  const httpErrors = coreProblemText(query).match(/\b[45]\d{2}\b/g) ?? [];
  const symptomTerms = unique(
    [...query.matchAll(/\b[A-Z][A-Za-z0-9_]*(?:Error|Exception|Warning)\s*:\s*([^\r\n]{3,240})/g)]
      .flatMap((match) => domainTokens(match[1])),
    12,
  );
  const domainTerms = unique([
    ...headlineTerms,
    ...errors.map(normalizeDomainToken),
    ...httpErrors,
    ...fallbackTerms,
  ], 16);
  return { taskType: classifyTaskType(query), paths, symbols, errors, strongTerms, domainTerms, symptomTerms };
}

export function signalMatchScore(signals: CodingTaskSignals, assetText: string): number {
  if (signals.strongTerms.length === 0) return 0;
  const text = assetText.toLowerCase();
  const matched = signals.strongTerms.filter((term) => text.includes(term.toLowerCase())).length;
  return Math.min(1, matched / Math.min(10, signals.strongTerms.length));
}

export function domainMatchScore(signals: CodingTaskSignals, assetText: string): number {
  if (signals.domainTerms.length === 0) return 0;
  return Math.min(1, domainMatchedTerms(signals, assetText).length / Math.min(4, signals.domainTerms.length));
}

export function domainMatchedTerms(signals: CodingTaskSignals, assetText: string): string[] {
  const assetTerms = new Set(domainTokens(assetText));
  return signals.domainTerms.filter((term) => assetTerms.has(term));
}

export function symptomMatchScore(signals: CodingTaskSignals, assetText: string): number {
  if (signals.symptomTerms.length === 0) return -1;
  const assetTerms = new Set(domainTokens(assetText));
  const matched = signals.symptomTerms.filter((term) => assetTerms.has(term)).length;
  return Math.min(1, matched / Math.min(2, signals.symptomTerms.length));
}

function normalizeTaskType(value: string): CodingTaskType {
  return classifyTaskType(value);
}

export function taskTypeMatchScore(taskType: CodingTaskType, applicability: AssetApplicability): number {
  if (taskType === "unknown" || !applicability.taskTypes?.length) return 0;
  return applicability.taskTypes.some((value) => normalizeTaskType(value) === taskType) ? 1 : 0;
}
