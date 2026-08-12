import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EmbeddingService } from "../core/store/embedding.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { normalizeAssetApplicability } from "./applicability.js";
import type { AssetExtractor } from "./extractor.js";
import { buildContextPackage, minimalGateReasons, renderCodeBuddyContext } from "./context-builder.js";
import { TeamAssetCompiler } from "./compiler.js";
import { TeamAssetContextService } from "./service.js";
import { renderTeamAssetHtmlReport } from "./html-report.js";
import { resolveChatCompletionsUrl } from "./llm-reranker.js";
import { buildAssetLifecycleSummary, buildAssetReceipt, extractUsedAssetIds } from "./receipt.js";
import { renderTrajectoryEvidence } from "./extractor.js";
import { normalizeTrajectory, parseTrajectoryText } from "./trajectory.js";
import { hardGateAsset, pathMatchScore, versionCompatibilityScore } from "./scoring.js";
import { applyRerankerResult, isRerankerApproved } from "./rerank-policy.js";
import { applyRelevanceRankerResult } from "./relevance-ranker-policy.js";
import { domainMatchScore, extractTaskSignals, hasConcreteImplementationPlan } from "./task-signals.js";
import { sourcePredatesTask, sourceRequiresCommitAncestry } from "./provenance.js";
import { buildHistoricalChangeEvidence } from "./historical-change.js";
import type { AssetCandidateReranker, AssetSelectionCandidate, CodingTaskContext } from "./types.js";

describe("OpenAI-compatible provider URL", () => {
  it("accepts both a base URL and a complete chat-completions URL", () => {
    expect(resolveChatCompletionsUrl("https://api.deepseek.com/v1")).toBe(
      "https://api.deepseek.com/v1/chat/completions",
    );
    expect(resolveChatCompletionsUrl("https://api.deepseek.com/v1/chat/completions")).toBe(
      "https://api.deepseek.com/v1/chat/completions",
    );
  });
});

describe("asset applicability normalization", () => {
  it("coerces accidental scalar LLM fields into arrays", () => {
    expect(normalizeAssetApplicability({
      repositories: ["org/repo"],
      prerequisites: "cache is enabled",
      risks: "restart required",
    })).toEqual({
      scopeLevel: undefined,
      assetScope: undefined,
      teams: undefined,
      products: undefined,
      organizations: undefined,
      repositories: ["org/repo"],
      paths: undefined,
      versions: undefined,
      taskTypes: undefined,
      prerequisites: ["cache is enabled"],
      risks: ["restart required"],
    });
  });

  it("normalizes the explicit project/general asset scope", () => {
    expect(normalizeAssetApplicability({ asset_scope: "team_general", repositories: "*" })).toMatchObject({
      assetScope: "team_general",
      repositories: ["*"],
    });
  });
});

describe("time-respecting asset provenance", () => {
  const source = (createdAt?: string, repository?: string) => ({
    metadata_json: JSON.stringify({ source_created_at: createdAt, repository }),
  }) as Parameters<typeof sourcePredatesTask>[0];
  const task = (createdAt?: string) => ({ createdAt }) as CodingTaskContext;

  it("accepts only sources that strictly predate a timestamped task", () => {
    expect(sourcePredatesTask(source("2020-01-01T00:00:00Z"), task("2021-01-01T00:00:00Z"))).toBe(true);
    expect(sourcePredatesTask(source("2022-01-01T00:00:00Z"), task("2021-01-01T00:00:00Z"))).toBe(false);
    expect(sourcePredatesTask(source(), task("2021-01-01T00:00:00Z"))).toBe(false);
  });

  it("requires git ancestry only for same-repository or unknown sources", () => {
    expect(sourceRequiresCommitAncestry(source(undefined, "org/source"), {
      repository: "org/target",
    } as CodingTaskContext)).toBe(false);
    expect(sourceRequiresCommitAncestry(source(undefined, "ORG/TARGET.git"), {
      repository: "org/target",
    } as CodingTaskContext)).toBe(true);
    expect(sourceRequiresCommitAncestry(source(), {
      repository: "org/target",
    } as CodingTaskContext)).toBe(true);
  });
});

function selectionCandidate(
  id: string,
  claim: string,
  selectionScore: number,
  relevance: number,
): AssetSelectionCandidate {
  return {
    asset: { asset_id: id, name: id } as AssetSelectionCandidate["asset"],
    revision: {
      revision: 1,
      asset_kind: "historical_solution",
      claim,
      evidence_state: "source_verified",
    } as AssetSelectionCandidate["revision"],
    sources: [],
    applicability: { repositories: ["org/repo"] },
    features: {
      lexicalRelevance: relevance,
      semanticRelevance: 0,
      relevance,
      trust: 0.55,
      pathMatch: relevance >= 0.8 ? 1 : 0,
      codeGraphMatch: relevance >= 0.8 ? 1 : 0,
      actionability: relevance >= 0.8 ? 0.8 : 0,
      signalMatch: relevance >= 0.8 ? 1 : 0,
      domainMatch: relevance >= 0.8 ? 1 : 0,
      domainMatchCount: relevance >= 0.8 ? 2 : 0,
      distinctiveDomainMatchCount: relevance >= 0.8 ? 1 : 0,
      taskTypeMatch: 0,
      symptomMatch: -1,
      versionCompatibility: 0.5,
      freshness: 1,
      historicalEffect: 0.5,
      tokenCost: 20,
    },
    selectionScore,
    blockedReasons: [],
  };
}

describe("Qwen-to-semantic-judge cascade", () => {
  it("keeps low absolute Qwen scores when they are inside the relative Top-K", () => {
    const kept = selectionCandidate("kept", "Same mechanism", 25, 0.3);
    const pruned = selectionCandidate("pruned", "Different mechanism", 40, 0.4);
    applyRelevanceRankerResult([kept, pruned], [kept, pruned], {
      orderedAssetIds: ["kept"],
      scores: new Map([["kept", 0.0001]]),
      usage: { model: "qwen", inputTokens: 1, outputTokens: 0, totalTokens: 1, candidateCount: 2 },
    }, 0);

    expect(kept.blockedReasons).not.toContain("relevance_reranker_below_threshold");
    expect(kept.relevanceRankerScore).toBe(0.0001);
    expect(pruned.blockedReasons).toContain("relevance_reranker_not_top_n");
  });

  it("lets an approved semantic judgment override an uncalibrated absolute score", () => {
    const item = selectionCandidate("semantic-positive", "Preserve the base URL prefix.", 20, 0.2);
    item.retrievalPool = "cross_project_abstract";
    item.retrievalView = "cross_project_abstract";
    item.relevanceRankerScore = 0.0001;
    item.mechanismSignature = {
      trigger: "A URL is rebuilt behind a deployment prefix.",
      rootCause: "The local path drops the configured base prefix.",
      action: "Build from the prefix-preserving URL source.",
      validation: "Verify redirects retain the deployment prefix.",
    };
    applyRerankerResult([item], [item], {
      judgments: new Map([[item.asset.asset_id, {
        relevant: true,
        addsNewInformation: true,
        changesAction: true,
        confidence: 0.95,
        reason: "The history provides the same prefix-loss mechanism.",
        matchedAspects: ["base prefix loss"],
        novelAspects: ["Use the prefix-preserving URL source."],
        expectedActionChange: "Choose the URL source that retains the deployment prefix.",
        relationship: "same_mechanism",
        utilityType: "code_change",
        evidenceFact: "The historical fix preserved the configured base prefix.",
      }]]),
      usage: { model: "deepseek", inputTokens: 1, outputTokens: 1, totalTokens: 2, candidateCount: 1 },
    });

    expect(isRerankerApproved(item)).toBe(true);
    expect(minimalGateReasons(item)).not.toContain("below_absolute_score");
    expect(minimalGateReasons(item)).not.toContain("no_concrete_task_match");
  });
});

describe("team asset compiler and context selection", () => {
  let store: SqliteMetadataStore;
  let teamId: string;
  let ownerUserId: string;

  beforeEach(() => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    const owner = store.createUser({ username: "owner", auth_provider: "local", external_id: "owner" });
    ownerUserId = owner.user_id;
    teamId = store.createTeam({ name: "Team", owner_user_id: owner.user_id }).team_id;
  });

  afterEach(() => store.close());

  it("extracts repository-grounded signals without promoting generic stack-trace terms", () => {
    const signals = extractTaskSignals([
      "`pylint` removes an entry from `sys.path`.",
      "https://github.com/PyCQA/pylint/blob/abc123/pylint/__init__.py#L99",
      "ValueError should not be treated as a unique task identifier.",
    ].join("\n"));
    expect(signals.paths).toContain("pylint/__init__.py");
    expect(signals.strongTerms).toContain("sys.path");
    expect(signals.strongTerms).not.toContain("ValueError");
    expect(signals.strongTerms).not.toContain("__init__.py");
  });

  it("requires the problem's discriminative terms instead of broad repository vocabulary", () => {
    const signals = extractTaskSignals("Proxy authentication bug\nPython 3.8.12 returns HTTP status 407.");
    expect(signals.domainTerms).toEqual(expect.arrayContaining(["proxy", "auth", "407"]));
    expect(domainMatchScore(signals, "Setting a requests Session header to None does not remove it.")).toBe(0);
    expect(domainMatchScore(signals, "Preserve proxy authentication across a 407 redirect.")).toBeGreaterThanOrEqual(0.75);
  });

  it("extracts distinguishing terms from explicit exception messages", () => {
    const signals = extractTaskSignals(
      "ValueError: Length mismatch: Expected axis has 4 elements, new values have 96 elements",
    );
    expect(signals.symptomTerms).toEqual(expect.arrayContaining(["length", "mismatch", "axis", "elements"]));
  });

  it("detects when the task already supplies a concrete implementation plan", () => {
    expect(hasConcreteImplementationPlan(
      "Instead, I propose to augment the __file__ guard with an isinstance(__path__, list) check.",
    )).toBe(true);
    expect(hasConcreteImplementationPlan(
      "Patch https://example.invalid/14126 removes the special case from deconstruct().",
    )).toBe(true);
    expect(hasConcreteImplementationPlan("Migration loading fails in frozen environments.")).toBe(false);
    expect(hasConcreteImplementationPlan(
      "I'm struggling to understand how the simple lambda change in #6461 brought this about.",
    )).toBe(false);
  });

  it("detects a concrete plan after a long issue reproduction", () => {
    expect(hasConcreteImplementationPlan(
      `${"reproduction details ".repeat(200)}\nPatch https://example.invalid/14126 removes the special case.`,
    )).toBe(true);
  });

  it("slices runtime assets to actions grounded in observed symbols", () => {
    const task: CodingTaskContext = {
      taskId: "task-runtime-slice",
      teamId,
      query: "Runtime evidence for Q.deconstruct().",
      repository: "org/repo",
      paths: ["src/query_utils.py"],
      symbols: ["deconstruct"],
      contextPhase: "runtime",
      tokenBudget: 300,
      maxAssets: 1,
    };
    const candidate = selectionCandidate("asset-runtime-slice", "Handle Q expression children.", 90, 0.95);
    candidate.applicability.paths = ["src/query_utils.py"];
    candidate.playbook = {
      targetPaths: ["src/query_utils.py", "src/expressions.py"],
      targetSymbols: ["Q.deconstruct", "Q._combine"],
      steps: [
        "In Q._combine, wrap BooleanField expressions in Q.",
        "In Q.deconstruct, preserve non-tuple children as positional arguments.",
      ],
      tests: ["Run the focused Q deconstruct regression test."],
      avoid: ["Do not modify Exists.__or__."],
    };

    const context = buildContextPackage(task, [candidate], "minimal");

    expect(context.selected[0].actionDeltas).toEqual([
      "In Q.deconstruct, preserve non-tuple children as positional arguments.",
    ]);
    expect(context.markdown).toContain("In Q.deconstruct");
    expect(context.markdown).not.toContain("Q._combine");
    expect(context.markdown).not.toContain("Exists.__or__");
  });

  it("does not render a broad claim when a runtime asset only adds validation guidance", () => {
    const markdown = renderCodeBuddyContext([{
      assetId: "asset-runtime-test",
      revision: 1,
      kind: "historical_solution",
      title: "Mixed historical solution",
      claim: "Change unrelated production behavior.",
      evidenceState: "test_validated",
      sourceRefs: [],
      applicability: { repositories: ["org/repo"] },
      playbook: { tests: ["pytest tests/test_target.py"] },
      selectionScore: 90,
      estimatedTokens: 20,
      risks: [],
      actionDeltas: [],
    }]);

    expect(markdown).not.toContain("Change unrelated production behavior");
    expect(markdown).toContain("Validate: pytest tests/test_target.py");
  });

  it("renders an invariant-preserving contract for explicitly referenced history", () => {
    const markdown = renderCodeBuddyContext([{
      assetId: "asset-referenced-history",
      revision: 1,
      kind: "historical_solution",
      title: "Prior accepted fix",
      claim: "The prior fix changed the source of retained metadata.",
      evidenceState: "test_validated",
      sourceRefs: ["trajectory:repo__issue-1#accepted-patch"],
      applicability: { repositories: ["org/repo"], paths: ["src/api.py"] },
      playbook: { targetPaths: ["src/api.py"], targetSymbols: ["public_api"] },
      selectionScore: 95,
      estimatedTokens: 60,
      risks: [],
      actionDeltas: [],
      historicalContext: "The current task explicitly references this accepted historical change.",
      historicalChange: {
        sourceEventId: "accepted-patch",
        paths: ["src/api.py"],
        patchExcerpt: "File: src/api.py\n-old()\n+new()",
      },
    }]);

    expect(markdown).toContain("Regression contract:");
    expect(markdown).toContain("Preserve the prior accepted test while satisfying the current report");
    expect(markdown).toContain("ownership matrix for each output layer");
    expect(markdown).toContain("Cartesian intersection of the prior edge case and the current symptom");
    expect(markdown).toContain("replace exactly the historical edge-case role");
    expect(markdown).toContain("collapsing it to a scalar removes the competing source");
    expect(markdown).toContain("keep it empty rather than inherit from another input");
    expect(markdown).toContain("Keep the fix scoped to the originating symbol(s): public_api");
    expect(markdown).toContain("Do not change a shared downstream helper");
  });

  it("treats missing paths as unknown and versions as a soft compatibility signal", () => {
    expect(pathMatchScore([], ["src/auth/session.ts"])).toBe(0);
    expect(pathMatchScore(["src/auth/session.ts"], ["src/auth/session.ts"])).toBe(1);
    expect(pathMatchScore(["src/auth/cache.ts"], ["src/auth/session.ts"])).toBe(0.3);
    expect(pathMatchScore(["requests/__init__.py"], ["requests/sessions.py"])).toBe(0.1);
    expect(versionCompatibilityScore("2.15", ["2.x-era"])).toBe(0.9);
    expect(versionCompatibilityScore("5.4", ["7.2"])).toBe(0);
  });

  it("normalizes a SWE-agent trace and rejects invented source references", () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-1",
      repo: "org/repo",
      trajectory: [{ response: "Inspect auth", action: "pytest tests/test_auth.py", observation: "1 passed", exit_code: 0 }],
    });
    expect(trajectory.events.map((event) => event.eventId)).toEqual([
      "step-1-assistant",
      "step-1-action",
      "step-1-observation",
    ]);
  });

  it("normalizes accepted historical patches as explicit source events", () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-accepted",
      resolved: true,
      accepted_patch: [
        "diff --git a/src/cache.py b/src/cache.py",
        "--- a/src/cache.py",
        "+++ b/src/cache.py",
        "@@ -1 +1 @@",
        "-return stale",
        "+return fresh",
      ].join("\n"),
      accepted_test_patch: [
        "diff --git a/tests/test_cache.py b/tests/test_cache.py",
        "--- a/tests/test_cache.py",
        "+++ b/tests/test_cache.py",
        "@@ -1 +1 @@",
        "+assert load() == fresh",
      ].join("\n"),
    });

    expect(trajectory.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventId: "accepted-patch", toolName: "accepted_historical_patch", exitCode: 0 }),
      expect.objectContaining({ eventId: "accepted-test-patch", toolName: "accepted_historical_test_patch", exitCode: 0 }),
    ]));
    expect(trajectory.metadata).not.toHaveProperty("accepted_patch");
  });

  it("keeps exact changed lines from an accepted historical change", () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-accepted-delta",
      resolved: true,
      accepted_patch: [
        "diff --git a/src/cache.py b/src/cache.py",
        "--- a/src/cache.py",
        "+++ b/src/cache.py",
        "@@ -1 +1 @@",
        "-return stale",
        "+return fresh",
        "diff --git a/src/unrelated.py b/src/unrelated.py",
        "--- a/src/unrelated.py",
        "+++ b/src/unrelated.py",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
      accepted_test_patch: [
        "diff --git a/tests/test_cache.py b/tests/test_cache.py",
        "--- a/tests/test_cache.py",
        "+++ b/tests/test_cache.py",
        "@@ -1 +1 @@",
        "+assert load() == fresh",
      ].join("\n"),
    });
    const evidence = buildHistoricalChangeEvidence(trajectory, {
      kind: "historical_solution",
      title: "Refresh cache",
      claim: "Return the refreshed value.",
      applicability: { paths: ["src/cache.py"] },
      sourceEventIds: [],
    });

    expect(evidence?.patchExcerpt).toContain("-return stale\n+return fresh");
    expect(evidence?.patchExcerpt).not.toContain("src/unrelated.py");
    expect(evidence?.testExcerpt).toContain("+assert load() == fresh");
  });

  it("normalizes an OpenHands message trace with structured content and tool calls", () => {
    const [trajectory] = parseTrajectoryText(JSON.stringify([
      { role: "user", content: [{ type: "text", text: "Fix the cache bug." }] },
      {
        role: "assistant",
        content: [],
        tool_calls: [{ function: { name: "execute_bash", arguments: "{\"command\":\"rg cache src\"}" } }],
      },
      { role: "tool", name: "execute_bash", content: [{ type: "text", text: "src/cache.py:42" }] },
    ]));

    expect(trajectory.events).toHaveLength(3);
    expect(trajectory.events[0].content).toBe("Fix the cache bug.");
    expect(trajectory.events[1]).toMatchObject({
      role: "assistant",
      toolName: "execute_bash",
      content: "{\"name\":\"execute_bash\",\"arguments\":\"{\\\"command\\\":\\\"rg cache src\\\"}\"}",
    });
    expect(trajectory.events[2]).toMatchObject({ role: "tool", content: "src/cache.py:42" });
  });

  it("keeps final patch and validation evidence when compressing a long trajectory", () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-long",
      resolved: true,
      trajectory: [
        { response: "understand the bug" },
        ...Array.from({ length: 30 }, (_, index) => ({ observation: `large file read ${index} ${"x".repeat(500)}` })),
        { action: "pytest tests/test_fix.py", observation: "1 passed" },
        { action: "submit", observation: "diff --git a/src/fix.py b/src/fix.py\n+correct fix" },
      ],
    });

    const rendered = renderTrajectoryEvidence(trajectory, 6_000);

    expect(rendered).toContain("understand the bug");
    expect(rendered).toContain("pytest tests/test_fix.py");
    expect(rendered).toContain("1 passed");
    expect(rendered).toContain("diff --git a/src/fix.py b/src/fix.py");
    expect(rendered).toContain("intermediate events omitted");
    expect(rendered.length).toBeLessThanOrEqual(6_000);
  });

  it("promotes a resolved solution only when it cites submitted patch or validation evidence", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-resolved",
      repo: "org/repo",
      resolved: true,
      trajectory: [{ action: "submit", observation: "diff --git a/src/a.py b/src/a.py\n+fixed" }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "historical_solution",
          title: "Validated fix",
          claim: "Apply the validated condition in src/a.py.",
          applicability: { repositories: ["org/repo"], paths: ["src/a.py"] },
          playbook: {
            targetPaths: ["src/a.py"],
            steps: ["Apply the validated condition."],
            tests: ["pytest tests/test_a.py"],
          },
          sourceEventIds: ["step-1-observation"],
        }];
      },
    };

    const compiled = await new TeamAssetCompiler(store, extractor).compile(trajectory, { teamId, ownerUserId });

    expect(compiled.candidates[0].evidenceState).toBe("test_validated");
    expect(compiled.candidates[0].verification.sourceOutcomeVerified).toBe(true);
    const revision = await store.getLatestAssetRevision(compiled.createdAssetIds[0]);
    expect(JSON.parse(revision?.metadata_json ?? "{}").playbook).toMatchObject({
      targetPaths: ["src/a.py"],
      tests: ["pytest tests/test_a.py"],
    });
  });

  it("projects newly compiled assets when a production project is configured", async () => {
    const projected: Array<{ assetId: string; projectId: string; searchText: string }> = [];
    const compiler = new TeamAssetCompiler(store, {
      async extract() {
        return [{
          kind: "failure_pattern",
          title: "Cache timeout",
          claim: "Reset stale cache state before retrying.",
          applicability: { repositories: ["org/repo"] },
          sourceEventIds: ["step-1-observation"],
        }];
      },
    }, {
      async upsertProjectionAndEnqueue(input) {
        projected.push({ assetId: input.assetId, projectId: input.projectId, searchText: input.searchText });
        return "event-1";
      },
    });
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-projection",
      repo: "org/repo",
      resolved: true,
      trajectory: [{ action: "pytest tests/test_cache.py", observation: "1 passed" }],
    });

    const result = await compiler.compile(trajectory, {
      teamId,
      ownerUserId,
      projectId: "project-1",
    });

    expect(result.projectionFailures).toEqual([]);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ projectId: "project-1" });
    expect(projected[0].searchText).toContain("Reset stale cache state");
  });

  it("accepts a cited successful validation from an externally resolved trajectory without exit codes", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-external-result",
      repo: "org/repo",
      resolved: true,
      trajectory: [{ action: "python reproduce.py", observation: "expected output" }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "historical_solution",
          title: "Externally validated fix",
          claim: "Use the validated branch condition.",
          applicability: { repositories: ["org/repo"] },
          sourceEventIds: ["step-1-observation"],
          testEvidence: [{ eventId: "step-1-observation", command: "python reproduce.py", passed: true }],
        }];
      },
    };

    const compiled = await new TeamAssetCompiler(store, extractor).compile(trajectory, { teamId, ownerUserId });

    expect(compiled.candidates[0].evidenceState).toBe("test_validated");
    expect(compiled.candidates[0].verification.testsVerified).toBe(false);
    expect(compiled.candidates[0].verification.sourceOutcomeVerified).toBe(true);
  });

  it("does not promote a solution from an unresolved trajectory", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-unresolved",
      repo: "org/repo",
      resolved: false,
      trajectory: [{ response: "Changing the cache key might fix it." }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "historical_solution",
          title: "Change cache key",
          claim: "Change the cache key.",
          applicability: { repositories: ["org/repo"] },
          sourceEventIds: ["step-1-assistant"],
        }];
      },
    };
    const compiled = await new TeamAssetCompiler(store, extractor).compile(trajectory, { teamId, ownerUserId });
    const revision = store.getLatestAssetRevision(compiled.createdAssetIds[0]);

    expect(revision?.evidence_state).toBe("candidate");
    expect(compiled.candidates[0].verification.warnings).toContain("source_task_not_resolved");
  });

  it("compiles candidates, ranks the relevant asset, and emits CodeBuddy citations", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-2",
      repo: "org/repo",
      trajectory: [
        { response: "The session cache remains after auth changes." },
        { action: "pytest tests/test_session.py", observation: "1 passed", exit_code: 0 },
        { response: "The dashboard button uses the project label convention." },
      ],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [
          {
            kind: "failure_pattern",
            title: "Invalidate auth session cache",
            claim: "Clear the session cache after changing authentication state.",
            applicability: { repositories: ["org/repo"], paths: ["src/auth"], versions: ["*"] },
            sourceEventIds: ["step-1-assistant", "step-2-observation"],
            testEvidence: [{ eventId: "step-2-observation", command: "pytest tests/test_session.py", passed: true }],
          },
          {
            kind: "project_convention",
            title: "Dashboard button labels",
            claim: "Use the project label convention for dashboard buttons.",
            applicability: { repositories: ["org/repo"], paths: ["web/dashboard"], versions: ["*"] },
            sourceEventIds: ["step-3-assistant"],
          },
        ];
      },
    };
    const compiler = new TeamAssetCompiler(store, extractor);
    const compiled = await compiler.compile(trajectory, { teamId, ownerUserId });
    expect(compiled.createdAssetIds).toHaveLength(2);
    expect(store.getLatestAssetRevision(compiled.createdAssetIds[0])?.evidence_state).toBe("test_validated");

    const task = store.createTask({ team_id: teamId, creator_user_id: ownerUserId, title: "Fix stale auth cache" });
    const service = new TeamAssetContextService(store);
    const context = await service.buildForTask({
      taskId: task.task_id,
      teamId,
      query: "Fix stale session cache after authentication state changes",
      repository: "org/repo",
      paths: ["src/auth/session.ts"],
      version: "v2",
      tokenBudget: 300,
      maxAssets: 1,
    });
    expect(context.selected).toHaveLength(1);
    expect(context.selected[0].title).toBe("Invalidate auth session cache");
    expect(context.markdown).toContain(`[asset:${context.selected[0].assetId}@1]`);
    expect(extractUsedAssetIds(`Applied [asset:${context.selected[0].assetId}@1] to the cache change.`)).toEqual([
      context.selected[0].assetId,
    ]);
  });

  it("rejects an otherwise relevant asset when none of its sources existed at the task commit", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-future-source",
      repo: "org/repo",
      base_commit: "2222222222222222222222222222222222222222",
      resolved: true,
      trajectory: [{ action: "submit", observation: "diff --git a/src/auth.py b/src/auth.py\n+clear_session_cache()" }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "historical_solution",
          title: "Invalidate auth session cache",
          claim: "Clear the session cache after changing authentication state.",
          applicability: { repositories: ["org/repo"], paths: ["src/auth.py"] },
          playbook: {
            targetPaths: ["src/auth.py"],
            steps: ["Clear the session cache after the auth state changes."],
          },
          sourceEventIds: ["step-1-observation"],
        }];
      },
    };
    await new TeamAssetCompiler(store, extractor).compile(trajectory, { teamId, ownerUserId });
    const task = store.createTask({ team_id: teamId, creator_user_id: ownerUserId, title: "Fix stale auth cache" });

    const context = await new TeamAssetContextService(store, {
      canUseAssetSource: (source, currentTask) => (
        source.observed_version === currentTask.baseCommit
      ),
    }).buildForTask({
      taskId: task.task_id,
      teamId,
      query: "Fix stale session cache after authentication state changes",
      repository: "org/repo",
      paths: ["src/auth.py"],
      baseCommit: "1111111111111111111111111111111111111111",
      tokenBudget: 300,
      maxAssets: 1,
    });

    expect(context.selected).toHaveLength(0);
    expect(context.rejected).toContainEqual({
      assetId: expect.any(String),
      reasons: expect.arrayContaining(["source_not_available_at_task_commit"]),
    });
  });

  it("keeps full context while minimal context removes low-value candidates", () => {
    const task: CodingTaskContext = {
      taskId: "task-context-strategy",
      teamId,
      query: "fix authentication cache",
      repository: "org/repo",
      tokenBudget: 60,
      maxAssets: 1,
    };
    const candidates = [
      selectionCandidate("asset-relevant", "Invalidate the authentication cache.", 90, 0.95),
      selectionCandidate("asset-unrelated", "Format dashboard chart labels.", 60, 0.2),
    ];

    const minimal = buildContextPackage(task, candidates, "minimal");
    const full = buildContextPackage(task, candidates, "full");

    expect(minimal.selected.map((item) => item.assetId)).toEqual(["asset-relevant"]);
    expect(minimal.rejected).toContainEqual({
      assetId: "asset-unrelated",
      reasons: expect.arrayContaining(["insufficient_relevance", "no_concrete_task_match"]),
    });
    expect(full.selected.map((item) => item.assetId)).toEqual(["asset-relevant", "asset-unrelated"]);
  });

  it("uses Qwen order for ranked Top-K without applying the minimal confidence gate", () => {
    const task: CodingTaskContext = {
      taskId: "task-ranked-top-k",
      teamId,
      query: "fix a parser regression",
      repository: "org/repo",
      tokenBudget: 300,
      maxAssets: 2,
    };
    const first = selectionCandidate("asset-first", "Generic parser history.", 10, 0.1);
    const second = selectionCandidate("asset-second", "Another parser history.", 90, 0.9);
    const third = selectionCandidate("asset-third", "Third parser history.", 60, 0.6);
    first.relevanceRankerScore = 0.9;
    second.relevanceRankerScore = 0.2;
    third.relevanceRankerScore = 0.8;

    const context = buildContextPackage(task, [first, second, third], "ranked");

    expect(context.selected.map((item) => item.assetId)).toEqual(["asset-first", "asset-third"]);
    expect(context.rejected).toContainEqual({
      assetId: "asset-second",
      reasons: ["max_assets"],
    });
  });

  it("allows zero injection when no asset has concrete task evidence", () => {
    const task: CodingTaskContext = {
      taskId: "task-zero-context",
      teamId,
      query: "fix a parser regression",
      repository: "org/repo",
      tokenBudget: 300,
    };
    const weak = selectionCandidate("asset-generic", "Use complete code blocks when editing.", 55, 0.45);
    weak.revision.asset_kind = "workflow";
    weak.applicability = {};
    weak.features.pathMatch = 0;
    weak.features.signalMatch = 0;

    const context = buildContextPackage(task, [weak], "minimal");

    expect(context.selected).toEqual([]);
    expect(context.markdown).toBe("");
    expect(context.rejected[0].reasons).toContain("generic_agent_workflow");
  });

  it("never injects an unverified candidate into minimal context", () => {
    const task: CodingTaskContext = {
      taskId: "task-unverified",
      teamId,
      query: "fix authentication cache",
      repository: "org/repo",
      tokenBudget: 300,
    };
    const candidate = selectionCandidate("asset-unverified", "Invalidate the authentication cache.", 90, 0.95);
    candidate.revision.evidence_state = "candidate";

    const context = buildContextPackage(task, [candidate], "minimal");

    expect(context.selected).toEqual([]);
    expect(context.rejected[0].reasons).toContain("unverified_candidate_asset");
  });

  it("never injects an unverified candidate into full context", () => {
    const task: CodingTaskContext = {
      taskId: "task-unverified-full",
      teamId,
      query: "fix authentication cache",
      repository: "org/repo",
      tokenBudget: 300,
    };
    const candidate = selectionCandidate("asset-unverified-full", "Invalidate the authentication cache.", 90, 0.95);
    candidate.revision.evidence_state = "candidate";
    candidate.blockedReasons = hardGateAsset(candidate.asset, candidate.revision.evidence_state, task, candidate.applicability);

    const context = buildContextPackage(task, [candidate], "full");

    expect(context.selected).toEqual([]);
    expect(context.rejected[0].reasons).toContain("unverified_candidate_asset");
  });

  it("never injects an explicitly version-incompatible asset into minimal context", () => {
    const task: CodingTaskContext = {
      taskId: "task-new-version",
      teamId,
      query: "fix keep_attrs scalar regression",
      repository: "org/repo",
      version: "2022.03",
      tokenBudget: 300,
    };
    const candidate = selectionCandidate(
      "asset-old-version",
      "Add the keep_attrs parameter and pass it to apply_ufunc.",
      90,
      0.95,
    );
    candidate.applicability.versions = ["0.15.1", "0.16.0"];
    candidate.features.versionCompatibility = versionCompatibilityScore(
      task.version,
      candidate.applicability.versions,
    );

    const context = buildContextPackage(task, [candidate], "minimal");

    expect(context.selected).toEqual([]);
    expect(context.rejected[0].reasons).toContain("version_incompatible_asset");
  });

  it("allows a concrete cross-version test strategy to remain eligible", () => {
    const task: CodingTaskContext = {
      taskId: "task-cross-version-test",
      teamId,
      query: "skipped unittest tearDown executes with --pdb",
      repository: "org/repo",
      version: "5.4.2",
      tokenBudget: 300,
    };
    const candidate = selectionCandidate(
      "asset-regression-test",
      "Add a --pdb regression test asserting tearDown is not called for a skipped unittest class.",
      90,
      0.95,
    );
    candidate.revision.asset_kind = "test_strategy";
    candidate.applicability.versions = ["7.1.2"];
    candidate.features.versionCompatibility = 0;

    const context = buildContextPackage(task, [candidate], "minimal");

    expect(context.selected.map((item) => item.assetId)).toEqual(["asset-regression-test"]);
  });

  it("never injects a solution for a different explicit failure symptom", () => {
    const task: CodingTaskContext = {
      taskId: "task-index-mismatch",
      teamId,
      query: "ValueError: Length mismatch: Expected axis has 4 elements",
      repository: "org/repo",
      tokenBudget: 300,
    };
    const candidate = selectionCandidate(
      "asset-dtype-fix",
      "Preserve DataFrame dtypes by applying astype to retained columns.",
      90,
      0.95,
    );
    candidate.features.symptomMatch = 0.5;

    const context = buildContextPackage(task, [candidate], "minimal");

    expect(context.selected).toEqual([]);
    expect(context.rejected[0].reasons).toContain("symptom_mismatch");
  });

  it("does not inject a relevant asset that only repeats the task statement", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-redundant",
      repo: "org/repo",
      resolved: true,
      trajectory: [{ response: "Clear the session cache after authentication changes." }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "historical_solution",
          title: "Clear auth cache",
          claim: "Clear the session cache after authentication changes.",
          applicability: { repositories: ["org/repo"], paths: ["src/auth/session.ts"] },
          sourceEventIds: ["step-1-assistant"],
        }];
      },
    };
    await new TeamAssetCompiler(store, extractor).compile(trajectory, { teamId, ownerUserId });
    const task = store.createTask({ team_id: teamId, creator_user_id: ownerUserId, title: "Fix auth cache" });
    const reranker: AssetCandidateReranker = {
      async rerank(_task, candidates) {
        return {
          judgments: new Map(candidates.map((candidate) => [candidate.asset.asset_id, {
            relevant: true,
            addsNewInformation: false,
            changesAction: false,
            confidence: 0.96,
            reason: "The asset restates the requested fix.",
            matchedAspects: ["session cache", "authentication"],
            novelAspects: [],
          }])),
          usage: { model: "test", inputTokens: 10, outputTokens: 5, totalTokens: 15, candidateCount: candidates.length },
        };
      },
    };
    const context = await new TeamAssetContextService(store, { reranker }).buildForTask({
      taskId: task.task_id,
      teamId,
      query: "Clear the session cache after authentication changes.",
      repository: "org/repo",
      paths: ["src/auth/session.ts"],
      tokenBudget: 300,
      maxAssets: 1,
    });

    expect(context.selected).toEqual([]);
    expect(context.markdown).toBe("");
    expect(context.rejected[0].reasons).toContain("no_marginal_information_gain");
    expect(context.selectionFunnel).toMatchObject({
      rerankerShortlisted: 1,
      rerankerJudged: 1,
      rerankerRelevant: 1,
      rerankerActionable: 0,
      selected: 0,
    });
  });

  it("rejects same-component history unless it shares the task's mechanism", () => {
    const candidate = selectionCandidate(
      "asset-nearby-component",
      "Change an adjacent cache implementation.",
      80,
      0.9,
    );
    applyRerankerResult([candidate], [candidate], {
      judgments: new Map([[candidate.asset.asset_id, {
        relevant: true,
        addsNewInformation: true,
        changesAction: true,
        confidence: 0.95,
        reason: "Nearby component, different invalidation mechanism.",
        matchedAspects: ["cache"],
        novelAspects: ["Use a different invalidation hook."],
        expectedActionChange: "Edit the adjacent cache hook.",
        relationship: "same_component",
        utilityType: "code_change",
      }]]),
      usage: { model: "test", inputTokens: 1, outputTokens: 1, totalTokens: 2, candidateCount: 1 },
    });

    expect(isRerankerApproved(candidate)).toBe(false);
    expect(candidate.blockedReasons).toContain("semantic_relationship_too_weak");
  });

  it("accepts source-grounded history that shares the task's mechanism and changes a test action", () => {
    const candidate = selectionCandidate(
      "asset-same-mechanism",
      "Use the cache generation in the focused regression test.",
      80,
      0.9,
    );
    applyRerankerResult([candidate], [candidate], {
      judgments: new Map([[candidate.asset.asset_id, {
        relevant: true,
        addsNewInformation: true,
        changesAction: true,
        confidence: 0.93,
        reason: "The same generation check prevents stale cache reuse.",
        matchedAspects: ["cache generation"],
        novelAspects: ["Assert the generation changes after authentication rotation."],
        expectedActionChange: "Add a focused cache-generation assertion.",
        relationship: "same_mechanism",
        utilityType: "test_choice",
        evidenceFact: "The historical regression test asserts a changed cache generation.",
      }]]),
      usage: { model: "test", inputTokens: 1, outputTokens: 1, totalTokens: 2, candidateCount: 1 },
    });

    expect(isRerankerApproved(candidate)).toBe(true);
    expect(candidate.blockedReasons).toEqual([]);
  });

  it("accepts an actionable reranker decision at the documented 0.8 boundary", () => {
    const candidate = selectionCandidate("asset-boundary", "Use the focused regression test.", 70, 0.8);
    applyRerankerResult([candidate], [candidate], {
      judgments: new Map([[candidate.asset.asset_id, {
        relevant: true,
        addsNewInformation: true,
        changesAction: true,
        confidence: 0.8,
        reason: "The same mechanism changes the regression test choice.",
        matchedAspects: ["unittest skip"],
        novelAspects: ["Cover class-level and method-level skip cases."],
        expectedActionChange: "Add both focused regression cases.",
        relationship: "same_mechanism",
        utilityType: "test_choice",
        evidenceFact: "The historical regression covered both skip levels.",
      }]]),
      usage: { model: "test", inputTokens: 0, outputTokens: 0, totalTokens: 0, candidateCount: 1 },
    });

    expect(isRerankerApproved(candidate)).toBe(true);
    expect(candidate.blockedReasons).toEqual([]);
  });

  it("does not inject source-only code knowledge that merely shares a broad topic", () => {
    const task: CodingTaskContext = {
      taskId: "task-code-knowledge",
      teamId,
      query: "tearDown runs for a skipped unittest under pdb",
      repository: "org/repo",
      tokenBudget: 300,
    };
    const candidate = selectionCandidate(
      "asset-nearby-hook",
      "KeyboardInterrupt handling differs when pdb is enabled.",
      70,
      0.9,
    );
    candidate.revision.asset_kind = "code_knowledge";
    candidate.features.pathMatch = 0;
    candidate.features.signalMatch = 0;

    const context = buildContextPackage(task, [candidate], "minimal");

    expect(context.selected).toEqual([]);
    expect(context.rejected[0].reasons).toContain("code_knowledge_not_grounded_in_target");
  });

  it("embeds unchanged asset documents once across multiple task queries", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-cache",
      repo: "org/repo",
      trajectory: [{ response: "Clear the session cache after rotating credentials." }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "failure_pattern",
          title: "Clear session cache",
          claim: "Clear the session cache after rotating credentials.",
          applicability: { repositories: ["org/repo"] },
          sourceEventIds: ["step-1-assistant"],
        }];
      },
    };
    await new TeamAssetCompiler(store, extractor).compile(trajectory, { teamId, ownerUserId });
    let documentBatchCalls = 0;
    const embedding: EmbeddingService = {
      async embed() { return new Float32Array([1, 0]); },
      async embedBatch(texts) {
        documentBatchCalls += 1;
        return texts.map(() => new Float32Array([1, 0]));
      },
      getDimensions() { return 2; },
      getProviderInfo() { return { provider: "test", model: "fixed" }; },
      isReady() { return true; },
      startWarmup() {},
    };
    const service = new TeamAssetContextService(store, { embedding });
    for (const taskId of ["task-cache-1", "task-cache-2"]) {
      await service.buildForTask({
        taskId,
        teamId,
        query: "credentials session cache",
        repository: "org/repo",
        tokenBudget: 200,
      });
    }
    expect(documentBatchCalls).toBe(1);
  });

  it("counts repeated lifecycle events once per asset", async () => {
    const trajectory = normalizeTrajectory({
      instance_id: "repo__issue-receipt",
      repo: "org/repo",
      trajectory: [{ response: "Always clear the authentication cache after rotating credentials." }],
    });
    const extractor: AssetExtractor = {
      async extract() {
        return [{
          kind: "project_convention",
          title: "Clear auth cache",
          claim: "Clear the authentication cache after rotating credentials.",
          applicability: { repositories: ["org/repo"] },
          sourceEventIds: ["step-1-assistant"],
        }];
      },
    };
    const compiler = new TeamAssetCompiler(store, extractor);
    const [assetId] = (await compiler.compile(trajectory, { teamId, ownerUserId })).createdAssetIds;
    const task = store.createTask({ team_id: teamId, creator_user_id: ownerUserId, title: "Rotate credentials" });

    for (let index = 0; index < 2; index += 1) {
      store.appendAssetEvent({ asset_id: assetId, task_id: task.task_id, event_type: "recalled", actor_id: "test" });
      store.appendAssetEvent({ asset_id: assetId, task_id: task.task_id, event_type: "selected", actor_id: "test" });
    }

    const receipt = await buildAssetReceipt(store, task.task_id);
    expect(receipt.summary.recalled).toBe(1);
    expect(receipt.summary.selected).toBe(1);
    expect(receipt.assets).toHaveLength(1);

    const otherTask = store.createTask({ team_id: teamId, creator_user_id: ownerUserId, title: "Other task" });
    store.appendAssetEvent({ asset_id: assetId, task_id: otherTask.task_id, event_type: "contributed", actor_id: "test", trace_id: "run-other" });
    const invalidSummary = await buildAssetLifecycleSummary(store);
    expect(invalidSummary.contributed).toBe(0);
    store.appendAssetEvent({ asset_id: assetId, task_id: otherTask.task_id, event_type: "used", actor_id: "test", trace_id: "run-other" });
    store.appendAssetEvent({ asset_id: assetId, task_id: otherTask.task_id, event_type: "validated", actor_id: "test", trace_id: "run-other" });
    const globalSummary = await buildAssetLifecycleSummary(store);
    expect(globalSummary.recalled).toBe(1);
    expect(globalSummary.contributed).toBe(1);
    const filteredSummary = await buildAssetLifecycleSummary(store, [task.task_id]);
    expect(filteredSummary.recalled).toBe(1);
    expect(filteredSummary.contributed).toBe(0);
    const tracedReceipt = await buildAssetReceipt(store, otherTask.task_id, "run-other");
    expect(tracedReceipt.summary.used).toBe(1);
    expect(tracedReceipt.summary.validated).toBe(1);
    expect(tracedReceipt.summary.contributed).toBe(1);
    const globalReport = renderTeamAssetHtmlReport([], undefined, globalSummary);
    expect(globalReport).toContain("资产使用漏斗：全部评测任务");
    expect(globalReport).toContain("<b>1</b><span>已证明贡献资产</span>");
  });
});
