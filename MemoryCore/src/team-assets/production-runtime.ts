import {
  MemoryAssetRetrievalCache,
  RedisAssetRetrievalCache,
  type AssetRetrievalCache,
} from "./retrieval-cache.js";
import { MySqlTeamAssetRepository } from "./production/mysql-repository.js";
import type { AssetCandidateProvider } from "./retriever.js";
import type { AssetLifecycleOutboxInput, TenantContext } from "./production/types.js";

const caches = new Map<string, AssetRetrievalCache>();
const repositories = new Map<string, MySqlTeamAssetRepository>();

function getRepository(instanceId: string): MySqlTeamAssetRepository {
  let repository = repositories.get(instanceId);
  if (!repository) {
    repository = new MySqlTeamAssetRepository({ url: process.env.TEAM_ASSET_MYSQL_URL });
    repositories.set(instanceId, repository);
  }
  return repository;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function getTeamAssetRetrievalCache(instanceId: string): AssetRetrievalCache | undefined {
  if (process.env.TEAM_ASSET_CACHE_ENABLED !== "true") return undefined;
  const existing = caches.get(instanceId);
  if (existing) return existing;
  const redisUrl = process.env.TEAM_ASSET_CACHE_REDIS_URL?.trim();
  const cache = redisUrl
    ? new RedisAssetRetrievalCache({
      url: redisUrl,
      prefix: `${process.env.TEAM_ASSET_CACHE_PREFIX ?? "tdai:team-assets"}:${instanceId}`,
      ttlSeconds: positiveInt(process.env.TEAM_ASSET_CACHE_TTL_SECONDS, 60),
      failureThreshold: positiveInt(process.env.TEAM_ASSET_CACHE_FAILURE_THRESHOLD, 3),
      cooldownMs: positiveInt(process.env.TEAM_ASSET_CACHE_COOLDOWN_MS, 5_000),
    })
    : new MemoryAssetRetrievalCache({
      ttlMs: positiveInt(process.env.TEAM_ASSET_CACHE_TTL_SECONDS, 60) * 1_000,
      maxEntries: positiveInt(process.env.TEAM_ASSET_CACHE_MAX_ENTRIES, 1_000),
    });
  caches.set(instanceId, cache);
  return cache;
}

export async function invalidateTeamAssetCache(instanceId: string, teamId: string): Promise<void> {
  await getTeamAssetRetrievalCache(instanceId)?.invalidateTeam(teamId);
}

export function getTeamAssetCandidateProvider(
  instanceId: string,
  tenant: TenantContext,
): AssetCandidateProvider | undefined {
  if (process.env.TEAM_ASSET_MYSQL_PROJECTION_ENABLED !== "true") return undefined;
  if (!tenant.teamId || !tenant.projectId || !tenant.userId) return undefined;
  return getRepository(instanceId).bindTenant(tenant);
}

export async function enqueueTeamAssetLifecycleEvent(
  instanceId: string,
  input: AssetLifecycleOutboxInput,
): Promise<boolean> {
  if (process.env.TEAM_ASSET_MYSQL_PROJECTION_ENABLED !== "true") return false;
  if (!input.projectId) return false;
  await getRepository(instanceId).enqueueLifecycleEvent(input);
  return true;
}

export async function shutdownTeamAssetProductionRuntime(): Promise<void> {
  await Promise.all([...caches.values()].map((cache) => cache.close()));
  await Promise.all([...repositories.values()].map((repository) => repository.close()));
  caches.clear();
  repositories.clear();
}

export function resetTeamAssetProductionRuntimeForTests(): void {
  caches.clear();
  repositories.clear();
}
