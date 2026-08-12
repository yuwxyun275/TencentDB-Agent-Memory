import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { MySqlTeamAssetRepository } from "../../MemoryCore/src/team-assets/production/mysql-repository.js";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const values = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) values.set(process.argv[index], process.argv[index + 1]);
const requests = Math.max(1, Number(values.get("--requests") ?? 1_000));
const concurrency = Math.max(1, Number(values.get("--concurrency") ?? 50));
const output = values.get("--output") ?? "candidate-provider-load-report.json";
const repository = new MySqlTeamAssetRepository({
  url: values.get("--mysql-url") ?? process.env.TEAM_ASSET_MYSQL_URL ?? "mysql://tdai:tdai-local-change-me@127.0.0.1:13306/tdai_assets",
});
const provider = repository.bindTenant({
  teamId: values.get("--team") ?? "load-team",
  projectId: values.get("--project") ?? "load-project",
  userId: values.get("--user") ?? "load-user",
});

const latencies: number[] = [];
const errors: string[] = [];
let cursor = 0;
const started = performance.now();
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (;;) {
    const index = cursor++;
    if (index >= requests) return;
    const callStarted = performance.now();
    try {
      await provider.findCandidateAssetIds({
        taskId: `capacity-${index}`,
        teamId: values.get("--team") ?? "load-team",
        projectId: values.get("--project") ?? "load-project",
        query: `${["auth", "cache", "database", "parser"][index % 4]} ${["timeout", "stale state", "race condition"][index % 3]}`,
        tokenBudget: 1200,
      }, 200);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    } finally {
      latencies.push(performance.now() - callStarted);
    }
  }
}));
const durationMs = performance.now() - started;
latencies.sort((left, right) => left - right);
const report = {
  protocol: "team-assets-candidate-provider-load-v1",
  generatedAt: new Date().toISOString(),
  configuration: { requests, concurrency, candidateLimit: 200 },
  result: {
    succeeded: requests - errors.length,
    failed: errors.length,
    durationMs,
    qps: requests / (durationMs / 1_000),
    latencyMs: {
      p50: percentile(latencies, 50), p95: percentile(latencies, 95),
      p99: percentile(latencies, 99), max: latencies.at(-1) ?? 0,
    },
    errors: [...new Set(errors)].slice(0, 20),
  },
};
await repository.close();
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (errors.length > 0) process.exitCode = 1;
