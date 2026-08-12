import {
  LocalEmbeddingService,
  OpenAIEmbeddingService,
  type EmbeddingService,
} from "../../src/core/store/embedding.js";

export type CliEmbeddingArgs = Record<string, string | boolean>;

function value(args: CliEmbeddingArgs, name: string, fallback?: string): string | undefined {
  const current = args[name];
  if (typeof current === "string" && current.trim()) return current.trim();
  return fallback;
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Creates an optional embedding path for the standalone CLI/evaluator.
 * The production HTTP route reuses MemoryCore's already configured service.
 */
export async function createCliEmbedding(args: CliEmbeddingArgs): Promise<EmbeddingService | undefined> {
  const provider = value(args, "embedding-provider", process.env.TEAM_ASSET_EMBEDDING_PROVIDER ?? "none") ?? "none";
  if (provider === "none") return undefined;

  if (provider === "local") {
    const embedding = new LocalEmbeddingService({
      provider: "local",
      modelPath: value(args, "embedding-model", process.env.TEAM_ASSET_EMBEDDING_MODEL),
      modelCacheDir: value(args, "embedding-cache-dir", process.env.TEAM_ASSET_EMBEDDING_CACHE_DIR),
    });
    embedding.startWarmup();
    await embedding.waitForReady();
    if (!embedding.isReady()) throw new Error("local embedding model failed to initialize");
    return embedding;
  }

  const apiKey = process.env.TEAM_ASSET_EMBEDDING_API_KEY;
  const baseUrl = value(args, "embedding-base-url", process.env.TEAM_ASSET_EMBEDDING_BASE_URL);
  const model = value(args, "embedding-model", process.env.TEAM_ASSET_EMBEDDING_MODEL);
  if (!apiKey || !baseUrl || !model) {
    throw new Error(
      "remote embedding requires TEAM_ASSET_EMBEDDING_API_KEY, TEAM_ASSET_EMBEDDING_BASE_URL, and TEAM_ASSET_EMBEDDING_MODEL",
    );
  }
  return new OpenAIEmbeddingService({
    provider,
    apiKey,
    baseUrl,
    model,
    dimensions: positiveInteger(
      value(args, "embedding-dimensions", process.env.TEAM_ASSET_EMBEDDING_DIMENSIONS),
      1024,
    ),
    sendDimensions: value(args, "embedding-send-dimensions", process.env.TEAM_ASSET_EMBEDDING_SEND_DIMENSIONS) !== "false",
    timeoutMs: positiveInteger(
      value(args, "embedding-timeout-ms", process.env.TEAM_ASSET_EMBEDDING_TIMEOUT_MS),
      10_000,
    ),
  });
}
