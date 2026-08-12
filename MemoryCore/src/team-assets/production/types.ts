import type { AssetEvidenceState, TeamAssetKind } from "../../metadata/types.js";

export interface TenantContext {
  teamId: string;
  projectId: string;
  userId: string;
}

export interface AssetProjectionInput extends TenantContext {
  assetId: string;
  revisionId: string;
  assetKind: TeamAssetKind;
  name: string;
  searchText: string;
  evidenceState: AssetEvidenceState;
  repository?: string;
  version?: string;
  contentHash: string;
  updatedAt?: string;
}

export interface OutboxEventRecord {
  eventId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  teamId: string;
  projectId: string;
  payload: Record<string, unknown>;
  attempts: number;
  createdAt: string;
}

export interface AssetPipelineEvent {
  eventId: string;
  eventType: string;
  aggregateId: string;
  teamId: string;
  projectId: string;
  payloadRef: string;
  attempt: number;
  occurredAt: string;
  /** W3C propagation carrier captured by the Relay publish span. */
  traceContext?: Record<string, string | number>;
}

export interface AssetLifecycleOutboxInput extends TenantContext {
  eventId: string;
  assetId: string;
  eventType: string;
  taskId?: string | null;
  actorId: string;
  payload?: Record<string, unknown>;
}

const RETRIEVAL_CACHE_INVALIDATING_EVENTS = new Set([
  "asset_projection_upserted",
  "validated",
  "contributed",
  "corrected",
]);

/** Audit-only lifecycle events must not evict otherwise reusable retrieval results. */
export function invalidatesAssetRetrievalCache(eventType: string): boolean {
  return RETRIEVAL_CACHE_INVALIDATING_EVENTS.has(eventType);
}
