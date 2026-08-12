import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { MySqlTeamAssetRepository } from "../../MemoryCore/src/team-assets/production/mysql-repository.js";
import { RedisAssetEventBus } from "../../MemoryCore/src/team-assets/production/event-bus.js";
import { OutboxRelay } from "../../MemoryCore/src/team-assets/production/outbox-relay.js";

const mysqlUrl = process.env.TEAM_ASSET_MYSQL_URL
  ?? "mysql://tdai:tdai-local-change-me@127.0.0.1:13306/tdai_assets";
const streamUrl = process.env.TEAM_ASSET_STREAM_REDIS_URL ?? "redis://127.0.0.1:16380";
const output = process.argv[2] ?? "stream-fallback-smoke-report.json";
const runId = randomUUID().slice(0, 8);
const tenant = { teamId: `fallback-team-${runId}`, projectId: `fallback-project-${runId}`, userId: `fallback-user-${runId}` };
const repository = new MySqlTeamAssetRepository({ url: mysqlUrl });
const bus = new RedisAssetEventBus({ url: streamUrl, stream: `tdai:fallback:${runId}:events` });
const fallbackEventIds: string[] = [];

try {
  await repository.provisionProject(tenant, "Stream fallback project");
  const eventId = await repository.upsertProjectionAndEnqueue({
    ...tenant,
    assetId: `fallback-asset-${runId}`,
    revisionId: `fallback-revision-${runId}`,
    assetKind: "failure_pattern",
    name: "Redis stream fallback",
    searchText: "redis stream unavailable direct fallback",
    evidenceState: "test_validated",
    contentHash: createHash("sha256").update(runId).digest("hex"),
  });
  const relay = new OutboxRelay(repository, bus, {
    directFallback: async (event) => { fallbackEventIds.push(event.eventId); },
  });
  const result = await relay.runOnce();
  const passed = result.directFallbacks >= 1
    && result.failed === 0
    && result.directFallbacks === fallbackEventIds.length
    && fallbackEventIds.includes(eventId);
  const report = {
    protocol: "team-assets-stream-direct-fallback-v1",
    generatedAt: new Date().toISOString(),
    passed,
    eventId,
    result,
    fallbackEventIds,
  };
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (!passed) process.exitCode = 1;
} finally {
  await Promise.allSettled([bus.close(), repository.close()]);
}
