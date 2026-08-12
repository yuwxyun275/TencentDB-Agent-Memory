import { describe, expect, it, vi } from "vitest";
import {
  MemoryAssetRetrievalCache,
  RedisAssetRetrievalCache,
  type AssetRetrievalCacheStats,
} from "./retrieval-cache.js";
import type { AssetSelectionCandidate, CodingTaskContext } from "./types.js";

const task: CodingTaskContext = {
  taskId: "task-1",
  teamId: "team-1",
  query: "fix session cache invalidation",
  repository: "acme/api",
  tokenBudget: 1_200,
};

const candidates = [{
  asset: { asset_id: "asset-1" },
  revision: {},
  sources: [],
  applicability: {},
  features: {},
  selectionScore: 0.8,
  blockedReasons: [],
}] as unknown as AssetSelectionCandidate[];

describe("MemoryAssetRetrievalCache", () => {
  it("deduplicates concurrent misses and invalidates by generation", async () => {
    const cache = new MemoryAssetRetrievalCache({ ttlMs: 10_000 });
    const loader = vi.fn(async () => candidates);

    const [first, second] = await Promise.all([
      cache.getOrLoad(task, "user-1", loader),
      cache.getOrLoad(task, "user-1", loader),
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect([first.status, second.status]).toEqual(["miss", "miss"]);

    const hit = await cache.getOrLoad(task, "user-1", loader);
    expect(hit.status).toBe("hit");
    await cache.invalidateTeam(task.teamId);
    const afterInvalidation = await cache.getOrLoad(task, "user-1", loader);
    expect(afterInvalidation.status).toBe("miss");
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe("RedisAssetRetrievalCache", () => {
  it("falls back to the loader when Redis is unavailable", async () => {
    const client = {
      get: vi.fn(async () => { throw new Error("redis down"); }),
      set: vi.fn(),
      incr: vi.fn(),
      eval: vi.fn(),
      quit: vi.fn(),
    };
    const cache = new RedisAssetRetrievalCache({ url: "redis://unused", client });
    const result = await cache.getOrLoad(task, "user-1", async () => candidates);
    expect(result.status).toBe("fallback");
    expect(result.candidates[0].asset.asset_id).toBe("asset-1");
    expect((cache.stats() satisfies AssetRetrievalCacheStats).fallbacks).toBe(1);
  });

  it("does not retry the correctness loader when retrieval itself fails", async () => {
    const client = {
      get: vi.fn(async () => null), set: vi.fn(async () => "OK"),
      incr: vi.fn(), eval: vi.fn(), quit: vi.fn(),
    };
    const cache = new RedisAssetRetrievalCache({ url: "redis://unused", client });
    const loader = vi.fn(async () => { throw new Error("metadata unavailable"); });
    await expect(cache.getOrLoad(task, "user-1", loader)).rejects.toThrow("metadata unavailable");
    expect(loader).toHaveBeenCalledOnce();
  });
});
