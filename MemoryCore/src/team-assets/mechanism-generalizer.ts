import { createHash } from "node:crypto";
import type { IMetadataStore } from "../metadata/store/interface.js";
import type { AssetEvidenceState, TeamAssetKind } from "../metadata/types.js";
import { newExternalAssetId } from "../metadata/utils/external-asset-id.js";
import { normalizeAssetApplicability, isTeamGeneralApplicability } from "./applicability.js";
import { normalizeExecutablePlaybook } from "./executable-asset.js";
import {
  fallbackMechanismSignature,
  MECHANISM_FAMILY_TAXONOMY,
  mechanismFamilyBucket,
  mechanismQualityReasons,
  normalizeMechanismSignature,
  renderMechanismSignature,
} from "./mechanism.js";
import type {
  AssetApplicability,
  AssetMechanismSignature,
  ExecutableAssetPlaybook,
} from "./types.js";

export interface MechanismAssetRecord {
  assetId: string;
  title: string;
  kind: TeamAssetKind;
  claim: string;
  repository: string;
  independentSource: string;
  revisionId: string;
  revision: number;
  revisionContentHash: string;
  evidenceState: AssetEvidenceState;
  applicability: AssetApplicability;
  playbook?: ExecutableAssetPlaybook;
  risks: string[];
  mechanismSignature: AssetMechanismSignature;
  signatureSource: "stored" | "fallback";
  revisionMetadata: Record<string, unknown>;
  extractionScoreJson: string;
  evidenceSummary?: string | null;
}

export interface TeamGeneralizationProposal {
  title: string;
  claim: string;
  kind: TeamAssetKind;
  mechanismSignature: AssetMechanismSignature;
  playbook?: ExecutableAssetPlaybook;
  risks: string[];
  supportingAssetIds: string[];
}

export interface GeneralizationThresholds {
  minIndependentSources: number;
  minRepositories: number;
}

export interface RejectedGeneralizationProposal {
  raw: unknown;
  reasons: string[];
}

export interface GeneralizationProposalValidation {
  accepted: TeamGeneralizationProposal[];
  rejected: RejectedGeneralizationProposal[];
}

export interface MechanismGeneralizerUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
}

export interface DeepSeekMechanismGeneralizerOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  attempts?: number;
  onUsage?: (usage: Omit<MechanismGeneralizerUsage, "calls">) => void;
}

const GENERAL_KINDS = new Set<TeamAssetKind>([
  "failure_pattern", "code_knowledge", "test_strategy", "skill", "workflow",
]);

function safeJson<T>(value: string | undefined | null, fallback: T): T {
  try {
    return value ? JSON.parse(value) as T : fallback;
  } catch {
    return fallback;
  }
}

function stringList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return [...new Set(values.map(String).map((item) => item.trim()).filter(Boolean))];
}

function parseJsonObject(content: string): Record<string, unknown> {
  return JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as Record<string, unknown>;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function clipped(values: string[] | undefined, maxItems = 4): string[] {
  return (values ?? []).slice(0, maxItems).map((value) => value.slice(0, 500));
}

function repositoriesFor(records: MechanismAssetRecord[]): string[] {
  return [...new Set(records.map((record) => record.repository))].sort();
}

function independentSourcesFor(records: MechanismAssetRecord[]): string[] {
  return [...new Set(records.map((record) => record.independentSource))].sort();
}

const GENERIC_REPOSITORY_NAMES = new Set([
  "models", "requests", "pip", "ray", "lightning", "compose", "core", "python",
]);

function repositoryAnchorReasons(value: unknown, repositories: string[]): string[] {
  const text = JSON.stringify(value).toLowerCase();
  const hits = new Set<string>();
  for (const repository of repositories) {
    const normalized = repository.toLowerCase();
    const name = normalized.split("/").at(-1) ?? "";
    if (normalized && text.includes(normalized)) hits.add(normalized);
    if (name.length >= 5 && !GENERIC_REPOSITORY_NAMES.has(name)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|[^a-z0-9_-])${escaped}([^a-z0-9_-]|$)`, "i").test(text)) hits.add(name);
    }
  }
  return hits.size > 0 ? ["project_anchors_in_general_content"] : [];
}

function replaceRepositoryAnchors(value: unknown, repositories: string[]): unknown {
  const replacements = [...new Set(repositories.flatMap((repository) => {
    const normalized = repository.trim();
    const name = normalized.split("/").at(-1) ?? "";
    return [
      normalized,
      name.length >= 5 && !GENERIC_REPOSITORY_NAMES.has(name.toLowerCase()) ? name : "",
    ].filter(Boolean);
  }))].sort((left, right) => right.length - left.length);
  const replaceText = (text: string): string => replacements.reduce((current, term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return current.replace(new RegExp(`(^|[^a-z0-9_-])${escaped}([^a-z0-9_-]|$)`, "gi"), "$1the source project$2");
  }, text);
  if (typeof value === "string") return replaceText(value);
  if (Array.isArray(value)) return value.map((item) => replaceRepositoryAnchors(item, repositories));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      replaceRepositoryAnchors(item, repositories),
    ]));
  }
  return value;
}

export function summarizeMechanismFamilies(records: MechanismAssetRecord[]): Array<{
  family: string;
  assets: number;
  independentSources: number;
  repositories: number;
}> {
  const groups = new Map<string, MechanismAssetRecord[]>();
  for (const record of records) {
    const family = mechanismFamilyBucket(record.mechanismSignature.family);
    groups.set(family, [...(groups.get(family) ?? []), record]);
  }
  return [...groups.entries()].map(([family, group]) => ({
    family,
    assets: group.length,
    independentSources: independentSourcesFor(group).length,
    repositories: repositoriesFor(group).length,
  })).sort((left, right) => right.assets - left.assets || left.family.localeCompare(right.family));
}

export async function loadProjectMechanismRecords(
  store: IMetadataStore,
  teamId: string,
): Promise<MechanismAssetRecord[]> {
  const assets = (await store.listAssetsByTeam(teamId, { limit: 10000, offset: 0 })).items;
  const records: MechanismAssetRecord[] = [];
  for (const asset of assets) {
    if (["deprecated", "archived", "failed"].includes(asset.status)) continue;
    const revision = await store.getLatestAssetRevision(asset.asset_id);
    if (!revision) continue;
    const applicability = normalizeAssetApplicability(safeJson(revision.applicability_json, {}));
    if (isTeamGeneralApplicability(applicability)) continue;
    const repository = applicability.repositories?.find((value) => value !== "*")?.trim();
    if (!repository) continue;
    const metadata = safeJson<Record<string, unknown>>(revision.metadata_json, {});
    const playbook = normalizeExecutablePlaybook(metadata.playbook);
    const risks = stringList(metadata.risks ?? applicability.risks);
    const storedSignature = normalizeMechanismSignature(metadata.mechanismSignature);
    records.push({
      assetId: asset.asset_id,
      title: asset.name,
      kind: revision.asset_kind,
      claim: revision.claim,
      repository,
      independentSource: asset.source_ref ?? asset.asset_id,
      revisionId: revision.revision_id,
      revision: revision.revision,
      revisionContentHash: revision.content_hash,
      evidenceState: revision.evidence_state,
      applicability,
      playbook,
      risks,
      mechanismSignature: storedSignature ?? fallbackMechanismSignature({
        claim: revision.claim,
        applicability,
        playbook,
        risks,
      }),
      signatureSource: storedSignature ? "stored" : "fallback",
      revisionMetadata: metadata,
      extractionScoreJson: revision.extraction_score_json,
      evidenceSummary: revision.evidence_summary,
    });
  }
  return records;
}

export async function persistMechanismSignatures(
  store: IMetadataStore,
  records: MechanismAssetRecord[],
  signatures: Map<string, AssetMechanismSignature>,
  createdBy: string,
): Promise<string[]> {
  const updated: string[] = [];
  for (const record of records) {
    const signature = signatures.get(record.assetId);
    if (!signature || mechanismQualityReasons(signature).length > 0) continue;
    const current = normalizeMechanismSignature(record.revisionMetadata.mechanismSignature);
    if (current && hash(current) === hash(signature)) continue;
    const metadata = { ...record.revisionMetadata, mechanismSignature: signature };
    await store.createAssetRevision({
      asset_id: record.assetId,
      asset_kind: record.kind,
      claim: record.claim,
      applicability_json: JSON.stringify(record.applicability),
      evidence_summary: record.evidenceSummary ?? null,
      extraction_score_json: record.extractionScoreJson,
      evidence_state: record.evidenceState,
      content_hash: hash({ previous: record.revisionContentHash, mechanismSignature: signature }),
      created_by: createdBy,
      metadata_json: JSON.stringify(metadata),
    });
    updated.push(record.assetId);
  }
  return updated;
}

export function validateGeneralizationProposals(
  records: MechanismAssetRecord[],
  rawProposals: unknown[],
  thresholds: GeneralizationThresholds,
): GeneralizationProposalValidation {
  const byId = new Map(records.map((record) => [record.assetId, record]));
  const accepted: TeamGeneralizationProposal[] = [];
  const rejected: RejectedGeneralizationProposal[] = [];
  const seenHashes = new Set<string>();
  for (const rawValue of rawProposals) {
    const raw = rawValue && typeof rawValue === "object" ? rawValue as Record<string, unknown> : {};
    const reasons: string[] = [];
    const supportingAssetIds = stringList(raw.asset_ids ?? raw.supporting_asset_ids)
      .filter((assetId) => byId.has(assetId));
    const supportingRecords = supportingAssetIds.map((assetId) => byId.get(assetId) as MechanismAssetRecord);
    const independentSources = independentSourcesFor(supportingRecords);
    const repositories = repositoriesFor(supportingRecords);
    if (independentSources.length < thresholds.minIndependentSources) reasons.push("insufficient_independent_sources");
    if (repositories.length < thresholds.minRepositories) reasons.push("insufficient_repository_diversity");
    const mechanismSignature = normalizeMechanismSignature(raw.mechanism_signature ?? raw.mechanismSignature);
    reasons.push(...mechanismQualityReasons(mechanismSignature));
    if (!mechanismSignature?.novelty || mechanismSignature.novelty.length < 12) reasons.push("missing_non_obvious_information");
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const claim = typeof raw.claim === "string" ? raw.claim.trim() : "";
    if (title.length < 8) reasons.push("title_too_vague");
    if (claim.length < 24) reasons.push("claim_too_vague");
    const kind = raw.kind as TeamAssetKind;
    if (!GENERAL_KINDS.has(kind)) reasons.push("unsupported_team_general_kind");
    const playbook = normalizeExecutablePlaybook(raw.playbook);
    if (playbook?.targetPaths?.length || playbook?.targetSymbols?.length) reasons.push("project_anchors_in_general_playbook");
    if (!playbook?.steps?.length || !playbook.tests?.length) reasons.push("general_playbook_not_actionable");
    reasons.push(...repositoryAnchorReasons({ title, claim, mechanismSignature, playbook, risks: raw.risks }, repositories));
    const proposalHash = hash({ kind, claim, mechanismSignature, supportingAssetIds: [...supportingAssetIds].sort() });
    if (seenHashes.has(proposalHash)) reasons.push("duplicate_generalization_proposal");
    if (reasons.length > 0 || !mechanismSignature) {
      rejected.push({ raw: rawValue, reasons: [...new Set(reasons)] });
      continue;
    }
    seenHashes.add(proposalHash);
    accepted.push({
      title,
      claim,
      kind,
      mechanismSignature,
      playbook,
      risks: stringList(raw.risks),
      supportingAssetIds,
    });
  }
  return { accepted, rejected };
}

export class DeepSeekMechanismGeneralizer {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly attempts: number;

  constructor(private readonly options: DeepSeekMechanismGeneralizerOptions) {
    this.model = options.model ?? "deepseek-v4-flash";
    this.baseUrl = (options.baseUrl ?? "https://api.deepseek.com").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.attempts = Math.max(1, options.attempts ?? 3);
  }

  private async request(system: string, user: string, maxTokens: number): Promise<Record<string, unknown>> {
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
            max_tokens: maxTokens,
            response_format: { type: "json_object" },
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
          }),
        });
        const responseText = await response.text();
        if (!response.ok) throw new Error(`mechanism generalizer failed: HTTP ${response.status} ${responseText.slice(0, 300)}`);
        const body = JSON.parse(responseText) as {
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        const content = body.choices?.[0]?.message?.content;
        if (!content) throw new Error("mechanism generalizer returned no content");
        const inputTokens = body.usage?.prompt_tokens ?? 0;
        const outputTokens = body.usage?.completion_tokens ?? 0;
        this.options.onUsage?.({
          model: body.model ?? this.model,
          inputTokens,
          outputTokens,
          totalTokens: body.usage?.total_tokens ?? inputTokens + outputTokens,
        });
        return parseJsonObject(content);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === this.attempts) throw lastError;
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(8_000, 1000 * 2 ** (attempt - 1))));
    }
    throw lastError ?? new Error("mechanism generalizer failed");
  }

  async deriveSignatures(records: MechanismAssetRecord[], batchSize = 12): Promise<Map<string, AssetMechanismSignature>> {
    const result = new Map<string, AssetMechanismSignature>();
    for (let offset = 0; offset < records.length; offset += batchSize) {
      const batch = records.slice(offset, offset + batchSize);
      const payload = batch.map((record) => ({
        asset_id: record.assetId,
        repository: record.repository,
        kind: record.kind,
        claim: record.claim.slice(0, 1800),
        symptoms: clipped(record.playbook?.symptoms),
        steps: clipped(record.playbook?.steps),
        tests: clipped(record.playbook?.tests),
        avoid: clipped(record.playbook?.avoid),
        prerequisites: clipped(record.applicability.prerequisites),
        risks: clipped(record.risks),
      }));
      const response = await this.request([
        "你是工程机制标签提取器。为每项项目资产生成一个仅用于离线聚类的 mechanism signature。",
        "必须去掉仓库、路径、类名、函数名、项目 API 和版本，但不能把经验稀释为模型常识。",
        "保留 trigger、root_cause、action、validation、boundary，以及相对通用模型常识新增的 novelty。",
        `family 必须从以下固定机制族中选择：${MECHANISM_FAMILY_TAXONOMY.join(", ")}。若无法形成非显然、可验证的机制，仍返回签名但 novelty 置空。`,
        "以 JSON 对象输出 {signatures:[{asset_id,family,trigger,root_cause,action,validation,boundary,novelty}]}，不得遗漏或新增 asset_id。",
      ].join("\n"), JSON.stringify(payload), 6000);
      for (const raw of Array.isArray(response.signatures) ? response.signatures : []) {
        const item = raw as Record<string, unknown>;
        const assetId = typeof item.asset_id === "string" ? item.asset_id : "";
        if (!batch.some((record) => record.assetId === assetId)) continue;
        const signature = normalizeMechanismSignature(item);
        if (signature) result.set(assetId, signature);
      }
    }
    return result;
  }

  async proposeGeneralizations(
    records: MechanismAssetRecord[],
    thresholds: GeneralizationThresholds,
  ): Promise<GeneralizationProposalValidation> {
    const groups = new Map<string, MechanismAssetRecord[]>();
    for (const record of records) {
      const family = mechanismFamilyBucket(record.mechanismSignature.family);
      const group = groups.get(family) ?? [];
      group.push(record);
      groups.set(family, group);
    }
    const rawProposals: unknown[] = [];
    for (const [family, group] of groups) {
      if (independentSourcesFor(group).length < thresholds.minIndependentSources) continue;
      if (repositoriesFor(group).length < thresholds.minRepositories) continue;
      const payload = group.slice(0, 160).map((record) => ({
        asset_id: record.assetId,
        repository: record.repository,
        independent_source: record.independentSource,
        kind: record.kind,
        mechanism_signature: record.mechanismSignature,
      }));
      const response = await this.request([
        `你是团队通用资产归纳器。当前机制族为 ${family}。`,
        `只有同一因果机制由至少 ${thresholds.minIndependentSources} 条独立历史、${thresholds.minRepositories} 个仓库支持时才允许成组。`,
        "相似主题、相似技术栈或泛泛工程常识不算同一机制。不得把一条历史拆成多条证据。",
        "生成内容必须不含仓库、路径、类名、函数名、项目 API 或版本，并明确条件、动作、验证和风险。",
        "kind 只能是 failure_pattern、code_knowledge、test_strategy、skill、workflow。playbook 必须有 steps 和 tests，target_paths/target_symbols 必须为空。",
        "novelty 必须说明这项资产提供了什么非显然信息；若没有，禁止生成。",
        "以 JSON 对象输出 {proposals:[{asset_ids,title,kind,claim,mechanism_signature:{family,trigger,root_cause,action,validation,boundary,novelty},playbook:{symptoms,steps,tests,avoid,expected_outcome},risks}]}。没有可靠分组时返回空数组。",
      ].join("\n"), JSON.stringify(payload), 7000);
      rawProposals.push(...(Array.isArray(response.proposals) ? response.proposals : []));
    }
    return validateGeneralizationProposals(records, rawProposals, thresholds);
  }

  async proposeGeneralizationsForCandidateGroups(
    recordGroups: MechanismAssetRecord[][],
    thresholds: GeneralizationThresholds,
    concurrency = 1,
  ): Promise<GeneralizationProposalValidation> {
    const eligibleGroups = recordGroups.filter((group) => (
      independentSourcesFor(group).length >= thresholds.minIndependentSources
      && repositoriesFor(group).length >= thresholds.minRepositories
    ));
    const results = new Array<GeneralizationProposalValidation>(eligibleGroups.length);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < eligibleGroups.length) {
        const index = nextIndex;
        nextIndex += 1;
        const group = eligibleGroups[index];
        const payload = group.slice(0, 80).map((record) => ({
          asset_id: record.assetId,
          repository: record.repository,
          independent_source: record.independentSource,
          kind: record.kind,
          mechanism_signature: record.mechanismSignature,
        }));
        const response = await this.request([
          "你是严格的团队通用资产组级审核器。输入来自 pairwise same_mechanism 关系的连通分量，但传递性可能制造错误桥接。",
          `把输入拆成零个或多个真正一致的子组；每个子组至少包含 ${thresholds.minIndependentSources} 条独立历史并覆盖 ${thresholds.minRepositories} 个仓库。`,
          "同组成员必须具有相同触发条件、根因、修复原理和兼容的验证逻辑。相同主题或技术类别不够；不一致成员必须排除。",
          "生成内容必须去掉仓库、路径、符号、项目 API 和版本，保留适用边界、可执行步骤、验证方法和风险。",
          "kind 只能是 failure_pattern、code_knowledge、test_strategy、skill、workflow。playbook 必须包含 steps 和 tests，target_paths/target_symbols 必须为空。",
          "novelty 必须说明非显然信息。无法形成可靠子组时返回空 proposals。",
          "输出 JSON 对象 {proposals:[{asset_ids,title,kind,claim,mechanism_signature:{family,trigger,root_cause,action,validation,boundary,novelty},playbook:{symptoms,steps,tests,avoid,expected_outcome},risks}]}。",
        ].join("\n"), JSON.stringify(payload), 7000);
        const validation = validateGeneralizationProposals(
          group,
          Array.isArray(response.proposals) ? response.proposals : [],
          thresholds,
        );
        results[index] = validation;
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(eligibleGroups.length, Math.max(1, Math.floor(concurrency))) },
      () => worker(),
    ));
    return {
      accepted: results.flatMap((result) => result.accepted),
      rejected: results.flatMap((result) => result.rejected),
    };
  }
}

export async function createTeamGeneralCandidates(
  store: IMetadataStore,
  options: {
    teamId: string;
    ownerUserId: string;
    proposals: TeamGeneralizationProposal[];
    records: MechanismAssetRecord[];
    createdBy: string;
  },
): Promise<{ createdAssetIds: string[]; skippedDuplicates: number }> {
  const byId = new Map(options.records.map((record) => [record.assetId, record]));
  const existing = (await store.listAssetsByTeam(options.teamId, { limit: 10000, offset: 0 })).items;
  const existingHashes = new Set<string>();
  for (const asset of existing) {
    const revision = await store.getLatestAssetRevision(asset.asset_id);
    if (revision) existingHashes.add(revision.content_hash);
  }
  const createdAssetIds: string[] = [];
  let skippedDuplicates = 0;
  for (const proposal of options.proposals) {
    const supportingRecords = proposal.supportingAssetIds
      .map((assetId) => byId.get(assetId))
      .filter((record): record is MechanismAssetRecord => Boolean(record));
    const repositories = repositoriesFor(supportingRecords);
    const independentSources = independentSourcesFor(supportingRecords);
    const contentHash = hash({
      kind: proposal.kind,
      claim: proposal.claim,
      mechanismSignature: proposal.mechanismSignature,
      supportingSources: independentSources,
    });
    if (existingHashes.has(contentHash)) {
      skippedDuplicates += 1;
      continue;
    }
    const clusterId = hash({ family: proposal.mechanismSignature.family, independentSources }).slice(0, 20);
    const asset = await store.createAsset({
      asset_id: newExternalAssetId("chat_memory"),
      team_id: options.teamId,
      asset_type: "chat_memory",
      name: proposal.title,
      description: proposal.claim,
      owner_user_id: options.ownerUserId,
      source_type: "team_asset_generalizer",
      source_ref: `asset-cluster:${clusterId}`,
      visibility: "team",
      status: "candidate",
      confidence: 0.5,
      metadata_json: JSON.stringify({
        generalization: {
          status: "candidate",
          supporting_asset_ids: proposal.supportingAssetIds,
          independent_sources: independentSources,
          repositories,
        },
      }),
    });
    for (const record of supportingRecords) {
      await store.addAssetSource({
        asset_id: asset.asset_id,
        source_kind: "other",
        source_uri: `asset:${record.assetId}`,
        source_span: record.revisionId,
        content_hash: record.revisionContentHash,
        metadata_json: JSON.stringify({
          derived_from_asset_id: record.assetId,
          repository: record.repository,
          independent_source: record.independentSource,
          revision: record.revision,
        }),
      });
    }
    await store.createAssetRevision({
      asset_id: asset.asset_id,
      asset_kind: proposal.kind,
      claim: proposal.claim,
      applicability_json: JSON.stringify({
        scopeLevel: "team",
        assetScope: "team_general",
        repositories: ["*"],
      }),
      evidence_summary: `Candidate generalized from ${independentSources.length} independent histories across ${repositories.length} repositories.`,
      extraction_score_json: "{}",
      evidence_state: "candidate",
      content_hash: contentHash,
      created_by: options.createdBy,
      metadata_json: JSON.stringify({
        mechanismSignature: proposal.mechanismSignature,
        playbook: proposal.playbook,
        risks: proposal.risks,
        generalization: {
          status: "candidate",
          supporting_asset_ids: proposal.supportingAssetIds,
          independent_sources: independentSources,
          repositories,
        },
      }),
    });
    createdAssetIds.push(asset.asset_id);
    existingHashes.add(contentHash);
  }
  return { createdAssetIds, skippedDuplicates };
}

export async function sanitizeTeamGeneralCandidateRepositoryAnchors(
  store: IMetadataStore,
  input: {
    assetId: string;
    reviewerId: string;
    rationale: string;
  },
): Promise<{ assetId: string; changed: boolean; revision: number }> {
  const asset = await store.getAssetById(input.assetId);
  if (!asset || asset.source_type !== "team_asset_generalizer") throw new Error("team-general candidate not found");
  if (asset.status !== "candidate") return { assetId: asset.asset_id, changed: false, revision: 0 };
  const revision = await store.getLatestAssetRevision(asset.asset_id);
  if (!revision) throw new Error("team-general candidate has no revision");
  const metadata = safeJson<Record<string, unknown>>(revision.metadata_json, {});
  const generalization = metadata.generalization as Record<string, unknown> | undefined;
  const repositories = stringList(generalization?.repositories);
  const publicMetadata = {
    mechanismSignature: metadata.mechanismSignature,
    playbook: metadata.playbook,
    risks: metadata.risks,
  };
  const before = { title: asset.name, claim: revision.claim, publicMetadata };
  if (repositoryAnchorReasons(before, repositories).length === 0) {
    return { assetId: asset.asset_id, changed: false, revision: revision.revision };
  }
  const corrected = replaceRepositoryAnchors(before, repositories) as typeof before;
  const nextMetadata = {
    ...metadata,
    ...corrected.publicMetadata,
    correction: {
      type: "repository_anchor_sanitization",
      reviewer_id: input.reviewerId,
      rationale: input.rationale,
      corrected_at: new Date().toISOString(),
    },
  };
  const next = await store.createAssetRevision({
    asset_id: asset.asset_id,
    asset_kind: revision.asset_kind,
    claim: corrected.claim,
    applicability_json: revision.applicability_json,
    evidence_summary: revision.evidence_summary ?? null,
    extraction_score_json: revision.extraction_score_json,
    evidence_state: "candidate",
    content_hash: hash({ previous: revision.content_hash, correction: nextMetadata.correction, corrected }),
    created_by: input.reviewerId,
    metadata_json: JSON.stringify(nextMetadata),
  });
  await store.updateAsset(asset.asset_id, {
    name: corrected.title,
    description: corrected.claim,
  });
  await store.appendAssetEvent({
    asset_id: asset.asset_id,
    task_id: null,
    event_type: "corrected",
    actor_type: "user",
    actor_id: input.reviewerId,
    detail_json: JSON.stringify(nextMetadata.correction),
  });
  return { assetId: asset.asset_id, changed: true, revision: next.revision };
}

export async function reviewTeamGeneralCandidate(
  store: IMetadataStore,
  input: {
    assetId: string;
    reviewerId: string;
    rationale: string;
    approved: boolean;
    thresholds: GeneralizationThresholds;
  },
): Promise<{ assetId: string; revision: number; evidenceState: AssetEvidenceState; status: string }> {
  if (!input.approved) throw new Error("explicit --approved true is required");
  const asset = await store.getAssetById(input.assetId);
  if (!asset || asset.source_type !== "team_asset_generalizer") throw new Error("team-general candidate not found");
  const revision = await store.getLatestAssetRevision(input.assetId);
  if (!revision) throw new Error("team-general candidate has no revision");
  const applicability = normalizeAssetApplicability(safeJson(revision.applicability_json, {}));
  if (!isTeamGeneralApplicability(applicability)) throw new Error("asset is not team_general");
  const metadata = safeJson<Record<string, unknown>>(revision.metadata_json, {});
  const generalization = metadata.generalization as Record<string, unknown> | undefined;
  const independentSources = stringList(generalization?.independent_sources);
  const repositories = stringList(generalization?.repositories);
  if (independentSources.length < input.thresholds.minIndependentSources) throw new Error("insufficient independent sources for review");
  if (repositories.length < input.thresholds.minRepositories) throw new Error("insufficient repository diversity for review");
  const { generalization: _provenance, review: _previousReview, ...publicMetadata } = metadata;
  const approvalAnchorReasons = repositoryAnchorReasons({
    title: asset.name,
    claim: revision.claim,
    applicability,
    metadata: publicMetadata,
  }, repositories);
  if (approvalAnchorReasons.length > 0) throw new Error(approvalAnchorReasons.join(","));
  const reviewedAt = new Date().toISOString();
  const reviewedMetadata = {
    ...metadata,
    generalization: { ...generalization, status: "reviewed" },
    review: {
      reviewer_id: input.reviewerId,
      rationale: input.rationale,
      reviewed_at: reviewedAt,
    },
  };
  const next = await store.createAssetRevision({
    asset_id: asset.asset_id,
    asset_kind: revision.asset_kind,
    claim: revision.claim,
    applicability_json: revision.applicability_json,
    evidence_summary: revision.evidence_summary ?? null,
    extraction_score_json: revision.extraction_score_json,
    evidence_state: "reviewed",
    content_hash: hash({ previous: revision.content_hash, review: reviewedMetadata.review }),
    created_by: input.reviewerId,
    metadata_json: JSON.stringify(reviewedMetadata),
  });
  await store.updateAsset(asset.asset_id, {
    status: "approved",
    confidence: 0.88,
    metadata_json: JSON.stringify({
      ...safeJson<Record<string, unknown>>(asset.metadata_json, {}),
      review: reviewedMetadata.review,
    }),
  });
  return { assetId: asset.asset_id, revision: next.revision, evidenceState: next.evidence_state, status: "approved" };
}

export function renderMechanismRecordsForAudit(records: MechanismAssetRecord[]): Array<Record<string, unknown>> {
  return records.map((record) => ({
    asset_id: record.assetId,
    repository: record.repository,
    independent_source: record.independentSource,
    signature_source: record.signatureSource,
    mechanism: renderMechanismSignature(record.mechanismSignature),
  }));
}
