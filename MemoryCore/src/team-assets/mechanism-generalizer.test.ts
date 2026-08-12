import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { mechanismFamilyBucket, normalizeMechanismSignature } from "./mechanism.js";
import {
  createTeamGeneralCandidates,
  loadProjectMechanismRecords,
  persistMechanismSignatures,
  reviewTeamGeneralCandidate,
  summarizeMechanismFamilies,
  validateGeneralizationProposals,
  type MechanismAssetRecord,
} from "./mechanism-generalizer.js";
import type { AssetMechanismSignature } from "./types.js";

const signature = (family = "state_consistency"): AssetMechanismSignature => ({
  family,
  trigger: "A successful write is followed by a read that returns stale state.",
  rootCause: "A process-local copy is not refreshed after the authoritative external state changes.",
  action: "Invalidate or refresh the local copy at the write boundary before subsequent reads.",
  validation: "Perform an immediate write-then-read check and run regressions for unchanged reads.",
  boundary: "Applies only when local state can outlive the authoritative write.",
  novelty: "The refresh belongs at the successful write boundary, not at every read site.",
});

function record(id: string, repository: string, source = `trajectory:${id}`): MechanismAssetRecord {
  return {
    assetId: id,
    title: `Asset ${id}`,
    kind: "historical_solution",
    claim: "Refresh cached state after a successful authoritative write.",
    repository,
    independentSource: source,
    revisionId: `rev-${id}`,
    revision: 1,
    revisionContentHash: `hash-${id}`,
    evidenceState: "source_verified",
    applicability: { assetScope: "project_specific", repositories: [repository] },
    playbook: { symptoms: [signature().trigger], steps: [signature().action], tests: [signature().validation] },
    risks: [],
    mechanismSignature: signature(),
    signatureSource: "stored",
    revisionMetadata: { mechanismSignature: signature() },
    extractionScoreJson: "{}",
  };
}

function proposal(assetIds: string[]): Record<string, unknown> {
  return {
    asset_ids: assetIds,
    title: "Refresh stale local state after authoritative writes",
    kind: "skill",
    claim: "When an authoritative write succeeds, refresh a longer-lived local copy before later reads can observe stale state.",
    mechanism_signature: signature(),
    playbook: {
      symptoms: [signature().trigger],
      steps: [signature().action],
      tests: [signature().validation],
      avoid: ["Do not refresh on failed writes."],
      expected_outcome: "Immediate reads observe the new state.",
    },
    risks: ["Unbounded refreshes can add latency."],
  };
}

describe("mechanism signature normalization", () => {
  it("normalizes snake-case fields and a mechanism family", () => {
    expect(normalizeMechanismSignature({
      family: "State Consistency",
      trigger: signature().trigger,
      root_cause: signature().rootCause,
      action: signature().action,
      validation: signature().validation,
    })).toMatchObject({ family: "state_consistency", rootCause: signature().rootCause });
  });

  it("maps free-form legacy labels into stable broad clustering buckets", () => {
    expect(mechanismFamilyBucket("clear_paths_before_write")).toBe("state_consistency");
    expect(mechanismFamilyBucket("redis_stale_cache")).toBe("cache_lifecycle");
    expect(mechanismFamilyBucket("one_off_project_detail")).toBe("other");
  });

  it("reports repository and independent-source diversity per broad family", () => {
    const summary = summarizeMechanismFamilies([
      record("a", "repo/a"),
      record("b", "repo/b"),
      record("c", "repo/b", "trajectory:b"),
    ]);
    expect(summary).toContainEqual({
      family: "state_consistency",
      assets: 3,
      independentSources: 2,
      repositories: 2,
    });
  });
});

describe("team-general proposal evidence gate", () => {
  const records = [record("a", "org/a"), record("b", "org/b"), record("c", "org/a")];
  const thresholds = { minIndependentSources: 3, minRepositories: 2 };

  it("accepts a path-free mechanism supported by three independent histories in two repositories", () => {
    const result = validateGeneralizationProposals(records, [proposal(["a", "b", "c"])], thresholds);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
  });

  it("rejects repeated assets from one history as independent evidence", () => {
    const sameSource = [
      record("a", "org/a", "trajectory:one"),
      record("b", "org/b", "trajectory:one"),
      record("c", "org/a", "trajectory:two"),
    ];
    const result = validateGeneralizationProposals(sameSource, [proposal(["a", "b", "c"])], thresholds);
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0].reasons).toContain("insufficient_independent_sources");
  });

  it("rejects project paths and symbols in a generalized playbook", () => {
    const raw = proposal(["a", "b", "c"]);
    raw.playbook = { ...(raw.playbook as object), target_paths: ["src/cache.py"] };
    const result = validateGeneralizationProposals(records, [raw], thresholds);
    expect(result.rejected[0].reasons).toContain("project_anchors_in_general_playbook");
  });

  it("rejects repository names leaked into generalized content", () => {
    const namedRecords = [
      record("a", "org/scipy"),
      record("b", "org/numpy"),
      record("c", "org/pandas"),
    ];
    const raw = proposal(["a", "b", "c"]);
    raw.claim = "Apply this workflow specifically in scipy before release.";
    const result = validateGeneralizationProposals(namedRecords, [raw], thresholds);

    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0].reasons).toContain("project_anchors_in_general_content");
  });
});

describe("team-general candidate lifecycle", () => {
  let store: SqliteMetadataStore;
  let teamId: string;
  let ownerUserId: string;

  beforeEach(() => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    const owner = store.createUser({ username: "owner", auth_provider: "local", external_id: "owner" });
    ownerUserId = owner.user_id;
    teamId = store.createTeam({ name: "Team", owner_user_id: ownerUserId }).team_id;
    for (const [index, repository] of ["org/a", "org/b", "org/a"].entries()) {
      const assetId = `mem-source-${index}`;
      store.createAsset({
        asset_id: assetId,
        team_id: teamId,
        asset_type: "chat_memory",
        name: `Source ${index}`,
        description: "Project-specific source asset",
        owner_user_id: ownerUserId,
        source_type: "team_asset_compiler",
        source_ref: `trajectory:source-${index}`,
        visibility: "team",
        status: "candidate",
      });
      store.createAssetRevision({
        asset_id: assetId,
        asset_kind: "historical_solution",
        claim: "Refresh cached state after an authoritative write.",
        applicability_json: JSON.stringify({ assetScope: "project_specific", repositories: [repository] }),
        evidence_state: "source_verified",
        content_hash: `hash-${index}`,
        created_by: "test",
        metadata_json: JSON.stringify({
          mechanismSignature: signature(),
          playbook: { symptoms: [signature().trigger], steps: [signature().action], tests: [signature().validation] },
        }),
      });
    }
  });

  afterEach(() => store.close());

  it("persists legacy signatures as immutable revisions", async () => {
    const records = await loadProjectMechanismRecords(store, teamId);
    const first = records[0];
    first.revisionMetadata = {};
    first.signatureSource = "fallback";
    const updated = await persistMechanismSignatures(
      store,
      [first],
      new Map([[first.assetId, signature("cache_coherence")]]),
      "test-generalizer",
    );
    expect(updated).toEqual([first.assetId]);
    expect((await store.listAssetRevisions(first.assetId)).items).toHaveLength(2);
    expect(JSON.parse((await store.getLatestAssetRevision(first.assetId))?.metadata_json ?? "{}").mechanismSignature)
      .toMatchObject({ family: "cache_coherence" });
  });

  it("creates a blocked candidate with multi-asset provenance, then promotes it only through explicit review", async () => {
    const records = await loadProjectMechanismRecords(store, teamId);
    const validated = validateGeneralizationProposals(
      records,
      [proposal(records.map((item) => item.assetId))],
      { minIndependentSources: 3, minRepositories: 2 },
    );
    const created = await createTeamGeneralCandidates(store, {
      teamId,
      ownerUserId,
      proposals: validated.accepted,
      records,
      createdBy: "test-generalizer",
    });
    expect(created.createdAssetIds).toHaveLength(1);
    const assetId = created.createdAssetIds[0];
    expect((await store.getAssetById(assetId))?.status).toBe("candidate");
    expect((await store.listAssetSources(assetId)).items).toHaveLength(3);
    expect((await store.getLatestAssetRevision(assetId))?.evidence_state).toBe("candidate");

    const reviewed = await reviewTeamGeneralCandidate(store, {
      assetId,
      reviewerId: "reviewer",
      rationale: "The causal mechanism and boundaries are consistent across all sources.",
      approved: true,
      thresholds: { minIndependentSources: 3, minRepositories: 2 },
    });
    expect(reviewed).toMatchObject({ evidenceState: "reviewed", status: "approved", revision: 2 });
    expect((await store.getAssetById(assetId))?.status).toBe("approved");
  });
});
