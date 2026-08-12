import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  runRuntimeAssetHook,
  type RuntimeAssetHookConfig,
} from "./runtime-asset-hook.js";
import type { PostToolUseInput } from "./runtime-hook-core.js";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

export interface RuntimeHookServerHandle {
  command: string;
  endpoint: string;
  authorization: string;
  close(): Promise<void>;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function noContextOutput(): Record<string, unknown> {
  return { continue: true, suppressOutput: true };
}

function appendServerError(config: RuntimeAssetHookConfig, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  mkdirSync(path.dirname(config.auditPath), { recursive: true });
  appendFileSync(config.auditPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    task_id: config.task.instanceId,
    eval_run_id: config.evalRunId,
    attempt: config.attempt,
    decision: "fallback",
    reason: "runtime_sidecar_error",
    error: message.slice(0, 1_000),
  })}\n`);
}

async function readBody(request: AsyncIterable<Uint8Array | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("runtime hook request exceeds 4 MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Keep the expensive TypeScript/module graph warm while CodeBuddy invokes a tiny curl hook. */
export async function startRuntimeHookServer(
  config: RuntimeAssetHookConfig,
  timeoutSeconds = 120,
): Promise<RuntimeHookServerHandle> {
  const authorization = `Bearer ${randomBytes(24).toString("hex")}`;
  let queue: Promise<unknown> = Promise.resolve();
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Connection", "close");
    if (
      request.method !== "POST"
      || request.url !== "/hook"
      || request.headers.authorization !== authorization
    ) {
      response.statusCode = 404;
      response.end(JSON.stringify(noContextOutput()));
      return;
    }
    try {
      const input = JSON.parse(await readBody(request)) as PostToolUseInput;
      const operation = queue.then(() => runRuntimeAssetHook(config, input));
      queue = operation.catch(() => undefined);
      response.end(JSON.stringify(await operation));
    } catch (error) {
      appendServerError(config, error);
      response.statusCode = 200;
      response.end(JSON.stringify(noContextOutput()));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${address.port}/hook`;
  const fallback = JSON.stringify(noContextOutput());
  const command = [
    "/usr/bin/curl --silent --show-error",
    `--max-time ${Math.max(2, Math.floor(timeoutSeconds))}`,
    "--request POST",
    `--header ${shellQuote("Content-Type: application/json")}`,
    `--header ${shellQuote(`Authorization: ${authorization}`)}`,
    "--data-binary @-",
    shellQuote(endpoint),
    `|| /usr/bin/printf '%s' ${shellQuote(fallback)}`,
  ].join(" ");
  return {
    command,
    endpoint,
    authorization,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
