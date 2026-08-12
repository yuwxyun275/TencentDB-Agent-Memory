import type { IMetadataStore } from "../metadata/store/interface.js";
import type { AssetEventEntity } from "../metadata/types.js";

export interface AssetReceiptItem {
  assetId: string;
  name: string;
  state: "recalled" | "selected" | "injected" | "used" | "validated" | "contributed" | "corrected";
  usedAt: string[];
  validations: string[];
  sources: string[];
}

export interface TeamAssetReceipt {
  taskId: string;
  generatedAt: string;
  summary: {
    recalled: number;
    selected: number;
    injected: number;
    used: number;
    validated: number;
    contributed: number;
    corrected: number;
  };
  assets: AssetReceiptItem[];
}

export type AssetLifecycleSummary = TeamAssetReceipt["summary"];

const ORDER = ["recalled", "selected", "injected", "used", "validated", "contributed", "corrected"] as const;
const EVENT_PAGE_SIZE = 5000;

async function listLifecycleEvents(
  store: IMetadataStore,
  taskIds?: string | string[],
  traceId?: string,
): Promise<AssetEventEntity[]> {
  if (Array.isArray(taskIds)) {
    const events: AssetEventEntity[] = [];
    for (const taskId of new Set(taskIds)) events.push(...await listLifecycleEvents(store, taskId, traceId));
    return events;
  }
  const events: AssetEventEntity[] = [];
  let offset = 0;
  while (true) {
    const page = await store.listAssetEvents(taskIds ? { task_id: taskIds } : {}, {
      limit: EVENT_PAGE_SIZE,
      offset,
    });
    events.push(...page.items);
    offset += page.items.length;
    if (offset >= page.total || page.items.length === 0) {
      return traceId ? events.filter((event) => event.trace_id === traceId) : events;
    }
  }
}

export async function buildAssetLifecycleSummary(
  store: IMetadataStore,
  taskIds?: string | string[],
  traceId?: string,
): Promise<AssetLifecycleSummary> {
  const events = await listLifecycleEvents(store, taskIds, traceId);
  const assetsByEvent = new Map(ORDER.map((type) => [
    type,
    new Set(events.filter((event) => event.event_type === type).map((event) => event.asset_id)),
  ]));
  const used = assetsByEvent.get("used") as Set<string>;
  const validated = new Set(
    [...(assetsByEvent.get("validated") as Set<string>)].filter((assetId) => used.has(assetId)),
  );
  const contributed = new Set(
    [...(assetsByEvent.get("contributed") as Set<string>)].filter((assetId) => validated.has(assetId)),
  );
  assetsByEvent.set("validated", validated);
  assetsByEvent.set("contributed", contributed);
  return Object.fromEntries(ORDER.map((type) => [type, assetsByEvent.get(type)?.size ?? 0])) as AssetLifecycleSummary;
}

export async function buildAssetReceipt(
  store: IMetadataStore,
  taskId: string,
  traceId?: string,
): Promise<TeamAssetReceipt> {
  const allEvents = (await store.listAssetEvents({ task_id: taskId }, { limit: 5000, offset: 0 })).items;
  const events = traceId ? allEvents.filter((event) => event.trace_id === traceId) : allEvents;
  const allLinks = (await store.listAssetActionLinks({ task_id: taskId }, { limit: 5000, offset: 0 })).items;
  const links = traceId ? allLinks.filter((link) => {
    try {
      return (JSON.parse(link.metadata_json) as { eval_run_id?: string }).eval_run_id === traceId;
    } catch {
      return false;
    }
  }) : allLinks;
  const byAsset = new Map<string, typeof events>();
  for (const event of events) byAsset.set(event.asset_id, [...(byAsset.get(event.asset_id) ?? []), event]);

  const assets: AssetReceiptItem[] = [];
  for (const [assetId, assetEvents] of byAsset) {
    const asset = await store.getAssetById(assetId);
    const sources = (await store.listAssetSources(assetId, { limit: 100, offset: 0 })).items;
    const eventTypes = new Set(assetEvents.map((event) => event.event_type));
    if (!eventTypes.has("used")) {
      eventTypes.delete("validated");
      eventTypes.delete("contributed");
    } else if (!eventTypes.has("validated")) {
      eventTypes.delete("contributed");
    }
    const state = [...ORDER].reverse().find((candidate) => eventTypes.has(candidate)) ?? "recalled";
    const assetLinks = links.filter((link) => link.asset_id === assetId);
    assets.push({
      assetId,
      name: asset?.name ?? assetId,
      state,
      usedAt: assetLinks.map((link) => `${link.action_type}:${link.action_ref}`),
      validations: assetLinks
        .filter((link) => link.validation_status !== "pending")
        .map((link) => `${link.validation_status}:${link.evidence_ref ?? link.action_ref}`),
      sources: sources.map((source) => source.source_span ? `${source.source_uri}#${source.source_span}` : source.source_uri),
    });
  }

  const summary = await buildAssetLifecycleSummary(store, taskId, traceId);
  return { taskId, generatedAt: new Date().toISOString(), summary, assets };
}

export function renderReceiptMarkdown(receipt: TeamAssetReceipt): string {
  const lines = [
    `本次团队资产回执（任务 ${receipt.taskId}）`,
    `召回 ${receipt.summary.recalled}，筛选 ${receipt.summary.selected}，注入 ${receipt.summary.injected}，实际采用 ${receipt.summary.used}，验证 ${receipt.summary.validated}，贡献 ${receipt.summary.contributed}。`,
  ];
  for (const asset of receipt.assets) {
    lines.push("", `- ${asset.name} [${asset.state}]`, `  来源：${asset.sources.join(", ") || "未记录"}`);
    if (asset.usedAt.length) lines.push(`  影响：${asset.usedAt.join(", ")}`);
    if (asset.validations.length) lines.push(`  验证：${asset.validations.join(", ")}`);
  }
  return lines.join("\n");
}

/** Parses explicit [asset:ID] citations from an agent response. */
export function extractUsedAssetIds(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\[asset:([^\]@\s]+)(?:@\d+)?\]/g)) ids.add(match[1]);
  return [...ids];
}
