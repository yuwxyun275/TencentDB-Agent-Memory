import { createHash } from "node:crypto";
import { resolveSqliteDbPath } from "../../src/metadata/store/db-name.js";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import { MySqlTeamAssetRepository } from "../../src/team-assets/production/mysql-repository.js";

const instanceId = process.env.TDAI_INSTANCE_ID ?? "default";
const metadataBaseDir = process.env.TDAI_METADATA_SQLITE_BASE_DIR ?? "/data/tdai-memory/metadata";
const mysqlUrl = process.env.TEAM_ASSET_MYSQL_URL;
if (!mysqlUrl) throw new Error("TEAM_ASSET_MYSQL_URL is required");

const ids = {
  userId: "usr-trace-e2e",
  userKey: `sk-mem-${"tracee2e".padEnd(32, "0")}`,
  teamId: "team-trace-e2e",
  projectId: "project-trace-e2e",
  taskId: "task-trace-e2e",
  assetId: "mem-trace-e2e",
  repository: "acme/auth-service",
};
const claim = "After authentication state changes, invalidate the session cache before returning the updated session.";
const contentHash = createHash("sha256").update(claim).digest("hex");
const store = new SqliteMetadataStore(resolveSqliteDbPath(metadataBaseDir, instanceId));
const repository = new MySqlTeamAssetRepository({ url: mysqlUrl });

try {
  store.init();
  if (!store.getUserById(ids.userId)) {
    store.createUser({
      user_id: ids.userId,
      username: "trace-e2e",
      display_name: "Four-service trace verifier",
      auth_provider: "local",
      external_id: ids.userId,
      default_key_value: ids.userKey,
    });
  }
  if (!store.getTeamById(ids.teamId)) {
    store.createTeam({ team_id: ids.teamId, name: "Trace E2E Team", owner_user_id: ids.userId });
  }
  if (!store.getTaskById(ids.taskId)) {
    store.createTask({
      task_id: ids.taskId,
      team_id: ids.teamId,
      creator_user_id: ids.userId,
      title: "Fix authentication session cache invalidation",
      source_type: "manual",
    });
  }
  if (!store.getAssetById(ids.assetId)) {
    store.createAsset({
      asset_id: ids.assetId,
      team_id: ids.teamId,
      asset_type: "chat_memory",
      name: "Invalidate session cache after authentication changes",
      description: claim,
      owner_user_id: ids.userId,
      source_type: "agent_session",
      source_ref: "session://trace-e2e",
      visibility: "team",
      status: "active",
      confidence: 0.98,
    });
  }
  if (store.listAssetSources(ids.assetId, { limit: 1, offset: 0 }).total === 0) {
    store.addAssetSource({
      asset_id: ids.assetId,
      source_kind: "session",
      source_uri: "session://trace-e2e",
      source_span: "event-42",
      content_hash: contentHash,
      observed_version: "v1",
    });
  }
  let revision = store.getLatestAssetRevision(ids.assetId);
  if (!revision) {
    revision = store.createAssetRevision({
      asset_id: ids.assetId,
      asset_kind: "failure_pattern",
      claim,
      applicability_json: JSON.stringify({
        scopeLevel: "project",
        assetScope: "project_specific",
        repositories: [ids.repository],
        paths: ["src/auth/session.ts"],
        taskTypes: ["bug_fix"],
        prerequisites: ["The session cache is enabled"],
        risks: ["Do not invalidate unrelated user sessions"],
      }),
      evidence_summary: "Validated by the focused authentication session-cache regression test.",
      evidence_state: "test_validated",
      content_hash: contentHash,
      created_by: "trace-seed",
      metadata_json: JSON.stringify({
        playbook: {
          symptoms: ["Authentication succeeds but the caller receives stale session state"],
          targetPaths: ["src/auth/session.ts"],
          targetSymbols: ["updateAuthenticationState"],
          steps: ["Call the existing session-cache invalidation helper after persisting authentication state"],
          tests: ["Run the focused authentication session-cache regression test"],
          avoid: ["Do not clear the cache before the state transaction commits"],
          expectedOutcome: "The next session read observes the updated authentication state",
        },
      }),
    });
  }

  const tenant = { teamId: ids.teamId, projectId: ids.projectId, userId: ids.userId };
  await repository.provisionProject(tenant, "Authentication Service", ids.repository);
  await repository.upsertProjectionAndEnqueue({
    ...tenant,
    assetId: ids.assetId,
    revisionId: revision.revision_id,
    assetKind: revision.asset_kind,
    name: "Invalidate session cache after authentication changes",
    searchText: [
      claim,
      "authentication session cache stale state updateAuthenticationState src/auth/session.ts regression",
    ].join("\n"),
    evidenceState: revision.evidence_state,
    repository: ids.repository,
    version: "v1",
    contentHash,
  });

  console.log(JSON.stringify({
    seeded: true,
    instanceId,
    metadataDb: resolveSqliteDbPath(metadataBaseDir, instanceId),
    ...ids,
  }, null, 2));
} finally {
  store.close();
  await repository.close();
}
