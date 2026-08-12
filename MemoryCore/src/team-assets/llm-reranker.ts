import { buildTaskRetrievalQuery, extractTaskSignals } from "./task-signals.js";
import type {
  AssetCandidateReranker,
  AssetRelevanceJudgment,
  AssetRerankResult,
  AssetSelectionCandidate,
  CodingTaskContext,
} from "./types.js";

export interface OpenAICompatibleRerankerConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  attempts?: number;
}

interface ChatCompletionResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

interface DecisionPayload {
  decisions?: Array<{
    asset_id?: string;
    relevant?: boolean;
    adds_new_information?: boolean;
    changes_action?: boolean;
    confidence?: number;
    reason?: string;
    matched_aspects?: string[];
    novel_aspects?: string[];
    expected_action_change?: string;
    relationship?: string;
    utility_type?: string;
    evidence_fact?: string;
  }>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveChatCompletionsUrl(url: string): string {
  const normalized = url.replace(/\/$/, "");
  return normalized.endsWith("/chat/completions") ? normalized : `${normalized}/chat/completions`;
}

function parseJsonObject(text: string): DecisionPayload {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? text;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("reranker response does not contain a JSON object");
  return JSON.parse(fenced.slice(start, end + 1)) as DecisionPayload;
}

function candidatePayload(candidate: AssetSelectionCandidate): Record<string, unknown> {
  const crossProjectAbstract = candidate.retrievalView === "cross_project_abstract";
  return {
    asset_id: candidate.asset.asset_id,
    type: candidate.revision.asset_kind,
    title: crossProjectAbstract
      ? `Cross-project mechanism: ${candidate.mechanismSignature?.family ?? candidate.revision.asset_kind}`
      : candidate.asset.name,
    scope: candidate.scopeLevel,
    view: candidate.retrievalView,
    // Cross-project judgments must see the governed abstract view, not the
    // source repository's concrete paths, symbols, or project-specific claim.
    asset_text: (crossProjectAbstract
      ? candidate.searchText
      : candidate.revision.claim
    )?.slice(0, 1_600) ?? "",
    mechanism: candidate.mechanismSignature,
    applicability: {
      paths: candidate.applicability.paths ?? [],
      versions: candidate.applicability.versions ?? [],
      task_types: candidate.applicability.taskTypes ?? [],
      prerequisites: candidate.applicability.prerequisites ?? [],
      risks: candidate.applicability.risks ?? [],
    },
    evidence_state: candidate.revision.evidence_state,
    evidence_summary: candidate.revision.evidence_summary?.slice(0, 800) ?? "",
    source_count: candidate.sources.length,
    ...(!crossProjectAbstract ? {
      source_refs: candidate.sources.slice(0, 4).map((source) => (
        source.source_span ? `${source.source_uri}#${source.source_span}` : source.source_uri
      )),
    } : {}),
  };
}

export class OpenAICompatibleAssetReranker implements AssetCandidateReranker {
  constructor(private readonly config: OpenAICompatibleRerankerConfig) {}

  async rerank(task: CodingTaskContext, candidates: AssetSelectionCandidate[]): Promise<AssetRerankResult> {
    if (candidates.length === 0) {
      return {
        judgments: new Map(),
        usage: { model: this.config.model, inputTokens: 0, outputTokens: 0, totalTokens: 0, candidateCount: 0 },
      };
    }
    const signals = extractTaskSignals(task.query);
    const taskSummary = buildTaskRetrievalQuery(task.query, signals).slice(0, 4_000);
    const system = [
      "You are a strict relevance verifier for reusable software-engineering assets.",
      "Approve an asset only when it contains a concrete fact, failure mode, code location, constraint, or test method that directly helps solve the current issue.",
      "Classify relationship as exact_problem, same_mechanism, same_component, superficial, or unrelated. Only exact_problem and same_mechanism may be relevant.",
      "same_component means the asset touches nearby code but has a different root cause; it must be rejected.",
      "The task statement is already visible to the coding agent. Repeating its diagnosis, proposed fix, paths, or constraints has zero marginal value.",
      "Set adds_new_information=true only when the asset supplies at least one concrete, actionable detail absent from the task statement. Name those details in novel_aspects.",
      "Use a counterfactual test: if removing the asset would not change the likely code diff, focused test choice, or risk mitigation, set adds_new_information=false.",
      "Set changes_action=true only when you can state a specific different code edit, focused test, or risk check the agent should perform because of the asset.",
      "Explaining why the task's exact proposed fix works is not an action change. A new focused regression test or a missing condition that alters the patch is an action change.",
      "Issue numbers, historical provenance, explanatory background, and restating an explicit or implied task constraint are not new actionable information.",
      "Read stack traces and examples as proof of the current implementation state. If the task shows that an option, parameter, branch, or call already exists, reject an older asset whose proposed action is merely to introduce it.",
      "A historical change that created the feature is not automatically a solution to a later regression in that feature. Approve it only if it states the missing condition, test, or compatibility rule needed by the current regression.",
      "Never invent a causal bridge between the task and an asset. Sharing a wrapper function is insufficient when the task reports an index-length mismatch but the asset only addresses dtypes, naming, or another symptom.",
      "Each novel_aspect must be standalone and state the exact action-changing fact; otherwise return an empty list.",
      "Same repository, language, broad topic, generic workflow, or same file alone is NOT sufficient.",
      "A nearby subsystem or option is not enough: reject a candidate about a different exception, root cause, or behavior even if it mentions the same flag or hook.",
      "Approve only if the asset is likely to reduce concrete exploration, prevent a specific mistake, or determine a code/test decision.",
      "Reject assets about a different root cause even when words overlap. When uncertain, reject.",
      "Set utility_type to code_change, test_choice, risk_check, or none. A relevant asset cannot use none.",
      "evidence_fact must quote or tightly paraphrase one concrete fact from the asset that supports the action. Do not expose hidden reasoning.",
      "Return JSON only: {\"decisions\":[{\"asset_id\":string,\"relationship\":\"exact_problem|same_mechanism|same_component|superficial|unrelated\",\"utility_type\":\"code_change|test_choice|risk_check|none\",\"relevant\":boolean,\"adds_new_information\":boolean,\"changes_action\":boolean,\"confidence\":0..1,\"reason\":string,\"matched_aspects\":[string],\"novel_aspects\":[string],\"expected_action_change\":string,\"evidence_fact\":string}]}.",
      "Include exactly one decision for every supplied asset_id.",
    ].join("\n");
    const user = JSON.stringify({
      task: {
        repository: task.repository,
        version: task.version,
        paths: task.paths ?? [],
        problem: taskSummary,
      },
      candidates: candidates.map(candidatePayload),
    });
    const response = await this.complete(system, user);
    const content = response.choices?.[0]?.message?.content;
    if (!content) throw new Error("reranker returned no content");
    const payload = parseJsonObject(content);
    const allowedIds = new Set(candidates.map((candidate) => candidate.asset.asset_id));
    const judgments = new Map<string, AssetRelevanceJudgment>();
    for (const decision of payload.decisions ?? []) {
      if (!decision.asset_id || !allowedIds.has(decision.asset_id) || judgments.has(decision.asset_id)) continue;
      judgments.set(decision.asset_id, {
        relevant: decision.relevant === true,
        addsNewInformation: decision.adds_new_information === true,
        changesAction: decision.changes_action === true,
        confidence: Math.max(0, Math.min(1, Number(decision.confidence) || 0)),
        reason: String(decision.reason ?? "No reason provided.").slice(0, 500),
        matchedAspects: Array.isArray(decision.matched_aspects)
          ? decision.matched_aspects.map(String).slice(0, 8)
          : [],
        novelAspects: Array.isArray(decision.novel_aspects)
          ? decision.novel_aspects.map(String).slice(0, 8)
          : [],
        expectedActionChange: decision.expected_action_change
          ? String(decision.expected_action_change).slice(0, 500)
          : undefined,
        relationship: ["exact_problem", "same_mechanism", "same_component", "superficial", "unrelated"].includes(
          String(decision.relationship),
        ) ? decision.relationship as AssetRelevanceJudgment["relationship"] : undefined,
        utilityType: ["code_change", "test_choice", "risk_check", "none"].includes(String(decision.utility_type))
          ? decision.utility_type as AssetRelevanceJudgment["utilityType"]
          : undefined,
        evidenceFact: decision.evidence_fact ? String(decision.evidence_fact).slice(0, 500) : undefined,
      });
    }
    const usage = response.usage ?? {};
    const inputTokens = usage.prompt_tokens ?? 0;
    const outputTokens = usage.completion_tokens ?? 0;
    return {
      judgments,
      usage: {
        model: response.model ?? this.config.model,
        inputTokens,
        outputTokens,
        totalTokens: usage.total_tokens ?? inputTokens + outputTokens,
        candidateCount: candidates.length,
      },
    };
  }

  private async complete(system: string, user: string): Promise<ChatCompletionResponse> {
    const attempts = Math.max(1, this.config.attempts ?? 2);
    let useJsonFormat = true;
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 60_000);
      try {
        const response = await fetch(resolveChatCompletionsUrl(this.config.baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify({
            model: this.config.model,
            // DeepSeek V4 defaults to thinking mode. A binary relevance gate
            // needs a short deterministic JSON answer, not a long reasoning
            // trace that can consume the entire output budget.
            thinking: { type: "disabled" },
            temperature: 0,
            max_tokens: 4_000,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (response.ok) return JSON.parse(text) as ChatCompletionResponse;
        if (response.status === 400 && useJsonFormat) {
          useJsonFormat = false;
          lastError = new Error(`reranker JSON response format unsupported (${response.status})`);
          continue;
        }
        lastError = new Error(`reranker provider HTTP ${response.status}: ${text.slice(0, 300)}`);
        if (![429, 500, 502, 503, 504].includes(response.status) || attempt === attempts) throw lastError;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === attempts) throw lastError;
      } finally {
        clearTimeout(timer);
      }
      await sleep(Math.min(8_000, 1_000 * 2 ** (attempt - 1)));
    }
    throw lastError ?? new Error("reranker failed");
  }
}
