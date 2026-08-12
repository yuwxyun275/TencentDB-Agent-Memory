import { describe, expect, it } from "vitest";
import {
  buildRuntimeRetrievalQuery,
  createRuntimeHookState,
  extractRuntimeEvidence,
  mergeRuntimeEvidence,
  runtimeEvidenceFingerprint,
  shouldAttemptRuntimeRetrieval,
} from "./runtime-hook-core.js";

describe("runtime asset hook evidence", () => {
  it("grounds retrieval in repository paths and diagnostic signals", () => {
    const cwd = "/tmp/work/repo";
    const evidence = extractRuntimeEvidence({
      tool_name: "Grep",
      tool_input: { pattern: "combine_by_coords", path: "/tmp/work/repo/xarray" },
      tool_response: "xarray/core/combine.py:643:def combine_by_coords(data_objects):",
    }, cwd);

    expect(evidence.paths).toContain("xarray/core/combine.py");
    expect(evidence.symbols).toContain("combine_by_coords");
    expect(evidence.strength).toBe(2);
    expect(evidence.phase).toBe("localization");
  });

  it("does not spend retrieval attempts on weak glob output", () => {
    const evidence = extractRuntimeEvidence({
      tool_name: "Glob",
      tool_response: ["src/a.py", "src/b.py"],
    }, "/tmp/work/repo");
    const state = mergeRuntimeEvidence(createRuntimeHookState("task-1"), evidence);
    expect(shouldAttemptRuntimeRetrieval(state, evidence, 2)).toBe(false);
  });

  it("attempts once per materially different runtime observation", () => {
    const evidence = extractRuntimeEvidence({
      tool_name: "Read",
      tool_input: { file_path: "/tmp/work/repo/src/cache.py" },
      tool_response: "class SessionCache:\n    pass",
    }, "/tmp/work/repo");
    let state = mergeRuntimeEvidence(createRuntimeHookState("task-1"), evidence);
    expect(shouldAttemptRuntimeRetrieval(state, evidence, 2)).toBe(true);
    state = {
      ...state,
      retrievalAttempts: 1,
      attemptedPhases: ["localization"],
      lastAttemptFingerprint: runtimeEvidenceFingerprint(state),
    };
    expect(shouldAttemptRuntimeRetrieval(state, evidence, 2)).toBe(false);

    const next = extractRuntimeEvidence({
      tool_name: "Bash",
      tool_input: { command: "pytest tests/test_cache.py" },
      tool_response: "FAILED tests/test_cache.py - AssertionError: stale value",
    }, "/tmp/work/repo");
    state = mergeRuntimeEvidence(state, next);
    expect(shouldAttemptRuntimeRetrieval(state, next, 2)).toBe(true);
    expect(next.phase).toBe("diagnostic");
  });

  it("reserves the second attempt for diagnostics instead of another source scan", () => {
    const first = extractRuntimeEvidence({
      tool_name: "Read",
      tool_input: { file_path: "/tmp/work/repo/src/cache.py" },
      tool_response: "class SessionCache:\n    pass",
    }, "/tmp/work/repo");
    let state = mergeRuntimeEvidence(createRuntimeHookState("task-1"), first);
    state = {
      ...state,
      retrievalAttempts: 1,
      attemptedPhases: ["localization"],
      lastAttemptFingerprint: runtimeEvidenceFingerprint(state),
    };
    const secondRead = extractRuntimeEvidence({
      tool_name: "Read",
      tool_input: { file_path: "/tmp/work/repo/src/session.py" },
      tool_response: "def invalidate_session():\n    pass",
    }, "/tmp/work/repo");
    state = mergeRuntimeEvidence(state, secondRead);
    expect(shouldAttemptRuntimeRetrieval(state, secondRead, 2)).toBe(false);
  });

  it("does not treat exception names in source code as observed failures", () => {
    const evidence = extractRuntimeEvidence({
      tool_name: "Read",
      tool_input: { file_path: "/tmp/work/repo/src/cache.py" },
      tool_response: "class CacheError(Exception):\n    pass",
    }, "/tmp/work/repo");
    expect(evidence.errors).toEqual([]);
    expect(evidence.excerpts).toEqual([]);
    expect(evidence.phase).toBe("localization");
  });

  it("puts runtime evidence before the original issue", () => {
    const state = {
      ...createRuntimeHookState("task-1"),
      observedPaths: ["src/cache.py"],
      observedErrors: ["AssertionError"],
    };
    const query = buildRuntimeRetrievalQuery("Fix stale sessions", state);
    expect(query.indexOf("src/cache.py")).toBeLessThan(query.indexOf("Fix stale sessions"));
  });
});
