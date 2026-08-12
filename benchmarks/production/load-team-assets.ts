import { readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

interface Options {
  url: string;
  requests: number;
  concurrency: number;
  bodyFile?: string;
  output: string;
  userKey?: string;
  bearer?: string;
}

interface Sample {
  latencyMs: number;
  ok: boolean;
  cacheStatus: string;
  fallback: boolean;
  selected: number;
  error?: string;
}

function args(): Options {
  const values = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i += 2) values.set(process.argv[i], process.argv[i + 1]);
  return {
    url: values.get("--url") ?? "http://127.0.0.1:8420/v3/meta/team-assets/context",
    requests: Number(values.get("--requests") ?? 1_000),
    concurrency: Number(values.get("--concurrency") ?? 50),
    bodyFile: values.get("--body"),
    output: values.get("--output") ?? "team-asset-load-report.json",
    userKey: values.get("--user-key") ?? process.env.TEAM_ASSET_LOAD_USER_KEY,
    bearer: values.get("--bearer") ?? process.env.TEAM_ASSET_LOAD_BEARER,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function main(): Promise<void> {
  const options = args();
  const template = options.bodyFile
    ? JSON.parse(await readFile(options.bodyFile, "utf8")) as Record<string, unknown>
    : {
      task_id: "load-task", team_id: "load-team", project_id: "load-project",
      query: "session cache invalidation failure", repository: "load/repository",
      token_budget: 1200, max_assets: 3,
    };
  const samples: Sample[] = [];
  let cursor = 0;
  const startedAt = performance.now();
  const workers = Array.from({ length: Math.max(1, options.concurrency) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= options.requests) return;
      const started = performance.now();
      try {
        const response = await fetch(options.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tdai-service-id": "default",
            ...(options.userKey ? { "x-tdai-user-key": options.userKey } : {}),
            ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
          },
          body: JSON.stringify({ ...template, task_id: `${template.task_id ?? "load-task"}-${index % 100}` }),
        });
        const payload = await response.json() as { code?: number; data?: { selected?: unknown[]; cache?: { status?: string } }; message?: string };
        const cacheStatus = payload.data?.cache?.status ?? "unknown";
        samples.push({
          latencyMs: performance.now() - started,
          ok: response.ok && payload.code === 0,
          cacheStatus,
          fallback: cacheStatus === "fallback",
          selected: payload.data?.selected?.length ?? 0,
          error: response.ok && payload.code === 0 ? undefined : payload.message ?? `HTTP ${response.status}`,
        });
      } catch (error) {
        samples.push({
          latencyMs: performance.now() - started, ok: false, cacheStatus: "unknown",
          fallback: false, selected: 0, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
  await Promise.all(workers);
  const durationMs = performance.now() - startedAt;
  const latencies = samples.map((sample) => sample.latencyMs).sort((a, b) => a - b);
  const ok = samples.filter((sample) => sample.ok).length;
  const report = {
    protocol: "team-assets-capacity-v1",
    generatedAt: new Date().toISOString(),
    configuration: { url: options.url, requests: options.requests, concurrency: options.concurrency },
    result: {
      requests: samples.length, succeeded: ok, failed: samples.length - ok,
      durationMs, qps: samples.length / (durationMs / 1_000),
      latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), p99: percentile(latencies, 99), max: latencies.at(-1) ?? 0 },
      cacheHitRate: samples.filter((sample) => sample.cacheStatus === "hit").length / Math.max(1, samples.length),
      fallbackRate: samples.filter((sample) => sample.fallback).length / Math.max(1, samples.length),
      errors: Object.entries(Object.groupBy(samples.filter((sample) => !sample.ok), (sample) => sample.error ?? "unknown"))
        .map(([error, entries]) => ({ error, count: entries?.length ?? 0 })).sort((a, b) => b.count - a.count).slice(0, 20),
    },
  };
  await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (ok !== samples.length) process.exitCode = 1;
}

await main();
