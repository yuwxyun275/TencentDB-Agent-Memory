const LATIN_OR_NUMBER = /[\p{L}\p{N}_-]+/gu;
const HAN_RUN = /\p{Script=Han}+/gu;

/** Tokenizer for small mixed Chinese/English asset collections. */
export function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = normalized.match(LATIN_OR_NUMBER) ?? [];
  const hanRuns: string[] = normalized.match(HAN_RUN) ?? [];
  for (const run of hanRuns) {
    if (run.length === 1) tokens.push(run);
    for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2));
  }
  return [...new Set(tokens.filter(Boolean))];
}

export function jaccardSimilarity(left: string, right: string): number {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / Math.max(1, a.size + b.size - intersection);
}
