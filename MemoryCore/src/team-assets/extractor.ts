import type { TeamAssetKind } from "../metadata/types.js";
import { normalizeAssetApplicability } from "./applicability.js";
import { normalizeExecutablePlaybook } from "./executable-asset.js";
import { MECHANISM_FAMILY_TAXONOMY, normalizeMechanismSignature } from "./mechanism.js";
import type { ExtractedAssetCandidate, NormalizedTrajectory } from "./types.js";

export interface AssetExtractor {
  extract(trajectory: NormalizedTrajectory): Promise<ExtractedAssetCandidate[]>;
}

export interface DeepSeekAssetExtractorOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxTrajectoryChars?: number;
  attempts?: number;
  onUsage?: (usage: AssetExtractionUsage) => void;
}

export interface AssetExtractionUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

const KINDS = new Set<TeamAssetKind>([
  "project_convention", "historical_solution", "failure_pattern", "code_knowledge",
  "product_knowledge", "test_strategy", "skill", "workflow",
]);

function parseJsonObject(content: string): unknown {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(stripped);
}

function normalizeCandidate(raw: Record<string, unknown>): ExtractedAssetCandidate | null {
  if (!KINDS.has(raw.kind as TeamAssetKind)) return null;
  if (typeof raw.title !== "string" || typeof raw.claim !== "string") return null;
  const rubric = (raw.extraction_rubric ?? raw.extractionRubric) as Record<string, unknown> | undefined;
  const score = (value: unknown) => Math.max(0, Math.min(4, Number(value) || 0));
  return {
    kind: raw.kind as TeamAssetKind,
    title: raw.title.trim(),
    claim: raw.claim.trim(),
    applicability: normalizeAssetApplicability(raw.applicability),
    playbook: normalizeExecutablePlaybook(raw.playbook),
    mechanismSignature: normalizeMechanismSignature(raw.mechanism_signature ?? raw.mechanismSignature),
    sourceEventIds: Array.isArray(raw.source_event_ids) ? raw.source_event_ids.map(String) : [],
    evidenceSummary: typeof raw.evidence_summary === "string" ? raw.evidence_summary : undefined,
    testEvidence: Array.isArray(raw.test_evidence)
      ? raw.test_evidence.map((item) => {
          const value = item as Record<string, unknown>;
          return { eventId: String(value.event_id ?? ""), command: typeof value.command === "string" ? value.command : undefined, passed: value.passed === true };
        }).filter((item) => item.eventId)
      : undefined,
    extractionRubric: rubric ? {
      faithfulness: score(rubric.faithfulness),
      specificity: score(rubric.specificity),
      applicability: score(rubric.applicability),
      actionability: score(rubric.actionability),
    } : undefined,
    risks: Array.isArray(raw.risks) ? raw.risks.map(String) : undefined,
  };
}

function truncateEventContent(content: string, limit: number): string {
  if (content.length <= limit) return content;
  const head = Math.max(1, Math.floor(limit * 0.65));
  const tail = Math.max(1, limit - head);
  return `${content.slice(0, head)}\n...[${content.length - limit} chars omitted]...\n${content.slice(-tail)}`;
}

/** Preserve task setup, validation signals and the final outcome instead of a raw prefix. */
export function renderTrajectoryEvidence(trajectory: NormalizedTrajectory, maxChars: number): string {
  if (trajectory.events.length === 0) return "";
  const priority = new Set<number>();
  trajectory.events.slice(0, 4).forEach((_, index) => priority.add(index));
  const tailStart = Math.max(0, trajectory.events.length - 16);
  for (let index = tailStart; index < trajectory.events.length; index += 1) priority.add(index);
  const validationPattern = /(?:pytest|tox\b|npm\s+test|pnpm\s+test|cargo\s+test|go\s+test|\bpassed\b|\bfailed\b|\bsubmit\b|diff --git)/i;
  trajectory.events.forEach((event, index) => {
    if (validationPattern.test(`${event.toolName ?? ""}\n${event.content}`)) priority.add(index);
  });

  const indices = [...priority].sort((left, right) => left - right);
  const separatorBudget = Math.max(0, indices.length - 1) * 2;
  const perEvent = Math.max(120, Math.floor((maxChars - separatorBudget) / Math.max(1, indices.length)) - 140);
  const blocks: string[] = [];
  let previous = -1;
  for (const index of indices) {
    if (previous >= 0 && index > previous + 1) blocks.push(`[${index - previous - 1} intermediate events omitted]`);
    const event = trajectory.events[index];
    const alias = `E${String(index + 1).padStart(4, "0")}`;
    const header = `[${alias}] source=${event.eventId} role=${event.role}${event.toolName ? ` tool=${event.toolName}` : ""}${event.exitCode != null ? ` exit=${event.exitCode}` : ""}`;
    blocks.push(`${header}\n${truncateEventContent(event.content, perEvent)}`);
    previous = index;
  }
  return blocks.join("\n\n").slice(0, maxChars);
}

function resolveTrajectoryReferences(
  candidate: ExtractedAssetCandidate,
  trajectory: NormalizedTrajectory,
): ExtractedAssetCandidate {
  const exact = new Set(trajectory.events.map((event) => event.eventId));
  const resolve = (reference: string): string => {
    if (exact.has(reference)) return reference;
    const match = reference.match(/^E(\d{4})$/i);
    const index = match ? Number(match[1]) - 1 : -1;
    return index >= 0 && index < trajectory.events.length
      ? trajectory.events[index].eventId
      : reference;
  };
  return {
    ...candidate,
    sourceEventIds: [...new Set(candidate.sourceEventIds.map(resolve))],
    testEvidence: candidate.testEvidence?.map((test) => ({ ...test, eventId: resolve(test.eventId) })),
  };
}

export class DeepSeekAssetExtractor implements AssetExtractor {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxTrajectoryChars: number;
  private readonly attempts: number;

  constructor(private readonly options: DeepSeekAssetExtractorOptions) {
    this.model = options.model ?? "deepseek-v4-flash";
    this.baseUrl = (options.baseUrl ?? "https://api.deepseek.com").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxTrajectoryChars = options.maxTrajectoryChars ?? 80_000;
    this.attempts = Math.max(1, options.attempts ?? 3);
  }

  async extract(trajectory: NormalizedTrajectory): Promise<ExtractedAssetCandidate[]> {
    const eventText = renderTrajectoryEvidence(trajectory, this.maxTrajectoryChars);
    const sourceType = typeof trajectory.metadata.source_type === "string"
      ? trajectory.metadata.source_type
      : "agent_trajectory";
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
            max_tokens: 6_000,
            response_format: { type: "json_object" },
            messages: [
              {
                role: "system",
                content: [
                "你是 AI Coding 团队资产提取器。只提取未来任务可复用、且能被给定事件直接支持的工程经验。",
                "禁止把一次性任务答案、未经执行的建议或模型猜测写成经验。禁止编造事件 ID、测试结果、文件、版本或 Commit。",
                "优先从最终提交补丁、成功测试和 resolved 结果提取有效方案。探索阶段失败的编辑不能写成 historical_solution，只能在有直接证据时写成 failure_pattern。",
                "当 resolved=false 时，整条轨迹没有成功结果背书：只能提取有直接事件证据的 failure_pattern；不得输出 historical_solution、code_knowledge、test_strategy、skill、workflow 或其他正向经验。",
                "若输入包含 tool=accepted_historical_patch 或 accepted_historical_test_patch，它们代表项目最终接受的历史变更，证据优先级高于 Agent 探索过程和其临时提交；方案、边界和测试断言必须与这些 accepted 事件一致。",
                "source_type=swebench_reference 表示输入只有历史 Issue、被接受的参考补丁和测试契约，不包含 Agent 解题过程。此时禁止臆造工具调用、分析步骤、失败尝试或测试执行结果；没有过程证据时不要生成 failure_pattern 或 workflow。",
                "参考补丁中修改了测试文件，不代表测试已经执行或通过。对 source_type=swebench_reference，除非输入另有真实测试命令及 exit=0 的工具事件，否则 test_evidence 必须为空，playbook.tests 也只能描述建议的验证方法，不能声称已通过。",
                "若历史方案只是创建了某功能，不要把它夸大成未来该功能所有回归问题的解决方案；必须写清适用版本、前置条件与边界。",
                "从单条历史 Session 或单个 SWE-bench 任务抽取的资产一律是项目级：applicability.scope_level='project'、asset_scope='project_specific'，repositories 写实际仓库。不得从单条历史直接发布 team/product/organization 资产；团队级资产必须走后续跨历史聚合与人工审核。",
                `同时为每项项目资产生成可跨仓检索的抽象视图 mechanism_signature{family,trigger,root_cause,action,validation,boundary,novelty}。family 只能从 ${MECHANISM_FAMILY_TAXONOMY.join(", ")} 中选择；整个签名必须去掉仓库名、路径、类名、函数名和项目 API，只保留可验证的因果机制。它只是同一资产的检索视图，不改变项目级治理范围，也不会自动成为团队权威资产。`,
                "每条资产必须自包含，说明适用范围和风险。source_event_ids 必须精确引用输入中的事件 ID。",
                "事件以 [E0001] 形式标识。source_event_ids 和 test_evidence.event_id 必须逐字复制这些 E 开头的短 ID，不要使用 source= 后面的内部 ID，也不要缩写。",
                "输出 JSON 对象 {assets:[...]}。kind 只能是 project_convention、historical_solution、failure_pattern、code_knowledge、product_knowledge、test_strategy、skill、workflow。",
                "每项字段：kind,title,claim,applicability{scope_level,asset_scope,repositories,paths,versions,taskTypes,prerequisites,risks},playbook{symptoms,target_paths,target_symbols,steps,tests,avoid,expected_outcome},mechanism_signature{family,trigger,root_cause,action,validation,boundary,novelty},source_event_ids,evidence_summary,test_evidence[{event_id,command,passed}],extraction_rubric{faithfulness,specificity,applicability,actionability}。",
                "playbook 只写事件中有直接证据的可执行增量：定位文件/符号、修改步骤、验证命令和已知反模式；缺少证据的字段留空，不要补全常识。",
                "rubric 每项为 0-4 的审核量表，只描述提取质量，不代表正确概率。最多返回 4 条；没有可靠资产时返回空数组。",
                ].join("\n"),
              },
              {
                role: "user",
                content: `trajectory_id=${trajectory.trajectoryId}\nsource_type=${sourceType}\nrepository=${trajectory.repository ?? "unknown"}\nresolved=${String(trajectory.resolved)}\nissue=${trajectory.issue ?? ""}\n\n${eventText}`,
              },
            ],
          }),
        });
        const responseText = await response.text();
        if (!response.ok) {
          const error = new Error(`asset extraction failed: HTTP ${response.status} ${responseText.slice(0, 300)}`);
          if (![429, 500, 502, 503, 504].includes(response.status) || attempt === this.attempts) throw error;
          lastError = error;
        } else {
          const body = JSON.parse(responseText) as {
            model?: string;
            choices?: Array<{ message?: { content?: string } }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
          };
          const content = body.choices?.[0]?.message?.content;
          if (!content) throw new Error("asset extraction returned no content");
          const usage = body.usage ?? {};
          const inputTokens = usage.prompt_tokens ?? 0;
          const outputTokens = usage.completion_tokens ?? 0;
          this.options.onUsage?.({
            model: body.model ?? this.model,
            inputTokens,
            outputTokens,
            totalTokens: usage.total_tokens ?? inputTokens + outputTokens,
          });
          const parsed = parseJsonObject(content) as { assets?: unknown[] };
          const candidates = (parsed.assets ?? [])
            .map((item) => normalizeCandidate(item as Record<string, unknown>))
            .filter((item): item is ExtractedAssetCandidate => item !== null)
            .map((item) => resolveTrajectoryReferences(item, trajectory));
          return trajectory.resolved === false
            ? candidates.filter((item) => item.kind === "failure_pattern")
            : candidates;
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === this.attempts) throw lastError;
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(8_000, 1_000 * 2 ** (attempt - 1))));
    }
    throw lastError ?? new Error("asset extraction failed");
  }
}
