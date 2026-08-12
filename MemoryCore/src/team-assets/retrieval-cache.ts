import { createHash, randomUUID } from "node:crypto";
import type { AssetSelectionCandidate, CodingTaskContext } from "./types.js";

export type AssetCacheStatus = "disabled" | "hit" | "miss" | "fallback";

export interface AssetCacheResult {
  candidates: AssetSelectionCandidate[];
  status: AssetCacheStatus;
  key: string;
}

export interface AssetRetrievalCacheStats {
  hits: number;
  misses: number;
  writes: number;
  fallbacks: number;
  invalidations: number;
}

export interface AssetRetrievalCache {
  getOrLoad(
    task: CodingTaskContext,
    scope: string,
    loader: () => Promise<AssetSelectionCandidate[]>,
  ): Promise<AssetCacheResult>;
  invalidateTeam(teamId: string): Promise<void>;
  stats(): AssetRetrievalCacheStats;
  close(): Promise<void>;
}

interface CacheEntry {
  expiresAt: number;
  candidates: AssetSelectionCandidate[];
}

export interface MemoryAssetRetrievalCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
}

function cloneCandidates(candidates: AssetSelectionCandidate[]): AssetSelectionCandidate[] {
  return structuredClone(candidates);
}

function normalizedTask(task: CodingTaskContext): Record<string, unknown> {
  return {
    teamId: task.teamId,
    projectId: task.projectId ?? "",
    query: task.query.trim(),
    repository: task.repository ?? "",
    productId: task.productId ?? "",
    organizationId: task.organizationId ?? "",
    branch: task.branch ?? "",
    version: task.version ?? "",
    baseCommit: task.baseCommit ?? "",
    createdAt: task.createdAt ?? "",
    paths: [...(task.paths ?? [])].sort(),
    taskType: task.taskType ?? "unknown",
    symbols: [...(task.symbols ?? [])].sort(),
    errors: [...(task.errors ?? [])].sort(),
    contextPhase: task.contextPhase ?? "task",
    excludedAssetIds: [...(task.excludedAssetIds ?? [])].sort(),
  };
}

export function assetRetrievalCacheKey(
  prefix: string,
  task: CodingTaskContext,
  scope: string,
  generation: string | number,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ scope, generation, task: normalizedTask(task) }))
    .digest("hex");
  return `${prefix}:result:${task.teamId}:${digest}`;
}

export class MemoryAssetRetrievalCache implements AssetRetrievalCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly generations = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<AssetSelectionCandidate[]>>();
  private readonly counters: AssetRetrievalCacheStats = {
    hits: 0,
    misses: 0,
    writes: 0,
    fallbacks: 0,
    invalidations: 0,
  };
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: MemoryAssetRetrievalCacheOptions = {}) {
    this.ttlMs = Math.max(100, options.ttlMs ?? 30_000);
    this.maxEntries = Math.max(1, options.maxEntries ?? 1_000);
  }

  async getOrLoad(
    task: CodingTaskContext,
    scope: string,
    loader: () => Promise<AssetSelectionCandidate[]>,
  ): Promise<AssetCacheResult> {
    const key = assetRetrievalCacheKey("team-assets", task, scope, this.generations.get(task.teamId) ?? 0);
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      this.counters.hits += 1;
      this.entries.delete(key);
      this.entries.set(key, entry);
      return { candidates: cloneCandidates(entry.candidates), status: "hit", key };
    }
    if (entry) this.entries.delete(key);
    this.counters.misses += 1;
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = loader();
      this.inFlight.set(key, pending);
    }
    try {
      const candidates = await pending;
      this.entries.set(key, { expiresAt: Date.now() + this.ttlMs, candidates: cloneCandidates(candidates) });
      this.counters.writes += 1;
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value as string | undefined;
        if (!oldest) break;
        this.entries.delete(oldest);
      }
      return { candidates: cloneCandidates(candidates), status: "miss", key };
    } finally {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    }
  }

  async invalidateTeam(teamId: string): Promise<void> {
    this.generations.set(teamId, (this.generations.get(teamId) ?? 0) + 1);
    this.counters.invalidations += 1;
  }

  stats(): AssetRetrievalCacheStats {
    return { ...this.counters };
  }

  async close(): Promise<void> {
    this.entries.clear();
    this.inFlight.clear();
  }
}

interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  incr(key: string): Promise<number>;
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect?(): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
}

export interface RedisAssetRetrievalCacheOptions {
  url: string;
  prefix?: string;
  ttlSeconds?: number;
  lockMs?: number;
  waitMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  client?: RedisLike;
}

/**
 * Redis read-through cache with a small circuit breaker. Redis is never on the
 * correctness path: any connection, serialization or lock failure calls the
 * original loader and reports `fallback`.
 */
export class RedisAssetRetrievalCache implements AssetRetrievalCache {
  private client?: RedisLike;
  private clientPromise?: Promise<RedisLike>;
  private readonly prefix: string;
  private readonly ttlSeconds: number;
  private readonly lockMs: number;
  private readonly waitMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private readonly counters: AssetRetrievalCacheStats = {
    hits: 0,
    misses: 0,
    writes: 0,
    fallbacks: 0,
    invalidations: 0,
  };

  constructor(private readonly options: RedisAssetRetrievalCacheOptions) {
    this.client = options.client;
    this.prefix = options.prefix ?? "tdai:team-assets";
    this.ttlSeconds = Math.max(1, options.ttlSeconds ?? 60);
    this.lockMs = Math.max(100, options.lockMs ?? 5_000);
    this.waitMs = Math.max(0, options.waitMs ?? 500);
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 5_000);
  }

  private async redis(): Promise<RedisLike> {
    if (this.client) return this.client;
    if (!this.clientPromise) {
      this.clientPromise = import("ioredis").then(async ({ default: Redis }) => {
        const client = new Redis(this.options.url, {
          lazyConnect: true,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
          connectTimeout: 1_000,
          retryStrategy: () => null,
        }) as unknown as RedisLike;
        client.on?.("error", () => undefined);
        this.client = client;
        const connectable = client as RedisLike & { connect?: () => Promise<void> };
        try {
          await connectable.connect?.();
          return client;
        } catch (error) {
          client.disconnect?.();
          if (this.client === client) this.client = undefined;
          throw error;
        }
      });
    }
    return this.clientPromise;
  }

  private resetClient(): void {
    this.client?.disconnect?.();
    this.client = undefined;
    this.clientPromise = undefined;
  }

  private async generation(client: RedisLike, teamId: string): Promise<string> {
    return (await client.get(`${this.prefix}:generation:${teamId}`)) ?? "0";
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    this.counters.fallbacks += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitOpenUntil = Date.now() + this.cooldownMs;
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
  }

  async getOrLoad(
    task: CodingTaskContext,
    scope: string,
    loader: () => Promise<AssetSelectionCandidate[]>,
  ): Promise<AssetCacheResult> {
    if (Date.now() < this.circuitOpenUntil) {
      this.counters.fallbacks += 1;
      return {
        candidates: await loader(),
        status: "fallback",
        key: assetRetrievalCacheKey(this.prefix, task, scope, "circuit-open"),
      };
    }
    let client: RedisLike;
    let key: string;
    let lockKey = "";
    let token = "";
    let acquired: unknown;
    try {
      client = await this.redis();
      const generation = await this.generation(client, task.teamId);
      key = assetRetrievalCacheKey(this.prefix, task, scope, generation);
      const cached = await client.get(key);
      if (cached) {
        this.recordSuccess();
        this.counters.hits += 1;
        return { candidates: JSON.parse(cached) as AssetSelectionCandidate[], status: "hit", key };
      }
      this.counters.misses += 1;
      lockKey = `${key}:lock`;
      token = randomUUID();
      acquired = await client.set(lockKey, token, "PX", this.lockMs, "NX");
      if (!acquired && this.waitMs > 0) {
        const deadline = Date.now() + this.waitMs;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          const value = await client.get(key);
          if (value) {
            this.recordSuccess();
            this.counters.hits += 1;
            return { candidates: JSON.parse(value) as AssetSelectionCandidate[], status: "hit", key };
          }
        }
      }
    } catch {
      this.resetClient();
      this.recordFailure();
      return {
        candidates: await loader(),
        status: "fallback",
        key: assetRetrievalCacheKey(this.prefix, task, scope, "redis-error"),
      };
    }

    // The loader is the correctness path. Its failures are not Redis failures
    // and must never trigger a second execution of expensive retrieval.
    const candidates = await loader();
    try {
      await client.set(key, JSON.stringify(candidates), "EX", this.ttlSeconds);
      this.counters.writes += 1;
      this.recordSuccess();
      if (acquired) {
        await client.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          1,
          lockKey,
          token,
        );
      }
      return { candidates, status: "miss", key };
    } catch {
      this.resetClient();
      this.recordFailure();
      return {
        candidates,
        status: "fallback",
        key,
      };
    }
  }

  async invalidateTeam(teamId: string): Promise<void> {
    try {
      const client = await this.redis();
      await client.incr(`${this.prefix}:generation:${teamId}`);
      this.recordSuccess();
      this.counters.invalidations += 1;
    } catch {
      this.resetClient();
      this.recordFailure();
    }
  }

  stats(): AssetRetrievalCacheStats {
    return { ...this.counters };
  }

  async close(): Promise<void> {
    if (!this.client) return;
    await this.client.quit().catch(() => undefined);
    this.client = undefined;
    this.clientPromise = undefined;
  }
}
