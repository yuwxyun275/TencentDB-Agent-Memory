import { createServer } from "node:http";
import { initOTelSDK, shutdownOTelSDK } from "../../src/core/report/otel-sdk-init.js";
import { RedisAssetRetrievalCache } from "../../src/team-assets/retrieval-cache.js";
import { RedisAssetEventBus } from "../../src/team-assets/production/event-bus.js";
import { MySqlTeamAssetRepository } from "../../src/team-assets/production/mysql-repository.js";
import { OutboxRelay } from "../../src/team-assets/production/outbox-relay.js";

const mysqlUrl = process.env.TEAM_ASSET_MYSQL_URL;
const streamUrl = process.env.TEAM_ASSET_STREAM_REDIS_URL;
if (!mysqlUrl || !streamUrl) throw new Error("TEAM_ASSET_MYSQL_URL and TEAM_ASSET_STREAM_REDIS_URL are required");

await initOTelSDK({
  serviceName: process.env.OTEL_SERVICE_NAME ?? "tdai-team-assets-relay",
  endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  protocol: process.env.OTEL_EXPORTER_OTLP_PROTOCOL === "grpc" ? "grpc" : "http/protobuf",
});

const repository = new MySqlTeamAssetRepository({ url: mysqlUrl });
const bus = new RedisAssetEventBus({ url: streamUrl });
const cache = process.env.TEAM_ASSET_CACHE_REDIS_URL
  ? new RedisAssetRetrievalCache({ url: process.env.TEAM_ASSET_CACHE_REDIS_URL })
  : undefined;
const relay = new OutboxRelay(repository, bus, {
  batchSize: Number(process.env.TEAM_ASSET_RELAY_BATCH_SIZE ?? 100),
  maxAttempts: Number(process.env.TEAM_ASSET_RELAY_MAX_ATTEMPTS ?? 8),
  directFallback: async (event) => cache?.invalidateTeam(event.teamId),
});

let healthy = true;
let closing = false;
const port = Number(process.env.HEALTH_PORT ?? 9081);
const health = createServer((_request, response) => {
  response.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
  response.end(JSON.stringify({ healthy, role: "outbox-relay" }));
}).listen(port, "0.0.0.0");

async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  healthy = false;
  health.close();
  await Promise.all([repository.close(), bus.close(), cache?.close()]);
  await shutdownOTelSDK();
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

while (healthy) {
  try {
    const result = await relay.runOnce();
    if (result.claimed === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  } catch (error) {
    console.error("[team-assets-relay]", error);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}
