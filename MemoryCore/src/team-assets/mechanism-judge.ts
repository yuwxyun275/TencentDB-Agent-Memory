import type { MechanismLabelPair } from "./mechanism-similarity.js";

export type MechanismPairLabel = "same_mechanism" | "related_but_different" | "unrelated";

export interface MechanismPairJudgment {
  pairId: string;
  label: MechanismPairLabel;
  confidence: number;
  sharedMechanism?: string;
  criticalDifference?: string;
  reasons: string[];
}

export interface MechanismPairJudgeUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
}

export interface MechanismScoreBand {
  label: string;
  minInclusive: number;
  maxExclusive: number;
}

export interface BandedMechanismPair {
  pair: MechanismLabelPair;
  band: MechanismScoreBand;
}

export interface DeepSeekMechanismPairJudgeOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  attempts?: number;
  onUsage?: (usage: Omit<MechanismPairJudgeUsage, "calls">) => void;
  onBatch?: (judgments: MechanismPairJudgment[], completed: number, total: number) => void;
}

const LABELS = new Set<MechanismPairLabel>([
  "same_mechanism", "related_but_different", "unrelated",
]);

function parseJsonObject(content: string): Record<string, unknown> {
  return JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as Record<string, unknown>;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(String).map((item) => item.trim()).filter(Boolean).slice(0, 5)
    : [];
}

export function normalizeMechanismPairJudgments(
  rawJudgments: unknown,
  allowedPairIds: Set<string>,
): MechanismPairJudgment[] {
  const result: MechanismPairJudgment[] = [];
  const seen = new Set<string>();
  for (const rawValue of Array.isArray(rawJudgments) ? rawJudgments : []) {
    if (!rawValue || typeof rawValue !== "object") continue;
    const raw = rawValue as Record<string, unknown>;
    const pairId = typeof raw.pair_id === "string" ? raw.pair_id : "";
    const label = raw.label as MechanismPairLabel;
    if (!allowedPairIds.has(pairId) || seen.has(pairId) || !LABELS.has(label)) continue;
    seen.add(pairId);
    result.push({
      pairId,
      label,
      confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0)),
      sharedMechanism: typeof raw.shared_mechanism === "string" && raw.shared_mechanism.trim()
        ? raw.shared_mechanism.trim().slice(0, 1200)
        : undefined,
      criticalDifference: typeof raw.critical_difference === "string" && raw.critical_difference.trim()
        ? raw.critical_difference.trim().slice(0, 1200)
        : undefined,
      reasons: stringList(raw.reasons),
    });
  }
  return result;
}

function pairPayload(pair: MechanismLabelPair): Record<string, unknown> {
  const asset = (side: MechanismLabelPair["left"]) => ({
    repository: side.repository,
    kind: side.kind,
    title: side.title,
    claim: side.claim.slice(0, 1800),
    mechanism_signature: side.mechanism_signature,
  });
  return {
    pair_id: pair.pair_id,
    embedding_similarity: pair.similarity,
    left: asset(pair.left),
    right: asset(pair.right),
  };
}

export class DeepSeekMechanismPairJudge {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly attempts: number;

  constructor(private readonly options: DeepSeekMechanismPairJudgeOptions) {
    this.model = options.model ?? "deepseek-v4-flash";
    this.baseUrl = (options.baseUrl ?? "https://api.deepseek.com").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.attempts = Math.max(1, options.attempts ?? 3);
  }

  private async request(pairs: MechanismLabelPair[]): Promise<MechanismPairJudgment[]> {
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.options.apiKey}` },
          signal: controller.signal,
          body: JSON.stringify({
            model: this.model,
            thinking: { type: "disabled" },
            temperature: 0,
            max_tokens: 5_000,
            response_format: { type: "json_object" },
            messages: [
              {
                role: "system",
                content: [
                  "你是严格的软件工程因果机制审核器。逐对判断两条历史资产能否抽象为同一条可复用机制。",
                  "same_mechanism 仅在以下条件全部满足时使用：抽象后的触发条件相同、根因相同、修复原理相同、验证逻辑兼容。允许仓库和领域不同。",
                  "related_but_different 用于主题或技术相近，但根因、修复原理或适用边界不同的情况。unrelated 用于仅有表面文字相似或无实质关系。",
                  "绝不能因为都涉及文档、正则、API、测试、依赖或模型就判定为 same_mechanism。embedding_similarity 只能用于召回，不能作为结论证据。",
                  "如果去掉仓库、路径、类名、函数名和项目 API 后，无法写出一条同时准确覆盖两者的条件→根因→动作→验证规则，就不能判 same_mechanism。",
                  "输出 JSON 对象 {judgments:[{pair_id,label,confidence,shared_mechanism,critical_difference,reasons}]}。",
                  "label 只能是 same_mechanism、related_but_different、unrelated；不得遗漏或新增 pair_id。confidence 为0到1。",
                ].join("\n"),
              },
              { role: "user", content: JSON.stringify(pairs.map(pairPayload)) },
            ],
          }),
        });
        const responseText = await response.text();
        if (!response.ok) throw new Error(`mechanism pair judge failed: HTTP ${response.status} ${responseText.slice(0, 300)}`);
        const body = JSON.parse(responseText) as {
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        const content = body.choices?.[0]?.message?.content;
        if (!content) throw new Error("mechanism pair judge returned no content");
        const inputTokens = body.usage?.prompt_tokens ?? 0;
        const outputTokens = body.usage?.completion_tokens ?? 0;
        this.options.onUsage?.({
          model: body.model ?? this.model,
          inputTokens,
          outputTokens,
          totalTokens: body.usage?.total_tokens ?? inputTokens + outputTokens,
        });
        const parsed = parseJsonObject(content);
        const allowed = new Set(pairs.map((pair) => pair.pair_id));
        const normalized = normalizeMechanismPairJudgments(parsed.judgments, allowed);
        if (normalized.length !== pairs.length) {
          throw new Error(`mechanism pair judge returned ${normalized.length}/${pairs.length} valid judgments`);
        }
        return normalized;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === this.attempts) throw lastError;
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(8_000, 1_000 * 2 ** (attempt - 1))));
    }
    throw lastError ?? new Error("mechanism pair judge failed");
  }

  async judgePairs(
    pairs: MechanismLabelPair[],
    batchSize = 8,
    concurrency = 1,
  ): Promise<Map<string, MechanismPairJudgment>> {
    const result = new Map<string, MechanismPairJudgment>();
    const size = Math.max(1, Math.floor(batchSize));
    const batches = Array.from({ length: Math.ceil(pairs.length / size) }, (_, index) => (
      pairs.slice(index * size, (index + 1) * size)
    ));
    const workerCount = Math.min(batches.length, Math.max(1, Math.floor(concurrency)));
    let nextBatch = 0;
    let completed = 0;
    let firstError: Error | undefined;
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const batchIndex = nextBatch;
        nextBatch += 1;
        const batch = batches[batchIndex];
        if (!batch) return;
        try {
          const judgments = await this.request(batch);
          for (const judgment of judgments) result.set(judgment.pairId, judgment);
          completed += batch.length;
          this.options.onBatch?.(judgments, completed, pairs.length);
        } catch (error) {
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;
    return result;
  }
}

/** Deterministic coverage of the entire below-threshold score range. */
export function selectStratifiedAuditPairs(
  pairs: MechanismLabelPair[],
  count: number,
): MechanismLabelPair[] {
  const sorted = [...pairs].sort((left, right) => left.similarity - right.similarity);
  const limit = Math.min(sorted.length, Math.max(0, Math.floor(count)));
  if (limit === 0) return [];
  if (limit === sorted.length) return sorted;
  const selected: MechanismLabelPair[] = [];
  const used = new Set<number>();
  for (let index = 0; index < limit; index += 1) {
    const position = Math.min(sorted.length - 1, Math.floor(((index + 0.5) * sorted.length) / limit));
    if (!used.has(position)) {
      used.add(position);
      selected.push(sorted[position]);
    }
  }
  return selected;
}

/** Deterministically samples the full score range inside every configured band. */
export function selectStratifiedAuditPairsByBands(
  pairs: MechanismLabelPair[],
  bands: MechanismScoreBand[],
  countPerBand: number,
): BandedMechanismPair[] {
  const limit = Math.max(0, Math.floor(countPerBand));
  if (limit === 0) return [];
  const seen = new Set<string>();
  const result: BandedMechanismPair[] = [];
  for (const band of bands) {
    if (!band.label.trim()) throw new Error("score band label cannot be empty");
    if (!Number.isFinite(band.minInclusive) || !Number.isFinite(band.maxExclusive)) {
      throw new Error(`score band ${band.label} must use finite bounds`);
    }
    if (band.maxExclusive <= band.minInclusive) {
      throw new Error(`score band ${band.label} has an invalid range`);
    }
    const eligible = pairs.filter((pair) => (
      pair.similarity >= band.minInclusive && pair.similarity < band.maxExclusive
    ));
    for (const pair of selectStratifiedAuditPairs(eligible, limit)) {
      if (seen.has(pair.pair_id)) continue;
      seen.add(pair.pair_id);
      result.push({ pair, band });
    }
  }
  return result;
}
