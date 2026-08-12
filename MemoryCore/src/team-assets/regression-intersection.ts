import type { HistoricalRegressionIntersection } from "./types.js";

interface ParsedCall {
  callee: string;
  source: string;
  args: string[];
  positionalIndexes: number[];
}

const CALL_START = /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\(/g;
const NON_CALL_KEYWORDS = new Set(["def", "for", "if", "return", "while", "with"]);

function matchingParen(text: string, openIndex: number): number | undefined {
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

function splitTopLevelArgs(value: string): string[] {
  const args: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) {
      args.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  const finalArg = value.slice(start).trim();
  if (finalArg) args.push(finalArg);
  return args.filter(Boolean);
}

function isNamedArgument(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(value);
}

function extractCalls(text: string): ParsedCall[] {
  const calls: ParsedCall[] = [];
  CALL_START.lastIndex = 0;
  for (const match of text.matchAll(CALL_START)) {
    const callee = match[1];
    if (NON_CALL_KEYWORDS.has(callee)) continue;
    const openIndex = (match.index ?? 0) + match[0].lastIndexOf("(");
    const closeIndex = matchingParen(text, openIndex);
    if (closeIndex === undefined) continue;
    const args = splitTopLevelArgs(text.slice(openIndex + 1, closeIndex));
    if (args.length === 0) continue;
    calls.push({
      callee,
      source: `${callee}(${args.join(", ")})`,
      args,
      positionalIndexes: args.flatMap((arg, index) => isNamedArgument(arg) ? [] : [index]),
    });
  }
  return calls;
}

function isLiteralEdgeCase(value: string): boolean {
  const normalized = value.trim();
  return /^(?:[-+]?\d+(?:\.\d+)?|True|False|None|null|undefined|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[.*\]|\{.*\})$/s
    .test(normalized);
}

function callBasename(value: string): string {
  return value.split(".").at(-1) ?? value;
}

function hintedLiteralPositions(hints: string, callee: string): Set<number> {
  const positions = new Set<number>();
  for (const call of extractCalls(hints)) {
    if (callBasename(call.callee) !== callBasename(callee)) continue;
    call.positionalIndexes.forEach((argIndex, position) => {
      if (/^(?:scalar|literal|none|null|empty)$/i.test(call.args[argIndex].trim())) {
        positions.add(position + 1);
      }
    });
  }
  return positions;
}

function normalizeParameterName(value: string): string {
  return value
    .replace(/^\*+/, "")
    .split("=")[0]
    .split(":")[0]
    .trim();
}

function deriveOwnershipInvariant(
  historicalPatchText: string,
  callee: string,
): HistoricalRegressionIntersection["ownershipInvariant"] {
  const addedText = historicalPatchText.split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");
  const getter = addedText.match(
    /getattr\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\2\s*,\s*(\{\}|\[\]|None|null|undefined)\s*\)/,
  );
  if (!getter) return undefined;
  const sourceName = getter[1];
  const functionName = callBasename(callee).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const signature = historicalPatchText.match(
    new RegExp(`(?:def|function)\\s+${functionName}\\s*\\(([^)]*)\\)`),
  );
  if (!signature) return undefined;
  const parameters = splitTopLevelArgs(signature[1]).map(normalizeParameterName);
  const sourceIndex = parameters.indexOf(sourceName);
  if (sourceIndex < 0) return undefined;
  return {
    sourceName,
    sourceArgumentPosition: sourceIndex + 1,
    metadataField: getter[3],
    fallback: getter[4],
  };
}

/**
 * Derive executable-looking cross cases without inventing an expected result.
 * Only literal historical arguments are substituted so the sketch remains
 * self-contained and does not depend on a missing historical fixture.
 */
export function deriveHistoricalRegressionIntersection(
  currentText: string,
  historicalTestText: string,
  historicalHints = "",
  historicalPatchText = "",
): HistoricalRegressionIntersection | undefined {
  const currentCalls = extractCalls(currentText);
  const priorCalls = extractCalls(historicalTestText);
  let best: { current: ParsedCall; prior: ParsedCall; score: number } | undefined;
  for (const current of currentCalls) {
    for (const prior of priorCalls) {
      if (callBasename(current.callee) !== callBasename(prior.callee)) continue;
      const sharedPositions = Math.min(current.positionalIndexes.length, prior.positionalIndexes.length);
      if (sharedPositions < 2) continue;
      const score = sharedPositions + (current.callee === prior.callee ? 10 : 0);
      if (!best || score > best.score) best = { current, prior, score };
    }
  }
  if (!best) return undefined;

  const variants: HistoricalRegressionIntersection["variants"] = [];
  const sharedPositions = Math.min(best.current.positionalIndexes.length, best.prior.positionalIndexes.length);
  for (let position = 0; position < sharedPositions; position += 1) {
    const currentIndex = best.current.positionalIndexes[position];
    const priorIndex = best.prior.positionalIndexes[position];
    const currentArg = best.current.args[currentIndex];
    const priorArg = best.prior.args[priorIndex];
    if (currentArg.replace(/\s+/g, "") === priorArg.replace(/\s+/g, "")) continue;
    if (!isLiteralEdgeCase(priorArg)) continue;
    const args = [...best.current.args];
    args[currentIndex] = priorArg;
    variants.push({
      argumentPosition: position + 1,
      call: `${best.current.callee}(${args.join(", ")})`,
    });
    if (variants.length >= 3) break;
  }
  if (variants.length === 0) return undefined;
  const hintedPositions = hintedLiteralPositions(historicalHints, best.current.callee);
  const focusedVariants = hintedPositions.size > 0
    ? variants.filter((variant) => hintedPositions.has(variant.argumentPosition))
    : variants;
  if (focusedVariants.length === 0) return undefined;
  return {
    currentCall: best.current.source,
    priorCall: best.prior.source,
    ownershipInvariant: deriveOwnershipInvariant(historicalPatchText, best.current.callee),
    variants: focusedVariants,
  };
}

function normalizedArgument(value: string): string {
  return value.replace(/\s+/g, "");
}

function candidateCoversVariant(
  candidate: ParsedCall,
  current: ParsedCall,
  expected: ParsedCall,
  argumentPosition: number,
): boolean {
  if (callBasename(candidate.callee) !== callBasename(expected.callee)) return false;
  if (candidate.positionalIndexes.length < expected.positionalIndexes.length) return false;
  const expectedIndex = expected.positionalIndexes[argumentPosition - 1];
  const candidateIndex = candidate.positionalIndexes[argumentPosition - 1];
  if (expectedIndex === undefined || candidateIndex === undefined) return false;
  if (normalizedArgument(candidate.args[candidateIndex]) !== normalizedArgument(expected.args[expectedIndex])) {
    return false;
  }
  for (let position = 0; position < current.positionalIndexes.length; position += 1) {
    if (position + 1 === argumentPosition) continue;
    const currentArg = current.args[current.positionalIndexes[position]];
    const candidateArg = candidate.args[candidate.positionalIndexes[position]];
    if (!candidateArg) return false;
    if (!isLiteralEdgeCase(currentArg) && isLiteralEdgeCase(candidateArg)) return false;
  }
  return true;
}

function hasOwnershipAssertions(
  addedText: string,
  assignmentName: string,
  intersection: HistoricalRegressionIntersection,
): boolean {
  const ownership = intersection.ownershipInvariant;
  if (!ownership) return true;
  const escapedName = assignmentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedField = ownership.metadataField.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const assertion = new RegExp(
    `\\bassert\\s+${escapedName}((?:\\.[A-Za-z_][A-Za-z0-9_]*)*\\.${escapedField})\\s*==\\s*(.+)$`,
  );
  let direct = false;
  let nested = false;
  for (const line of addedText.split(/\r?\n/)) {
    const match = line.match(assertion);
    if (!match) continue;
    const rightHandSide = match[2].replace(/\s+#.*$/, "").trim();
    if (normalizedArgument(rightHandSide) !== normalizedArgument(ownership.fallback)) continue;
    if (match[1] === `.${ownership.metadataField}`) direct = true;
    else nested = true;
  }
  return direct && nested;
}

/** Check added diff lines for a semantic one-factor call, allowing fixture names to differ. */
export function coveredRegressionVariant(
  diff: string,
  intersection: HistoricalRegressionIntersection,
  argumentPosition: number,
): boolean {
  const variant = intersection.variants.find((item) => item.argumentPosition === argumentPosition);
  if (!variant) return false;
  const current = extractCalls(intersection.currentCall)[0];
  const expected = extractCalls(variant.call)[0];
  if (!current || !expected) return false;
  const addedText = diff.split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");
  const expectedIndex = expected.positionalIndexes[argumentPosition - 1];
  if (expectedIndex === undefined) return false;
  if (!intersection.ownershipInvariant
    || intersection.ownershipInvariant.sourceArgumentPosition !== argumentPosition) {
    return extractCalls(addedText).some((candidate) => (
      candidateCoversVariant(candidate, current, expected, argumentPosition)
    ));
  }
  return addedText.split(/\r?\n/).some((line) => {
    const assignment = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (!assignment) return false;
    const candidate = extractCalls(assignment[2]).find((call) => (
      candidateCoversVariant(call, current, expected, argumentPosition)
    ));
    return Boolean(candidate) && hasOwnershipAssertions(addedText, assignment[1], intersection);
  });
}
