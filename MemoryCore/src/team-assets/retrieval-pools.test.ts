import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { buildContextPackage } from "./context-builder.js";
import { QwenAssetRelevanceRanker, resolveRerankUrl } from "./qwen-reranker.js";
import { TeamAssetRetriever } from "./retriever.js";
import { reciprocalRankFusion } from "./rrf.js";
import type { AssetSelectionCandidate, AssetScopeLevel, AssetApplicability } from "./types.js";

describe("reciprocal rank fusion", () => {
  it("combines ranks without assuming BM25 and embedding scores share a scale", () => {
    const fused = reciprocalRankFusion([
      [{ id: "a", score: 100 }, { id: "b", score: 10 }],
      [{ id: "b", score: 0.9 }, { id: "a", score: 0.8 }],
    ], { k: 60 });
    expect(fused.get("a")).toBeCloseTo(1 / 61 + 1 / 62);
    expect(fused.get("b")).toBeCloseTo(1 / 61 + 1 / 62);
  });
});

describe("three-pool asset retrieval", () => {
  let store: SqliteMetadataStore;
  let teamId: string;
  let ownerUserId: string;

  beforeEach(() => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    const owner = store.createUser({ username: "owner-pools", auth_provider: "local", external_id: "owner-pools" });
    ownerUserId = owner.user_id;
    teamId = store.createTeam({ name: "Pool Team", owner_user_id: owner.user_id }).team_id;
  });

  afterEach(() => store.close());

  function addAsset(input: {
    id: string;
    name: string;
    claim: string;
    applicability: AssetApplicability;
    scope: AssetScopeLevel;
    mechanism?: Record<string, string>;
    evidenceState?: "source_verified" | "test_validated" | "reviewed";
  }): void {
    store.createAsset({
      asset_id: input.id,
      team_id: teamId,
      asset_type: "chat_memory",
      name: input.name,
      description: input.claim,
      owner_user_id: ownerUserId,
      source_type: "test",
      source_ref: `trajectory:${input.id}`,
      visibility: "team",
      status: "active",
      metadata_json: "{}",
    });
    store.addAssetSource({
      asset_id: input.id,
      source_kind: "session",
      source_uri: `trajectory:${input.id}`,
      content_hash: `source-${input.id}`,
      metadata_json: "{}",
    });
    store.createAssetRevision({
      asset_id: input.id,
      asset_kind: "failure_pattern",
      claim: input.claim,
      applicability_json: JSON.stringify({ ...input.applicability, scopeLevel: input.scope }),
      evidence_summary: "Verified by the source trajectory.",
      extraction_score_json: "{}",
      evidence_state: input.evidenceState ?? "source_verified",
      content_hash: `revision-${input.id}`,
      created_by: "test",
      metadata_json: JSON.stringify({
        playbook: { steps: [input.claim], tests: ["Run the focused cache invalidation test."] },
        mechanismSignature: input.mechanism,
      }),
    });
  }

  it("uses detail for the current project, approved shared assets, and abstract-only cross-project views", async () => {
    addAsset({
      id: "asset-current",
      name: "Current cache rule",
      claim: "Invalidate the authentication cache in src/current_cache.ts after credential rotation.",
      applicability: { repositories: ["org/current"], paths: ["src/current_cache.ts"] },
      scope: "project",
    });
    addAsset({
      id: "asset-shared",
      name: "Shared cache validation",
      claim: "After credential rotation, validate that stale authentication cache entries cannot be reused.",
      applicability: { repositories: ["*"] },
      scope: "team",
      evidenceState: "reviewed",
    });
    addAsset({
      id: "asset-cross",
      name: "Other repository cache bug",
      claim: "Change src/other_repo_secret_cache.py and OtherProjectCache.reset().",
      applicability: { repositories: ["org/other"], paths: ["src/other_repo_secret_cache.py"] },
      scope: "project",
      mechanism: {
        family: "cache_lifecycle",
        trigger: "Credentials rotate while a previously authenticated cache entry remains reusable.",
        rootCause: "The cache lifetime outlives the credential generation that authorized the entry.",
        action: "Bind cache validity to credential generation and invalidate entries when that generation changes.",
        validation: "Rotate credentials and assert that an entry created under the previous generation is rejected.",
      },
    });

    const candidates = await new TeamAssetRetriever(store).retrieve({
      taskId: "task-pools",
      teamId,
      repository: "org/current",
      query: "Fix stale authentication cache reuse after credential rotation",
      tokenBudget: 1_200,
      maxAssets: 6,
    });

    expect(candidates.map((candidate) => candidate.retrievalPool)).toEqual(expect.arrayContaining([
      "current_project",
      "approved_shared",
      "cross_project_abstract",
    ]));
    const cross = candidates.find((candidate) => candidate.asset.asset_id === "asset-cross");
    expect(cross?.searchText).toContain("credential generation");
    expect(cross?.searchText).not.toContain("other_repo_secret_cache.py");
    expect(cross?.applicability.paths).toBeUndefined();
    expect(cross?.blockedReasons).not.toContain("repository_mismatch");

    if (!cross) throw new Error("cross-project candidate missing");
    cross.relevanceRankerScore = 0.9;
    cross.selectionScore = 90;
    cross.features.relevance = 0.9;
    cross.features.domainMatchCount = 2;
    cross.features.signalMatch = 0.8;
    cross.blockedReasons = [];
    const context = buildContextPackage({
      taskId: "task-cross-context",
      teamId,
      repository: "org/current",
      query: "Fix stale authentication cache reuse after credential rotation",
      tokenBudget: 1_200,
      maxAssets: 1,
    }, [cross], "minimal");
    expect(context.markdown).toContain("Cross-project mechanism candidate");
    expect(context.markdown).toContain("credential generation");
    expect(context.markdown).not.toContain("other_repo_secret_cache.py");
    expect(context.markdown).not.toContain("OtherProjectCache");
  });

  it("can retain every current-project asset for the repository-dump control", async () => {
    for (let index = 0; index < 5; index += 1) {
      addAsset({
        id: `asset-current-${index}`,
        name: `Current cache history ${index}`,
        claim: `Historical cache invalidation mechanism ${index} for credential rotation.`,
        applicability: { repositories: ["org/current"] },
        scope: "project",
      });
    }
    addAsset({
      id: "asset-other-project",
      name: "Other repository cache history",
      claim: "Historical cache invalidation mechanism from another repository.",
      applicability: { repositories: ["org/other"] },
      scope: "project",
      mechanism: {
        family: "cache_lifecycle",
        trigger: "Credentials rotate while a cache remains live.",
        rootCause: "Cache lifetime outlives credential generation.",
        action: "Invalidate the cache when credentials rotate.",
        validation: "Verify old cache entries are rejected.",
      },
    });

    const task = {
      taskId: "task-repository-full",
      teamId,
      repository: "org/current",
      query: "Fix credential cache invalidation",
      tokenBudget: 1_200,
      maxAssets: 6,
    };
    const ordinary = await new TeamAssetRetriever(store, { poolSize: 2 }).retrieve(task);
    const repositoryFull = await new TeamAssetRetriever(store, {
      poolSize: 2,
      includeAllCurrentProject: true,
    }).retrieve(task);

    expect(ordinary.filter((item) => item.retrievalPool === "current_project")).toHaveLength(2);
    expect(repositoryFull.filter((item) => item.retrievalPool === "current_project")).toHaveLength(5);
  });
});

describe("Qwen relevance reranker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the provider rerank endpoint and preserves provider ordering", async () => {
    expect(resolveRerankUrl("https://api.siliconflow.cn/v1")).toBe("https://api.siliconflow.cn/v1/rerank");
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { documents: string[]; top_n: number };
      expect(body.top_n).toBe(2);
      expect(body.documents[0]).toContain("abstract mechanism only");
      expect(body.documents[0]).not.toContain("source repository secret");
      return new Response(JSON.stringify({
        model: "Qwen/Qwen3-Reranker-8B",
        results: [
          { index: 1, relevance_score: 0.91 },
          { index: 0, relevance_score: 0.72 },
        ],
        usage: { prompt_tokens: 42, total_tokens: 42 },
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const base = (id: string, searchText: string): AssetSelectionCandidate => ({
      asset: { asset_id: id, name: id } as AssetSelectionCandidate["asset"],
      revision: {
        asset_kind: "failure_pattern",
        claim: "source repository secret",
        evidence_state: "source_verified",
      } as AssetSelectionCandidate["revision"],
      sources: [],
      applicability: {},
      searchText,
      features: {} as AssetSelectionCandidate["features"],
      selectionScore: 50,
      blockedReasons: [],
    });
    const candidates = [base("a", "abstract mechanism only"), base("b", "focused validation")];
    const result = await new QwenAssetRelevanceRanker({
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "test-key",
    }).rank({ taskId: "t", teamId: "team", query: "cache bug", tokenBudget: 1_200 }, candidates, 2);
    expect(result.orderedAssetIds).toEqual(["b", "a"]);
    expect(result.scores.get("b")).toBe(0.91);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
