import { describe, expect, it, vi } from "vitest";
import { MySqlTeamAssetRepository, type MySqlConnectionLike, type MySqlPoolLike } from "./mysql-repository.js";

function fakePool(resultRows: Record<string, unknown>[] = []): MySqlPoolLike & { execute: ReturnType<typeof vi.fn> } {
  const connection: MySqlConnectionLike = {
    execute: vi.fn(async () => [[], []]),
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(),
  };
  return {
    execute: vi.fn(async () => [resultRows, []]),
    getConnection: vi.fn(async () => connection),
    end: vi.fn(async () => undefined),
  };
}

describe("MySqlTeamAssetRepository", () => {
  it("binds every candidate query to team, project and user", async () => {
    const pool = fakePool([{ asset_id: "asset-1" }]);
    const repository = new MySqlTeamAssetRepository({ pool });
    const provider = repository.bindTenant({ teamId: "team-a", projectId: "project-a", userId: "user-a" });
    const ids = await provider.findCandidateAssetIds({
      taskId: "task-a", query: "session cache invalidation", teamId: "team-a",
      projectId: "project-a", tokenBudget: 800,
    }, 100);

    expect(ids).toEqual(["asset-1"]);
    const [sql, params] = pool.execute.mock.calls[0];
    expect(sql).toContain("member.user_id = ?");
    expect(sql).toContain("p.team_id = ?");
    expect(sql).toContain("p.project_id = ?");
    expect(params).toContain("user-a");
    expect(params).toContain("team-a");
    expect(params).toContain("project-a");
  });

  it("returns no rows when request boundaries differ from the bound tenant", async () => {
    const pool = fakePool([{ asset_id: "leaked" }]);
    const repository = new MySqlTeamAssetRepository({ pool });
    const provider = repository.bindTenant({ teamId: "team-a", projectId: "project-a", userId: "user-a" });
    const ids = await provider.findCandidateAssetIds({
      taskId: "task-a", query: "anything", teamId: "team-b",
      projectId: "project-a", tokenBudget: 800,
    }, 100);

    expect(ids).toEqual([]);
    expect(pool.execute).not.toHaveBeenCalled();
  });

  it("rolls back projection and outbox together when either write fails", async () => {
    const connection = {
      execute: vi.fn().mockResolvedValueOnce([{}, []]).mockRejectedValueOnce(new Error("outbox unavailable")),
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
    } satisfies MySqlConnectionLike;
    const pool: MySqlPoolLike = {
      execute: vi.fn(async () => [[], []]),
      getConnection: vi.fn(async () => connection),
      end: vi.fn(async () => undefined),
    };
    const repository = new MySqlTeamAssetRepository({ pool });

    await expect(repository.upsertProjectionAndEnqueue({
      teamId: "team-a", projectId: "project-a", userId: "user-a",
      assetId: "asset-a", revisionId: "revision-a", assetKind: "failure_pattern",
      name: "Invalidate session cache", searchText: "session cache invalidation",
      evidenceState: "test_validated", contentHash: "a".repeat(64),
    })).rejects.toThrow("outbox unavailable");
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.commit).not.toHaveBeenCalled();
  });
});
