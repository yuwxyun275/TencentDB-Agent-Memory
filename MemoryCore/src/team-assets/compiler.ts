import { createHash } from "node:crypto";
import type { IMetadataStore } from "../metadata/store/interface.js";
import type { AssetSourceKind } from "../metadata/types.js";
import { newExternalAssetId } from "../metadata/utils/external-asset-id.js";
import type { AssetExtractor } from "./extractor.js";
import type { NormalizedTrajectory, VerifiedAssetCandidate } from "./types.js";
import type { AssetProjectionInput } from "./production/types.js";
import { verifyExtractedAsset } from "./verifier.js";

export interface AssetCompilerOptions {
  teamId: string;
  ownerUserId: string;
  createdBy?: string;
  repositoryRoot?: string;
  projectId?: string;
  visibility?: "private" | "team" | "restricted";
}

export interface AssetProjectionSink {
  upsertProjectionAndEnqueue(input: AssetProjectionInput): Promise<string>;
}

export interface AssetCompilationResult {
  trajectoryId: string;
  createdAssetIds: string[];
  skippedDuplicates: number;
  candidates: VerifiedAssetCandidate[];
  projectionFailures: Array<{ assetId: string; error: string }>;
}

function compiledSourceType(trajectory: NormalizedTrajectory): string {
  return trajectory.metadata.source_type === "swebench_reference"
    ? "swebench_reference"
    : "team_asset_compiler";
}

function eventSourceKind(trajectory: NormalizedTrajectory, toolName?: string): AssetSourceKind {
  if (toolName === "accepted_historical_patch") return "commit";
  if (toolName === "accepted_historical_test_patch" || toolName === "reference_test_contract") return "test";
  return trajectory.metadata.source_type === "swebench_reference" ? "document" : "session";
}

export class TeamAssetCompiler {
  constructor(
    private readonly store: IMetadataStore,
    private readonly extractor: AssetExtractor,
    private readonly projectionSink?: AssetProjectionSink,
  ) {}

  async compile(trajectory: NormalizedTrajectory, options: AssetCompilerOptions): Promise<AssetCompilationResult> {
    const extracted = await this.extractor.extract(trajectory);
    const candidates = extracted.map((candidate) => verifyExtractedAsset(trajectory, candidate, options.repositoryRoot));
    const existing = (await this.store.listAssetsByTeam(options.teamId, { limit: 5000, offset: 0 })).items;
    const existingHashes = new Set<string>();
    for (const asset of existing) {
      const revision = await this.store.getLatestAssetRevision(asset.asset_id);
      if (revision) existingHashes.add(revision.content_hash);
    }

    const createdAssetIds: string[] = [];
    const projectionFailures: Array<{ assetId: string; error: string }> = [];
    let skippedDuplicates = 0;
    for (const candidate of candidates) {
      if (existingHashes.has(candidate.contentHash)) {
        skippedDuplicates += 1;
        continue;
      }
      const assetId = newExternalAssetId("chat_memory");
      const sourceType = compiledSourceType(trajectory);
      const asset = await this.store.createAsset({
        asset_id: assetId,
        team_id: options.teamId,
        asset_type: "chat_memory",
        name: candidate.title,
        description: candidate.claim,
        owner_user_id: options.ownerUserId,
        source_type: sourceType,
        source_ref: `trajectory:${trajectory.trajectoryId}`,
        visibility: options.visibility ?? "team",
        status: "candidate",
        metadata_json: JSON.stringify({
          asset_kind: candidate.kind,
          verification: candidate.verification,
          source_type: trajectory.metadata.source_type,
          source_dataset: trajectory.metadata.source_dataset,
          source_dataset_revision: trajectory.metadata.source_dataset_revision,
          source_split: trajectory.metadata.source_split,
        }),
      });
      const sourceEventIds = [...new Set([
        ...candidate.sourceEventIds,
        candidate.historicalChange?.sourceEventId,
        candidate.historicalChange?.testSourceEventId,
      ].filter((value): value is string => Boolean(value)))];
      for (const eventId of sourceEventIds) {
        const event = trajectory.events.find((item) => item.eventId === eventId);
        if (!event) continue;
        await this.store.addAssetSource({
          asset_id: asset.asset_id,
          source_kind: eventSourceKind(trajectory, event.toolName),
          source_uri: `trajectory:${trajectory.trajectoryId}`,
          source_span: eventId,
          content_hash: createHash("sha256").update(event.content).digest("hex"),
          observed_version: trajectory.version ?? null,
          metadata_json: JSON.stringify({
            repository: trajectory.repository,
            role: event.role,
            tool_name: event.toolName,
            source_type: trajectory.metadata.source_type,
            source_dataset: trajectory.metadata.source_dataset,
            source_dataset_revision: trajectory.metadata.source_dataset_revision,
            source_split: trajectory.metadata.source_split,
            source_created_at: typeof trajectory.metadata.created_at === "string"
              ? trajectory.metadata.created_at
              : undefined,
          }),
        });
      }
      const revision = await this.store.createAssetRevision({
        asset_id: asset.asset_id,
        asset_kind: candidate.kind,
        claim: candidate.claim,
        applicability_json: JSON.stringify(candidate.applicability),
        evidence_summary: candidate.evidenceSummary ?? null,
        extraction_score_json: JSON.stringify(candidate.extractionRubric ?? {}),
        evidence_state: candidate.evidenceState,
        content_hash: candidate.contentHash,
        created_by: options.createdBy ?? "asset-compiler",
        metadata_json: JSON.stringify({
          verification: candidate.verification,
          risks: candidate.risks ?? [],
          playbook: candidate.playbook,
          mechanismSignature: candidate.mechanismSignature,
          historicalChange: candidate.historicalChange,
        }),
      });
      if (this.projectionSink && options.projectId) {
        try {
          await this.projectionSink.upsertProjectionAndEnqueue({
            teamId: options.teamId,
            projectId: options.projectId,
            userId: options.ownerUserId,
            assetId: asset.asset_id,
            revisionId: revision.revision_id,
            assetKind: revision.asset_kind,
            name: asset.name,
            searchText: [
              asset.name,
              revision.claim,
              revision.evidence_summary ?? "",
              revision.applicability_json,
              revision.metadata_json,
            ].join("\n"),
            evidenceState: revision.evidence_state,
            repository: trajectory.repository,
            version: trajectory.version,
            contentHash: revision.content_hash,
            updatedAt: revision.created_at,
          });
        } catch (error) {
          projectionFailures.push({
            assetId: asset.asset_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      createdAssetIds.push(asset.asset_id);
      existingHashes.add(candidate.contentHash);
    }
    return { trajectoryId: trajectory.trajectoryId, createdAssetIds, skippedDuplicates, candidates, projectionFailures };
  }
}
