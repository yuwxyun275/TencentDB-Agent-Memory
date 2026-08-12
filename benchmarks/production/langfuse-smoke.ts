import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  initOTelSDK,
  shutdownOTelSDK,
} from "../../MemoryCore/src/core/report/otel-sdk-init.js";

const requireFromMemoryCore = createRequire(
  new URL("../../MemoryCore/package.json", import.meta.url),
);
const { trace } = requireFromMemoryCore("@opentelemetry/api") as typeof import("@opentelemetry/api");

const localEnv = readLocalLangfuseEnv();
const host = process.env.LANGFUSE_HOST ?? "http://127.0.0.1:3000";
const publicKey = process.env.LANGFUSE_PUBLIC_KEY
  ?? localEnv.LANGFUSE_INIT_PROJECT_PUBLIC_KEY;
const secretKey = process.env.LANGFUSE_SECRET_KEY
  ?? localEnv.LANGFUSE_INIT_PROJECT_SECRET_KEY;

if (!publicKey || !secretKey) {
  throw new Error("LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are required");
}

const traceName = process.env.LANGFUSE_SMOKE_TRACE_NAME
  ?? `team-assets-smoke-${Date.now()}`;
let emittedTraceId = "";

const initialized = await initOTelSDK({
  serviceName: "tdai-team-assets-smoke",
  serviceVersion: "production-platform",
  langfuse: {
    host,
    publicKey,
    secretKey,
  },
});

if (!initialized) {
  throw new Error("MemoryCore OpenTelemetry SDK did not initialize");
}

const tracer = trace.getTracer("tdai-team-assets-smoke");
await tracer.startActiveSpan(
  "ai.generateText",
  {
    attributes: {
      "langfuse.trace.name": traceName,
      "langfuse.session.id": "production-observability-smoke",
      "langfuse.user.id": "local-admin",
      "langfuse.trace.tags": ["team-assets", "smoke"],
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "no-model-smoke",
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 8,
      "team_assets.strategy": "minimal_context",
      "team_assets.selected_count": 2,
      "team_assets.context_tokens": 320,
    },
  },
  async (span) => {
    emittedTraceId = span.spanContext().traceId;
    span.addEvent("team_assets.context.injected", {
      "team_assets.asset_ids": "smoke-asset-1,smoke-asset-2",
    });
    span.end();
  },
);

await shutdownOTelSDK();

const auth = Buffer.from(`${publicKey}:${secretKey}`).toString("base64");
const observationsUrl = new URL("/api/public/v2/observations", host);
observationsUrl.searchParams.set("traceId", emittedTraceId);
observationsUrl.searchParams.set("fields", "core,basic,trace_context");
observationsUrl.searchParams.set("limit", "10");

let verifiedObservationId: string | undefined;
let lastStatus = 0;
for (let attempt = 0; attempt < 20; attempt += 1) {
  const response = await fetch(observationsUrl, {
    headers: { Authorization: `Basic ${auth}` },
  });
  lastStatus = response.status;
  if (response.ok) {
    const payload = await response.json() as {
      data?: Array<{ id?: string; traceId?: string; traceName?: string }>;
    };
    const match = payload.data?.find((item) => item.traceId === emittedTraceId);
    if (match?.id) {
      verifiedObservationId = match.id;
      break;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

if (!verifiedObservationId) {
  throw new Error(
    `Observation was exported but not found through Langfuse API (last HTTP status ${lastStatus})`,
  );
}

console.log(JSON.stringify({
  status: "passed",
  traceName,
  traceId: emittedTraceId,
  observationId: verifiedObservationId,
  host,
}, null, 2));

function readLocalLangfuseEnv(): Record<string, string> {
  const path = fileURLToPath(
    new URL("../../deploy/production/langfuse/.env", import.meta.url),
  );
  try {
    return Object.fromEntries(
      readFileSync(path, "utf8")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#") && line.includes("="))
        .map((line) => {
          const separator = line.indexOf("=");
          const key = line.slice(0, separator).trim();
          const value = line.slice(separator + 1).trim().replace(/^['"]|['"]$/gu, "");
          return [key, value];
        }),
    );
  } catch {
    return {};
  }
}
