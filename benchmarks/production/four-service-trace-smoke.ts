import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";

interface JaegerSpan {
  traceID: string;
  operationName: string;
  processID: string;
  references?: Array<{ refType: string; traceID: string; spanID: string }>;
}

interface JaegerTrace {
  traceID: string;
  spans: JaegerSpan[];
  processes: Record<string, { serviceName: string }>;
}

interface JaegerResponse {
  data?: JaegerTrace[];
}

const proxyUrl = (process.env.TEAM_ASSET_PROXY_URL ?? "http://127.0.0.1:18096").replace(/\/$/, "");
const jaegerUrl = (process.env.JAEGER_URL ?? "http://127.0.0.1:16686").replace(/\/$/, "");
const output = resolve(process.argv[2] ?? "benchmarks/production/results/four-service-trace-smoke.json");
const userKey = `sk-mem-${"tracee2e".padEnd(32, "0")}`;
const requiredServices = [
  "tdai-team-assets-proxy",
  "tdai-team-assets-core",
  "tdai-team-assets-relay",
  "tdai-team-assets-worker",
];
const requiredOperations = [
  "proxy.request",
  "core.request",
  "team_assets.outbox.publish",
  "team_assets.worker.process",
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function findTrace(traceId: string, timeoutMs = 60_000): Promise<JaegerTrace | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${jaegerUrl}/api/traces/${traceId}`).catch(() => undefined);
    if (response?.ok) {
      const body = await response.json() as JaegerResponse;
      const trace = body.data?.find((item) => item.traceID === traceId);
      if (trace) {
        const services = new Set(trace.spans.map((span) => trace.processes[span.processID]?.serviceName));
        const operations = new Set(trace.spans.map((span) => span.operationName));
        if (
          requiredServices.every((service) => services.has(service))
          && requiredOperations.every((operation) => operations.has(operation))
        ) return trace;
      }
    }
    await sleep(1_000);
  }
  return undefined;
}

const startedAt = new Date().toISOString();
const started = performance.now();
const response = await fetch(`${proxyUrl}/team-assets-bridge/context`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-tdai-user-key": userKey,
    "x-tdai-service-id": "default",
    "x-team-id": "team-trace-e2e",
    "x-project-id": "project-trace-e2e",
    "x-task-id": "task-trace-e2e",
    "x-agent-id": "codebuddy",
  },
  body: JSON.stringify({
    query: "Authentication succeeds but the caller receives stale session state in src/auth/session.ts after updateAuthenticationState. Investigate the regression.",
    repository: "acme/auth-service",
    paths: ["src/auth/session.ts"],
    token_budget: 1_200,
    max_assets: 3,
  }),
});
const responseBody = await response.json() as {
  code?: number;
  message?: string;
  data?: {
    trace_id?: string;
    markdown?: string;
    selected_assets?: string[];
    estimated_tokens?: number;
    cache_status?: string;
  };
};
const traceId = response.headers.get("x-trace-id") ?? responseBody.data?.trace_id;
if (!response.ok || responseBody.code !== 0) {
  throw new Error(`Proxy bridge failed: HTTP ${response.status} ${JSON.stringify(responseBody)}`);
}
if (!traceId) throw new Error("Proxy bridge did not return x-trace-id");
if (!responseBody.data?.selected_assets?.includes("mem-trace-e2e")) {
  throw new Error(`Trace asset was not selected: ${JSON.stringify(responseBody.data)}`);
}

const trace = await findTrace(traceId);
const services = trace
  ? [...new Set(trace.spans.map((span) => trace.processes[span.processID]?.serviceName).filter(Boolean))].sort()
  : [];
const operations = trace ? [...new Set(trace.spans.map((span) => span.operationName))].sort() : [];
const assertions = [
  { name: "proxy bridge returns a selected team asset", passed: responseBody.data.selected_assets.length > 0 },
  { name: "trace is exported to Jaeger", passed: Boolean(trace) },
  ...requiredServices.map((service) => ({ name: `trace contains service ${service}`, passed: services.includes(service) })),
  ...requiredOperations.map((operation) => ({ name: `trace contains operation ${operation}`, passed: operations.includes(operation) })),
  {
    name: "every exported span keeps the HTTP trace id",
    passed: Boolean(trace?.spans.length) && trace!.spans.every((span) => span.traceID === traceId),
  },
];
const report = {
  protocol: "team-assets-four-service-trace-smoke-v1",
  startedAt,
  completedAt: new Date().toISOString(),
  durationMs: performance.now() - started,
  passed: assertions.every((assertion) => assertion.passed),
  traceId,
  request: {
    proxyUrl,
    teamId: "team-trace-e2e",
    projectId: "project-trace-e2e",
    taskId: "task-trace-e2e",
  },
  context: responseBody.data,
  services,
  operations,
  spanCount: trace?.spans.length ?? 0,
  assertions,
  jaegerTraceUrl: `${jaegerUrl}/trace/${traceId}`,
};
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;
