import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { SqliteMetadataStore } from "./sqlite-adapter.js";
import { newExternalAssetId } from "../utils/external-asset-id.js";

describe("team asset evidence ledger", () => {
  let store: SqliteMetadataStore;
  let assetId: string;
  let taskId: string;

  beforeEach(() => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    const owner = store.createUser({ username: "owner", auth_provider: "local", external_id: "owner" });
    const team = store.createTeam({ name: "Team", owner_user_id: owner.user_id });
    const task = store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "Fix auth cache" });
    taskId = task.task_id;
    assetId = newExternalAssetId("chat_memory");
    store.createAsset({
      asset_id: assetId,
      team_id: team.team_id,
      asset_type: "chat_memory",
      name: "Clear session cache after auth changes",
      owner_user_id: owner.user_id,
      source_type: "agent_session",
      status: "candidate",
    });
  });

  afterEach(() => store.close());

  it("stores provenance, revisions, lifecycle, actions and evaluation facts", () => {
    const contentHash = createHash("sha256").update("session-17:event-42").digest("hex");
    const source = store.addAssetSource({
      asset_id: assetId,
      source_kind: "session",
      source_uri: "session-17",
      source_span: "event-42",
      content_hash: contentHash,
    });
    expect(store.listAssetSources(assetId).items[0].source_id).toBe(source.source_id);

    store.createAssetRevision({
      asset_id: assetId,
      asset_kind: "failure_pattern",
      claim: "Clear the session cache after changing authentication state.",
      content_hash: contentHash,
      created_by: "asset-compiler",
      evidence_state: "source_verified",
    });
    const second = store.createAssetRevision({
      asset_id: assetId,
      asset_kind: "failure_pattern",
      claim: "Clear the session cache immediately after changing authentication state.",
      content_hash: `${contentHash}-v2`,
      created_by: "reviewer",
      evidence_state: "reviewed",
    });
    expect(second.revision).toBe(2);
    expect(store.getLatestAssetRevision(assetId)?.evidence_state).toBe("reviewed");

    const embedding = store.upsertAssetMechanismEmbedding({
      asset_id: assetId,
      revision_id: second.revision_id,
      provider: "siliconflow",
      model: "Qwen/Qwen3-Embedding-8B",
      dimensions: 2,
      prompt_version: "mechanism-clustering-v1",
      input_hash: "input-v1",
      vector_base64: "AACAPwAAAAA=",
    });
    const updatedEmbedding = store.upsertAssetMechanismEmbedding({
      asset_id: assetId,
      revision_id: second.revision_id,
      provider: "siliconflow",
      model: "Qwen/Qwen3-Embedding-8B",
      dimensions: 2,
      prompt_version: "mechanism-clustering-v1",
      input_hash: "input-v2",
      vector_base64: "AAAAAAAAgD8=",
    });
    expect(updatedEmbedding.embedding_id).toBe(embedding.embedding_id);
    expect(store.listAssetMechanismEmbeddings({ asset_id: assetId })).toMatchObject({
      total: 1,
      items: [{ input_hash: "input-v2", dimensions: 2 }],
    });

    const used = store.appendAssetEvent({
      asset_id: assetId,
      task_id: taskId,
      event_type: "used",
      actor_type: "agent",
      actor_id: "codebuddy",
      relevance_score: 0.92,
      selection_score: 88,
      token_cost: 41,
    });
    store.createAssetActionLink({
      asset_id: assetId,
      task_id: taskId,
      event_id: used.event_id,
      action_type: "code_change",
      action_ref: "src/auth/session.ts:42",
      description: "Invalidate the cache after the auth state update.",
      validation_status: "passed",
    });
    expect(store.listAssetEvents({ task_id: taskId }).items).toHaveLength(1);
    expect(store.listAssetActionLinks({ task_id: taskId }).items[0].validation_status).toBe("passed");

    const baseline = store.createAssetEvalRun({
      task_id: taskId,
      mode: "no_assets",
      status: "failed",
      task_success: false,
      input_tokens: 1000,
      output_tokens: 200,
      tool_calls: 8,
    });
    const assisted = store.createAssetEvalRun({
      task_id: taskId,
      asset_id: assetId,
      mode: "minimal_context",
      baseline_run_id: baseline.eval_run_id,
    });
    const completed = store.updateAssetEvalRun(assisted.eval_run_id, {
      status: "passed",
      task_success: true,
      input_tokens: 650,
      output_tokens: 180,
      total_tokens: 830,
      tool_calls: 4,
      completed_at: new Date().toISOString(),
    });
    expect(completed).toMatchObject({ task_success: true, total_tokens: 830, tool_calls: 4 });
  });

  it("cascades ledger records when the parent asset is deleted", () => {
    const hash = createHash("sha256").update("source").digest("hex");
    store.addAssetSource({ asset_id: assetId, source_kind: "session", source_uri: "session-1", content_hash: hash });
    const revision = store.createAssetRevision({
      asset_id: assetId,
      asset_kind: "historical_solution",
      claim: "Use the existing invalidation helper.",
      content_hash: hash,
      created_by: "asset-compiler",
    });
    store.appendAssetEvent({ asset_id: assetId, task_id: taskId, event_type: "recalled", actor_id: "system" });
    store.createAssetActionLink({
      asset_id: assetId,
      task_id: taskId,
      action_type: "decision",
      action_ref: "decision-1",
      description: "Reuse the helper.",
    });
    store.createAssetEvalRun({ task_id: taskId, asset_id: assetId, mode: "ablation" });
    store.upsertAssetMechanismEmbedding({
      asset_id: assetId,
      revision_id: revision.revision_id,
      provider: "test",
      model: "test-model",
      dimensions: 2,
      prompt_version: "v1",
      input_hash: "hash",
      vector_base64: "AACAPwAAAAA=",
    });

    store.deleteAssets([assetId]);
    expect(store.listAssetSources(assetId).total).toBe(0);
    expect(store.listAssetRevisions(assetId).total).toBe(0);
    expect(store.listAssetMechanismEmbeddings({ asset_id: assetId }).total).toBe(0);
    expect(store.listAssetEvents({ asset_id: assetId }).total).toBe(0);
    expect(store.listAssetActionLinks({ asset_id: assetId }).total).toBe(0);
    expect(store.listAssetEvalRuns({ asset_id: assetId }).total).toBe(0);
  });
});
