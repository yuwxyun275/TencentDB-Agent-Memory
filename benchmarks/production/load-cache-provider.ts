import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { MySqlTeamAssetRepository } from "../../MemoryCore/src/team-assets/production/mysql-repository.js";
import { RedisAssetRetrievalCache } from "../../MemoryCore/src/team-assets/retrieval-cache.js";
import type { AssetSelectionCandidate } from "../../MemoryCore/src/team-assets/types.js";

function percentile(sorted: number[], value: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((value / 100) * sorted.length) - 1)];
}

const values = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) values.set(process.argv[index], process.argv[index + 1]);
const requests = Math.max(1, Number(values.get("--requests") ?? 5_000));
const concurrency = Math.max(1, Number(values.get("--concurrency") ?? 50));
const keySpace = Math.max(1, Number(values.get("--key-space") ?? 24));
const output = values.get("--output") ?? "cache-provider-load-report.json";
const tenant = {
  teamId: values.get("--team") ?? "load-team",
  projectId: values.get("--project") ?? "load-project",
  userId: values.get("--user") ?? "load-user",
};
const repository = new MySqlTeamAssetRepository({
  url: values.get("--mysql-url") ?? process.env.TEAM_ASSET_MYSQL_URL
    ?? "mysql://tdai:tdai-local-change-me@127.0.0.1:13306/tdai_assets",
});
const provider = repository.bindTenant(tenant);
const cache = new RedisAssetRetrievalCache({
  url: values.get("--redis-url") ?? process.env.TEAM_ASSET_CACHE_REDIS_URL ?? "redis://127.0.0.1:16379",
  prefix: `tdai:load:${Date.now()}`,
  ttlSeconds: 300,
});
const domains = ["auth", "cache", "database", "http", "parser", "scheduler", "storage", "testing"];
const failures = ["timeout", "stale state", "race condition", "invalid token", "missing cleanup", "wrong branch"];
const latencies: number[] = [];
const errors: string[] = [];
let cursor = 0;
const started = performance.now();

await Promise.all(Array.from({ length: concurrency }, async () => {
  for (;;) {
    const index = cursor++;
    if (index >= requests) return;
    const bucket = index % keySpace;
    const task = {
      taskId: `cache-load-${index}`,
      ...tenant,
      query: `${domains[bucket % domains.length]} ${failures[bucket % failures.length]}`,
      tokenBudget: 1_200,
    };
    const callStarted = performance.now();
    try {
      await cache.getOrLoad(task, tenant.userId, async () => {
        const ids = await provider.findCandidateAssetIds(task, 200);
        return ids as unknown as AssetSelectionCandidate[];
      });
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    } finally {
      latencies.push(performance.now() - callStarted);
    }
  }
}));

const durationMs = performance.now() - started;
latencies.sort((left, right) => left - right);
const stats = cache.stats();
const report = {
  protocol: "team-assets-redis-read-through-load-v1",
  generatedAt: new Date().toISOString(),
  configuration: { requests, concurrency, keySpace, candidateLimit: 200 },
  result: {
    succeeded: requests - errors.length,
    failed: errors.length,
    durationMs,
    qps: requests / (durationMs / 1_000),
    cache: { ...stats, hitRate: stats.hits / Math.max(1, stats.hits + stats.misses) },
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies.at(-1) ?? 0,
    },
    errors: [...new Set(errors)].slice(0, 20),
  },
};
await Promise.allSettled([cache.close(), repository.close()]);
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (errors.length > 0) process.exitCode = 1;
