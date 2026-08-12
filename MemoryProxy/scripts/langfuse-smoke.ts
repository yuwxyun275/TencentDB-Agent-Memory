import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  initLangfuse,
  langfuseReportGeneration,
  langfuseTurnTraceId,
  shutdownLangfuse,
} from "../src/langfuse.js";
import type { ProxyConfig } from "../src/types.js";

const localEnv = readLocalLangfuseEnv();
const host = process.env.LANGFUSE_HOST ?? "http://127.0.0.1:3000";
const publicKey = process.env.LANGFUSE_PUBLIC_KEY
  ?? localEnv.LANGFUSE_INIT_PROJECT_PUBLIC_KEY;
const secretKey = process.env.LANGFUSE_SECRET_KEY
  ?? localEnv.LANGFUSE_INIT_PROJECT_SECRET_KEY;

if (!publicKey || !secretKey) {
  throw new Error("LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are required");
}

const runId = Date.now();
const traceName = `proxy-team-assets-smoke-${runId}`;
const traceId = langfuseTurnTraceId(traceName, 1);
const now = new Date();

const initialized = await initLangfuse({
  langfuse: {
    enabled: true,
    host,
    publicKey,
    secretKey,
    debug: false,
  },
} as ProxyConfig);

if (!initialized) {
  throw new Error("MemoryProxy Langfuse SDK did not initialize");
}

langfuseReportGeneration({
  traceId,
  name: "no-model-proxy-smoke",
  model: "no-model-smoke",
  startTime: now.toISOString(),
  endTime: new Date(now.getTime() + 25).toISOString(),
  input: [{ role: "user", content: "verify team asset observability" }],
  output: { role: "assistant", content: "trace-only smoke completed" },
  usage: {
    prompt_tokens: 12,
    completion_tokens: 8,
    total_tokens: 20,
  },
  traceName,
  userId: "local-admin",
  sessionId: "production-observability-smoke",
  tags: ["team-assets", "proxy-smoke"],
  observationMetadata: {
    strategy: "minimal_context",
    selectedAssets: 2,
    assetContextTokens: 320,
  },
});

await shutdownLangfuse();

const auth = Buffer.from(`${publicKey}:${secretKey}`).toString("base64");
const observationsUrl = new URL("/api/public/v2/observations", host);
observationsUrl.searchParams.set("traceId", traceId);
observationsUrl.searchParams.set("fields", "core,basic,trace_context,usage");
observationsUrl.searchParams.set("limit", "10");

let observationId: string | undefined;
let lastStatus = 0;
for (let attempt = 0; attempt < 20; attempt += 1) {
  const response = await fetch(observationsUrl, {
    headers: { Authorization: `Basic ${auth}` },
  });
  lastStatus = response.status;
  if (response.ok) {
    const payload = await response.json() as {
      data?: Array<{ id?: string; traceId?: string }>;
    };
    observationId = payload.data?.find((item) => item.traceId === traceId)?.id;
    if (observationId) break;
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

if (!observationId) {
  throw new Error(
    `Proxy observation was not found through Langfuse API (last HTTP status ${lastStatus})`,
  );
}

console.log(JSON.stringify({
  status: "passed",
  traceName,
  traceId,
  observationId,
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
