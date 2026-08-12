import { createRequire } from "node:module";

import {
  initOTelSDK,
  shutdownOTelSDK,
} from "../../MemoryCore/src/core/report/otel-sdk-init.js";

const requireFromMemoryCore = createRequire(
  new URL("../../MemoryCore/package.json", import.meta.url),
);
const { trace } = requireFromMemoryCore("@opentelemetry/api") as typeof import("@opentelemetry/api");

const collectorHttp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  ?? "http://127.0.0.1:14318";
const jaegerHost = process.env.JAEGER_HOST ?? "http://127.0.0.1:16686";
const prometheusHost = process.env.PROMETHEUS_HOST ?? "http://127.0.0.1:19090";
const serviceName = `tdai-observability-smoke-${Date.now()}`;
const spanName = "team_assets.context.build";

const initialized = await initOTelSDK({
  serviceName,
  serviceVersion: "production-platform",
  endpoint: collectorHttp,
  protocol: "http/protobuf",
});

if (!initialized) {
  throw new Error("MemoryCore OpenTelemetry SDK did not initialize");
}

const tracer = trace.getTracer("tdai-team-assets-observability-smoke");
let emittedTraceId = "";
await tracer.startActiveSpan(
  spanName,
  {
    attributes: {
      "team_assets.strategy": "minimal_context",
      "team_assets.selected_count": 2,
      "team_assets.context_tokens": 320,
      "team_assets.cache.status": "hit",
    },
  },
  async (span) => {
    emittedTraceId = span.spanContext().traceId;
    span.addEvent("team_assets.context.injected");
    span.end();
  },
);

await shutdownOTelSDK();

const timestampNs = `${BigInt(Date.now()) * 1_000_000n}`;
const metricName = "team_assets_observability_smoke";
const metricResponse = await fetch(`${collectorHttp}/v1/metrics`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    resourceMetrics: [{
      resource: {
        attributes: [{
          key: "service.name",
          value: { stringValue: serviceName },
        }],
      },
      scopeMetrics: [{
        scope: { name: "tdai-team-assets-observability-smoke" },
        metrics: [{
          name: metricName,
          description: "End-to-end production observability smoke metric",
          gauge: {
            dataPoints: [{
              timeUnixNano: timestampNs,
              asDouble: 1,
              attributes: [{
                key: "strategy",
                value: { stringValue: "minimal_context" },
              }],
            }],
          },
        }],
      }],
    }],
  }),
});

if (!metricResponse.ok) {
  throw new Error(`OTLP metric export failed with HTTP ${metricResponse.status}`);
}

const jaegerTraceId = await waitForJaegerTrace();
const prometheusValue = await waitForPrometheusMetric();

console.log(JSON.stringify({
  status: "passed",
  collector: collectorHttp,
  jaeger: {
    host: jaegerHost,
    serviceName,
    traceId: jaegerTraceId,
  },
  prometheus: {
    host: prometheusHost,
    metric: metricName,
    value: prometheusValue,
  },
}, null, 2));

async function waitForJaegerTrace(): Promise<string> {
  const query = new URL("/api/traces", jaegerHost);
  query.searchParams.set("service", serviceName);
  query.searchParams.set("lookback", "1h");
  query.searchParams.set("limit", "20");

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await fetch(query);
    if (response.ok) {
      const payload = await response.json() as {
        data?: Array<{ traceID?: string }>;
      };
      const match = payload.data?.find((item) => item.traceID === emittedTraceId);
      if (match?.traceID) return match.traceID;
    }
    await sleep(1_000);
  }
  throw new Error(`Trace ${emittedTraceId} was not found in Jaeger`);
}

async function waitForPrometheusMetric(): Promise<number> {
  const query = new URL("/api/v1/query", prometheusHost);
  query.searchParams.set("query", `${metricName}{exported_job="${serviceName}"}`);

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await fetch(query);
    if (response.ok) {
      const payload = await response.json() as {
        status?: string;
        data?: {
          result?: Array<{ value?: [number, string] }>;
        };
      };
      const value = payload.data?.result?.[0]?.value?.[1];
      if (payload.status === "success" && value !== undefined) {
        return Number(value);
      }
    }
    await sleep(1_000);
  }
  throw new Error(`Metric ${metricName} was not found in Prometheus`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
