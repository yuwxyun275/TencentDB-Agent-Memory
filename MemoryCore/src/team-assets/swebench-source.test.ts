import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { isTeamGeneralApplicability, repositoryApplies } from "./applicability.js";
import { TeamAssetCompiler } from "./compiler.js";
import { forEachConcurrent } from "./concurrency.js";
import { DeepSeekAssetExtractor, type AssetExtractor } from "./extractor.js";
import {
  prepareSweBenchSourceRecord,
  selectSweBenchSourceRows,
  type SweBenchSourceRow,
} from "./swebench-source.js";
import { normalizeTrajectory } from "./trajectory.js";
import { verifyExtractedAsset } from "./verifier.js";

function sourceRow(id: string, repository: string, withTest = true): SweBenchSourceRow {
  return {
    instance_id: id,
    repo: repository,
    problem_statement: `Fix ${id} without regressing the parser.`,
    patch: "diff --git a/src/parser.py b/src/parser.py\n--- a/src/parser.py\n+++ b/src/parser.py\n@@ -1 +1 @@\n-old\n+new",
    test_patch: withTest
      ? "diff --git a/tests/test_parser.py b/tests/test_parser.py\n--- a/tests/test_parser.py\n+++ b/tests/test_parser.py\n@@ -1 +1 @@\n-old test\n+new test"
      : "",
    base_commit: `base-${id}`,
    version: "1.0",
    FAIL_TO_PASS: ["tests/test_parser.py::test_regression"],
    PASS_TO_PASS: ["tests/test_parser.py::test_existing"],
  };
}

describe("SWE-bench reference source preparation", () => {
  it("selects a deterministic, repository-balanced pilot", () => {
    const rows = [
      sourceRow("a-1", "org/a"),
      sourceRow("a-2", "org/a"),
      sourceRow("a-3", "org/a"),
      sourceRow("b-1", "org/b"),
      sourceRow("b-2", "org/b"),
      sourceRow("c-1", "org/c"),
    ];
    const options = { limit: 4, seed: 20260810 };
    const first = selectSweBenchSourceRows(rows, options);
    const second = selectSweBenchSourceRows(rows, options);
    expect(first.map((row) => row.instance_id)).toEqual(second.map((row) => row.instance_id));
    const counts = first.reduce<Record<string, number>>((result, row) => {
      const repository = String(row.repo);
      result[repository] = (result[repository] ?? 0) + 1;
      return result;
    }, {});
    expect(Object.values(counts).sort()).toEqual([1, 1, 2]);
  });

  it("uses only explicit accepted reference changes as verified history", () => {
    const prepared = prepareSweBenchSourceRecord(sourceRow("a-1", "org/a"), {
      dataset: "SWE-bench/SWE-bench",
      revision: "pinned-sha",
      split: "train",
    });
    const trajectory = normalizeTrajectory(prepared);
    expect(trajectory.events.map((event) => event.eventId)).toEqual(expect.arrayContaining([
      "problem-statement",
      "reference-test-contract",
      "accepted-patch",
      "accepted-test-patch",
    ]));
    expect(trajectory.metadata).toMatchObject({
      source_type: "swebench_reference",
      source_dataset_revision: "pinned-sha",
      source_split: "train",
    });
    expect(trajectory.resolved).toBe(true);
  });

  it("allows a generalized asset across repositories without injecting the original diff", () => {
    const trajectory = normalizeTrajectory(prepareSweBenchSourceRecord(sourceRow("a-1", "org/a"), {
      dataset: "SWE-bench/SWE-bench",
      revision: "pinned-sha",
      split: "train",
    }));
    const applicability = { assetScope: "team_general" as const, repositories: ["*"] };
    const verified = verifyExtractedAsset(trajectory, {
      kind: "historical_solution",
      title: "Preserve parser compatibility",
      claim: "When changing parser output, retain a regression test for old inputs.",
      applicability,
      sourceEventIds: ["problem-statement", "accepted-patch", "accepted-test-patch"],
      testEvidence: [{ eventId: "accepted-patch", command: "pytest", passed: true }],
    });
    expect(isTeamGeneralApplicability(applicability)).toBe(true);
    expect(repositoryApplies(applicability, "another/repository")).toBe(true);
    expect(verified.historicalChange).toBeUndefined();
    expect(verified.verification.sourceOutcomeVerified).toBe(true);
    expect(verified.verification.testsVerified).toBe(false);
    expect(verified.evidenceState).toBe("source_verified");
    expect(verified.verification.warnings).toContain("claimed_test_result_not_machine_verified");
    expect(verified.verification.warnings).toContain("accepted_reference_patch_not_executable_test_verified");
  });

  it("does not create a test-contract event for empty official train fields", () => {
    const row = sourceRow("a-1", "org/a", false);
    row.FAIL_TO_PASS = "[]";
    row.PASS_TO_PASS = "[]";
    const trajectory = normalizeTrajectory(prepareSweBenchSourceRecord(row, {
      dataset: "SWE-bench/SWE-bench",
      revision: "pinned-sha",
      split: "train",
    }));
    expect(trajectory.events.some((event) => event.eventId === "reference-test-contract")).toBe(false);
    expect(trajectory.events.some((event) => event.eventId === "accepted-test-patch")).toBe(false);
  });

  it("keeps project-specific assets gated to their source repository", () => {
    const applicability = { assetScope: "project_specific" as const, repositories: ["org/a"] };
    expect(repositoryApplies(applicability, "org/a")).toBe(true);
    expect(repositoryApplies(applicability, "org/b")).toBe(false);
  });
});

describe("SWE-bench compiler provenance", () => {
  let store: SqliteMetadataStore | undefined;

  afterEach(() => store?.close());

  it("records reference patches as commit provenance rather than agent sessions", async () => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    const owner = store.createUser({ username: "owner", auth_provider: "local", external_id: "owner" });
    const team = store.createTeam({ name: "Team", owner_user_id: owner.user_id });
    const extractor: AssetExtractor = {
      extract: async () => [{
        kind: "historical_solution",
        title: "Parser regression contract",
        claim: "Keep a regression test when changing parser behavior.",
        applicability: { assetScope: "team_general", repositories: ["*"] },
        sourceEventIds: ["accepted-patch"],
      }],
    };
    const trajectory = normalizeTrajectory(prepareSweBenchSourceRecord(sourceRow("a-1", "org/a"), {
      dataset: "SWE-bench/SWE-bench",
      revision: "pinned-sha",
      split: "train",
    }));
    const result = await new TeamAssetCompiler(store, extractor).compile(trajectory, {
      teamId: team.team_id,
      ownerUserId: owner.user_id,
    });
    const asset = await store.getAssetById(result.createdAssetIds[0]);
    const sources = await store.listAssetSources(result.createdAssetIds[0]);
    expect(asset?.source_type).toBe("swebench_reference");
    expect(sources.items).toHaveLength(1);
    expect(sources.items[0].source_kind).toBe("commit");
    expect(JSON.parse(sources.items[0].metadata_json)).toMatchObject({
      source_dataset_revision: "pinned-sha",
      source_split: "train",
    });
  });
});

describe("bounded extraction concurrency", () => {
  it("runs 32 workers without processing an input twice", async () => {
    const values = Array.from({ length: 64 }, (_, index) => index);
    const seen = new Set<number>();
    let active = 0;
    let maximumActive = 0;
    await forEachConcurrent(values, 32, async (value) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      expect(seen.has(value)).toBe(false);
      seen.add(value);
      active -= 1;
    });
    expect(maximumActive).toBe(32);
    expect(seen.size).toBe(64);
  });

  it("sends 50 extractor requests to a mock OpenAI-compatible provider with 32 in flight", async () => {
    let active = 0;
    let maximumActive = 0;
    let calls = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        active += 1;
        calls += 1;
        maximumActive = Math.max(maximumActive, active);
        setTimeout(() => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            model: "mock-flash",
            choices: [{ message: { content: JSON.stringify({ assets: [] }) } }],
            usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
          }));
          active -= 1;
        }, 10);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as AddressInfo;
      const extractor = new DeepSeekAssetExtractor({
        apiKey: "mock-key",
        baseUrl: `http://127.0.0.1:${address.port}`,
        model: "mock-flash",
        attempts: 1,
      });
      const trajectories = Array.from({ length: 50 }, (_, index) => normalizeTrajectory({
        instance_id: `mock-${index}`,
        repo: "org/repo",
        problem_statement: `Issue ${index}`,
        accepted_patch: sourceRow(`mock-${index}`, "org/repo").patch,
        resolved: true,
      }));
      await forEachConcurrent(trajectories, 32, async (trajectory) => {
        await extractor.extract(trajectory);
      });
      expect(calls).toBe(50);
      expect(maximumActive).toBe(32);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
