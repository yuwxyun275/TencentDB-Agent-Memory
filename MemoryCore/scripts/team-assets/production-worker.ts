import { createServer } from "node:http";
import { initOTelSDK, shutdownOTelSDK } from "../../src/core/report/otel-sdk-init.js";
import { RedisAssetRetrievalCache } from "../../src/team-assets/retrieval-cache.js";
import { RedisAssetEventBus } from "../../src/team-assets/production/event-bus.js";
import { MySqlTeamAssetRepository } from "../../src/team-assets/production/mysql-repository.js";
import { invalidatesAssetRetrievalCache } from "../../src/team-assets/production/types.js";
import { AssetPipelineWorker } from "../../src/team-assets/production/worker.js";

const mysqlUrl = process.env.TEAM_ASSET_MYSQL_URL;
const streamUrl = process.env.TEAM_ASSET_STREAM_REDIS_URL;
const cacheUrl = process.env.TEAM_ASSET_CACHE_REDIS_URL;
if (!mysqlUrl || !streamUrl || !cacheUrl) {
  throw new Error("TEAM_ASSET_MYSQL_URL, TEAM_ASSET_STREAM_REDIS_URL and TEAM_ASSET_CACHE_REDIS_URL are required");
}

await initOTelSDK({
  serviceName: process.env.OTEL_SERVICE_NAME ?? "tdai-team-assets-worker",
  endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  protocol: process.env.OTEL_EXPORTER_OTLP_PROTOCOL === "grpc" ? "grpc" : "http/protobuf",
});

const repository = new MySqlTeamAssetRepository({ url: mysqlUrl });
const bus = new RedisAssetEventBus({ url: streamUrl });
const cache = new RedisAssetRetrievalCache({ url: cacheUrl });
const worker = new AssetPipelineWorker(bus, repository, async (event) => {
  // The projection is already committed with the Outbox event. Workers update
  // derived state only, so replay is safe and the read path never sees a
  // half-written asset.
  const cacheInvalidated = invalidatesAssetRetrievalCache(event.eventType);
  if (cacheInvalidated) await cache.invalidateTeam(event.teamId);
  return { cacheInvalidated, teamId: event.teamId, eventId: event.eventId };
}, {
  consumer: process.env.HOSTNAME ?? `worker-${process.pid}`,
  batchSize: Number(process.env.TEAM_ASSET_WORKER_BATCH_SIZE ?? 20),
  maxAttempts: Number(process.env.TEAM_ASSET_WORKER_MAX_ATTEMPTS ?? 5),
});

let healthy = true;
let closing = false;
const port = Number(process.env.HEALTH_PORT ?? 9082);
const health = createServer((_request, response) => {
  response.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
  response.end(JSON.stringify({ healthy, role: "asset-worker" }));
}).listen(port, "0.0.0.0");

async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  healthy = false;
  health.close();
  await Promise.all([repository.close(), bus.close(), cache.close()]);
  await shutdownOTelSDK();
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

while (healthy) {
  try {
    await worker.runOnce();
  } catch (error) {
    console.error("[team-assets-worker]", error);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}
