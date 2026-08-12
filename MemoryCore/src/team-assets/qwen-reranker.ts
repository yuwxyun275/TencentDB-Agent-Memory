import type {
  AssetCandidateRanker,
  AssetRankResult,
  AssetSelectionCandidate,
  CodingTaskContext,
} from "./types.js";

export interface QwenRerankerConfig {
  baseUrl: string;
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  attempts?: number;
}

interface RerankResponse {
  model?: string;
  results?: Array<{
    index?: number;
    relevance_score?: number;
    score?: number;
  }>;
  usage?: {
    prompt_tokens?: number;
    input_tokens?: number;
    total_tokens?: number;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveRerankUrl(url: string): string {
  const normalized = url.replace(/\/$/, "");
  return normalized.endsWith("/rerank") ? normalized : `${normalized}/rerank`;
}

function rankingDocument(candidate: AssetSelectionCandidate): string {
  const view = candidate.retrievalView ?? "project_detail";
  const scope = candidate.scopeLevel ?? "project";
  return [
    `Asset ID: ${candidate.asset.asset_id}`,
    `Scope: ${scope}`,
    `View: ${view}`,
    `Evidence: ${candidate.revision.evidence_state}`,
    candidate.searchText ?? [candidate.asset.name, candidate.revision.claim].filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n").slice(0, 8_000);
}

/** SiliconFlow-compatible Qwen3-Reranker adapter. It ranks relevance only. */
export class QwenAssetRelevanceRanker implements AssetCandidateRanker {
  private readonly model: string;

  constructor(private readonly config: QwenRerankerConfig) {
    this.model = config.model ?? "Qwen/Qwen3-Reranker-8B";
  }

  async rank(
    task: CodingTaskContext,
    candidates: AssetSelectionCandidate[],
    topN: number,
  ): Promise<AssetRankResult> {
    if (candidates.length === 0 || topN <= 0) {
      return {
        orderedAssetIds: [],
        scores: new Map(),
        usage: { model: this.model, inputTokens: 0, outputTokens: 0, totalTokens: 0, candidateCount: 0 },
      };
    }
    const documents = candidates.map(rankingDocument);
    const payload = await this.complete({
      model: this.model,
      query: [
        task.repository ? `Current repository: ${task.repository}` : "",
        task.paths?.length ? `Current paths: ${task.paths.join(", ")}` : "",
        task.query,
      ].filter(Boolean).join("\n").slice(0, 8_000),
      documents,
      top_n: Math.min(topN, candidates.length),
      return_documents: false,
      instruction: [
        "Rank reusable software-engineering assets for the current coding task.",
        "Prefer the same failure mechanism, actionable implementation constraint, or focused validation method.",
        "For cross-project abstract views, judge the trigger-root-cause-action-validation mechanism, not file-name overlap.",
        "Generic advice and merely sharing a language, repository topic, or component name are weak matches.",
      ].join(" "),
    });
    const scores = new Map<string, number>();
    const orderedAssetIds: string[] = [];
    for (const result of payload.results ?? []) {
      const index = Number(result.index);
      if (!Number.isInteger(index) || index < 0 || index >= candidates.length) continue;
      const assetId = candidates[index].asset.asset_id;
      if (scores.has(assetId)) continue;
      const rawScore = Number(result.relevance_score ?? result.score ?? 0);
      scores.set(assetId, Number.isFinite(rawScore) ? rawScore : 0);
      orderedAssetIds.push(assetId);
    }
    const inputTokens = payload.usage?.prompt_tokens ?? payload.usage?.input_tokens ?? 0;
    return {
      orderedAssetIds,
      scores,
      usage: {
        model: payload.model ?? this.model,
        inputTokens,
        outputTokens: 0,
        totalTokens: payload.usage?.total_tokens ?? inputTokens,
        candidateCount: candidates.length,
      },
    };
  }

  private async complete(body: Record<string, unknown>): Promise<RerankResponse> {
    const attempts = Math.max(1, this.config.attempts ?? 2);
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 60_000);
      try {
        const response = await fetch(resolveRerankUrl(this.config.baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await response.text();
        if (response.ok) return JSON.parse(text) as RerankResponse;
        lastError = new Error(`Qwen reranker provider HTTP ${response.status}: ${text.slice(0, 300)}`);
        if (![429, 500, 502, 503, 504].includes(response.status) || attempt === attempts) throw lastError;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === attempts) throw lastError;
      } finally {
        clearTimeout(timer);
      }
      await sleep(Math.min(8_000, 1_000 * 2 ** (attempt - 1)));
    }
    throw lastError ?? new Error("Qwen reranker failed");
  }
}
