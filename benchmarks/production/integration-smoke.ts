import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { MySqlTeamAssetRepository } from "../../MemoryCore/src/team-assets/production/mysql-repository.js";
import { RedisAssetEventBus } from "../../MemoryCore/src/team-assets/production/event-bus.js";
import { OutboxRelay } from "../../MemoryCore/src/team-assets/production/outbox-relay.js";
import { AssetPipelineWorker } from "../../MemoryCore/src/team-assets/production/worker.js";
import { RedisAssetRetrievalCache } from "../../MemoryCore/src/team-assets/retrieval-cache.js";

const mysqlUrl = process.env.TEAM_ASSET_MYSQL_URL
  ?? "mysql://tdai:tdai-local-change-me@127.0.0.1:13306/tdai_assets";
const cacheUrl = process.env.TEAM_ASSET_CACHE_REDIS_URL ?? "redis://127.0.0.1:16379";
const streamUrl = process.env.TEAM_ASSET_STREAM_REDIS_URL ?? "redis://127.0.0.1:16380";
const output = process.argv[2] ?? "integration-smoke-report.json";
const runId = randomUUID().slice(0, 8);
const tenant = {
  teamId: `smoke-team-${runId}`,
  projectId: `smoke-project-${runId}`,
  userId: `smoke-user-${runId}`,
};
const assetId = `smoke-asset-${runId}`;
const assertions: Array<{ name: string; passed: boolean; detail?: unknown }> = [];
const assert = (name: string, passed: boolean, detail?: unknown): void => {
  assertions.push({ name, passed, detail });
  if (!passed) throw new Error(`integration assertion failed: ${name}`);
};

const repository = new MySqlTeamAssetRepository({ url: mysqlUrl });
const cache = new RedisAssetRetrievalCache({ url: cacheUrl, prefix: `tdai:smoke:${runId}` });
const bus = new RedisAssetEventBus({
  url: streamUrl,
  stream: `tdai:smoke:${runId}:events`,
  deadLetterStream: `tdai:smoke:${runId}:dlq`,
});
const started = performance.now();

try {
  await repository.provisionProject(tenant, "Integration smoke project", "smoke/repository");

  const eventId = await repository.upsertProjectionAndEnqueue({
    ...tenant,
    assetId,
    revisionId: `smoke-revision-${runId}`,
    assetKind: "failure_pattern",
    name: "Cache timeout recovery",
    searchText: "cache timeout stale state recovery regression test",
    evidenceState: "test_validated",
    repository: "smoke/repository",
    version: "v1",
    contentHash: createHash("sha256").update(runId).digest("hex"),
  });

  const provider = repository.bindTenant(tenant);
  const task = {
    taskId: `smoke-task-${runId}`,
    teamId: tenant.teamId,
    projectId: tenant.projectId,
    query: "cache timeout",
    tokenBudget: 1_200,
  };
  const candidates = await provider.findCandidateAssetIds(task, 20);
  assert("authorized tenant can retrieve its projection", candidates.includes(assetId), candidates);

  const unauthorized = repository.bindTenant({ ...tenant, userId: `intruder-${runId}` });
  assert(
    "user without project membership cannot retrieve assets",
    (await unauthorized.findCandidateAssetIds(task, 20)).length === 0,
  );
  assert(
    "cross-project task is rejected before SQL retrieval",
    (await provider.findCandidateAssetIds({ ...task, projectId: `other-${runId}` }, 20)).length === 0,
  );

  let loads = 0;
  const loader = async () => {
    loads += 1;
    return [];
  };
  const first = await cache.getOrLoad(task, tenant.userId, loader);
  const second = await cache.getOrLoad(task, tenant.userId, loader);
  assert("Redis read-through cache changes miss to hit", first.status === "miss" && second.status === "hit", {
    first: first.status, second: second.status,
  });
  assert("cache hit avoids a second retrieval", loads === 1, { loads });
  await cache.invalidateTeam(tenant.teamId);
  const third = await cache.getOrLoad(task, tenant.userId, loader);
  assert("team generation invalidates derived cache", third.status === "miss" && loads === 2, {
    status: third.status, loads,
  });

  const relay = new OutboxRelay(repository, bus, { batchSize: 100 });
  const relayResult = await relay.runOnce();
  assert("transactional outbox event is published", relayResult.published >= 1, relayResult);

  const handled: string[] = [];
  const group = `smoke-workers-${runId}`;
  const worker = new AssetPipelineWorker(
    bus,
    repository,
    async (event) => {
      handled.push(event.eventId);
      await cache.invalidateTeam(event.teamId);
      return { invalidated: true };
    },
    { group, consumer: `smoke-${runId}`, blockMs: 100, batchSize: 100 },
  );
  const workerResult = await worker.runOnce();
  assert("Redis Streams worker consumes the outbox event", handled.includes(eventId), { workerResult, handled });

  await bus.publish({
    eventId,
    eventType: "asset_projection_upserted",
    aggregateId: assetId,
    teamId: tenant.teamId,
    projectId: tenant.projectId,
    payloadRef: `mysql-outbox://${eventId}`,
    attempt: 1,
    occurredAt: new Date().toISOString(),
  });
  const duplicateResult = await worker.runOnce();
  assert("processed-event ledger suppresses duplicate side effects", duplicateResult.duplicates === 1, duplicateResult);

  const report = {
    protocol: "team-assets-production-integration-smoke-v1",
    generatedAt: new Date().toISOString(),
    passed: assertions.every((item) => item.passed),
    durationMs: performance.now() - started,
    tenant,
    assetId,
    cacheStats: cache.stats(),
    relayResult,
    workerResult,
    duplicateResult,
    assertions,
  };
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await Promise.allSettled([cache.close(), bus.close(), repository.close()]);
}
