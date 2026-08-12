import { tokenize } from "./tokenizer.js";

export interface Bm25Document {
  id: string;
  text: string;
}

/** Small-corpus BM25 used for team assets; live source code still uses the repository search engine. */
export function scoreBm25(query: string, documents: Bm25Document[], k1 = 1.2, b = 0.75): Map<string, number> {
  const queryTokens = tokenize(query);
  const docTokens = documents.map((doc) => tokenize(doc.text));
  const averageLength = docTokens.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(1, docTokens.length);
  const documentFrequency = new Map<string, number>();
  for (const tokens of docTokens) {
    for (const token of new Set(tokens)) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
  }

  const raw = new Map<string, number>();
  documents.forEach((document, index) => {
    const tokens = docTokens[index];
    const termFrequency = new Map<string, number>();
    for (const token of tokens) termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    let score = 0;
    for (const token of queryTokens) {
      const frequency = termFrequency.get(token) ?? 0;
      if (frequency === 0) continue;
      const df = documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
      const denominator = frequency + k1 * (1 - b + b * tokens.length / Math.max(1, averageLength));
      score += idf * (frequency * (k1 + 1)) / denominator;
    }
    raw.set(document.id, score);
  });

  const max = Math.max(0, ...raw.values());
  return new Map([...raw].map(([id, score]) => [id, max === 0 ? 0 : score / max]));
}
