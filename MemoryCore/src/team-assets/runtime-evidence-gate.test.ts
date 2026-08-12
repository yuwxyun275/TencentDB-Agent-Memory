import { describe, expect, it } from "vitest";
import { runtimeEvidenceGate, runtimeMinimalGateReasons } from "./runtime-evidence-gate.js";
import type { AssetSelectionCandidate, CodingTaskContext } from "./types.js";

function candidate(overrides: {
  kind?: AssetSelectionCandidate["revision"]["asset_kind"];
  evidence?: AssetSelectionCandidate["revision"]["evidence_state"];
  pathMatch?: number;
  signalMatch?: number;
  distinctive?: number;
  paths?: string[];
  versionCompatibility?: number;
  symptomMatch?: number;
} = {}): AssetSelectionCandidate {
  return {
    asset: { name: "Clear the session cache" } as AssetSelectionCandidate["asset"],
    revision: {
      asset_kind: overrides.kind ?? "historical_solution",
      evidence_state: overrides.evidence ?? "source_verified",
      claim: "Clear the session cache after authentication changes.",
    } as AssetSelectionCandidate["revision"],
    sources: [],
    applicability: { paths: overrides.paths ?? ["src/auth/session.ts"] },
    features: {
      lexicalRelevance: 1,
      semanticRelevance: 0,
      relevance: 1,
      trust: 1,
      pathMatch: overrides.pathMatch ?? 1,
      codeGraphMatch: 1,
      actionability: 1,
      signalMatch: overrides.signalMatch ?? 0,
      domainMatch: 0,
      domainMatchCount: 0,
      distinctiveDomainMatchCount: overrides.distinctive ?? 0,
      taskTypeMatch: 1,
      symptomMatch: overrides.symptomMatch ?? -1,
      versionCompatibility: overrides.versionCompatibility ?? 1,
      freshness: 1,
      historicalEffect: 0.5,
      tokenCost: 100,
    },
    selectionScore: 90,
    blockedReasons: [],
  };
}

const task = {
  query: "Authentication changes leave a stale session cache.",
  paths: ["src/auth/session.ts"],
} as CodingTaskContext;

describe("runtimeEvidenceGate", () => {
  it("rejects same-file historical solutions with a different mechanism", () => {
    expect(runtimeEvidenceGate(candidate(), task)).toEqual([
      "runtime_mechanism_not_observed",
      "runtime_solution_not_test_validated",
    ]);
  });

  it("accepts a tested solution grounded by an observed symbol", () => {
    expect(runtimeEvidenceGate(candidate({ evidence: "test_validated", signalMatch: 0.2 }), task)).toEqual([]);
  });

  it("accepts tested history explicitly referenced by the current issue", () => {
    const historical = candidate({ evidence: "test_validated", signalMatch: 0 });
    historical.asset.source_ref = "trajectory:org__repo-6461";
    const regression = {
      ...task,
      query: "The change in #6461 caused this regression; the current fix is unclear.",
    } as CodingTaskContext;

    expect(runtimeEvidenceGate(historical, regression)).toEqual([]);
  });

  it("does not use a generic matching exception as mechanism evidence", () => {
    expect(runtimeEvidenceGate(candidate({ evidence: "test_validated", symptomMatch: 1 }), task))
      .toContain("runtime_mechanism_not_observed");
  });

  it("does not inject a direct solution when the task already prescribes the patch", () => {
    const prescribed = {
      ...task,
      query: "Patch https://example.invalid/1 removes the special case from deconstruct().",
    } as CodingTaskContext;

    expect(runtimeEvidenceGate(candidate({ evidence: "test_validated", signalMatch: 0.2 }), prescribed))
      .toContain("runtime_task_already_prescribes_fix");
  });

  it("rejects a historical action explicitly excluded by the current task", () => {
    const constrained = {
      ...task,
      query: "I am not asking to allow namespace packages for app migrations.",
    } as CodingTaskContext;
    const historical = candidate({ evidence: "test_validated", signalMatch: 0.2 });
    historical.asset.name = "Allow namespace packages for app migrations";
    historical.revision.claim = "Allow namespace packages for app migrations.";

    expect(runtimeEvidenceGate(historical, constrained))
      .toContain("runtime_conflicts_with_task_constraint");
  });

  it("accepts one exact observed path from a multi-file asset", () => {
    const multiFile = candidate({
      evidence: "test_validated",
      signalMatch: 0.2,
      pathMatch: 1 / 3,
      paths: ["src/auth/session.ts", "src/auth/cache.ts", "tests/auth.test.ts"],
    });

    expect(runtimeEvidenceGate(multiFile, task)).toEqual([]);
  });

  it("does not treat a partial path score as an exact observed path", () => {
    const nearby = candidate({
      evidence: "test_validated",
      signalMatch: 0.2,
      pathMatch: 0.3,
      paths: ["src/auth/cache.ts"],
    });

    expect(runtimeEvidenceGate(nearby, task)).toContain("runtime_path_not_observed");
  });

  it("allows a source-grounded project convention only with runtime mechanism evidence", () => {
    expect(runtimeEvidenceGate(candidate({ kind: "project_convention", signalMatch: 0.2 }), task)).toEqual([]);
  });

  it("rejects non-actionable runtime asset kinds", () => {
    expect(runtimeEvidenceGate(candidate({ kind: "workflow", evidence: "test_validated", signalMatch: 1 }), task))
      .toContain("runtime_asset_kind_not_actionable");
  });

  it("allows an ancestor-grounded exact-path asset to cross release labels", () => {
    const historical = candidate({
      evidence: "test_validated",
      signalMatch: 0.2,
      versionCompatibility: 0,
    });

    expect(runtimeMinimalGateReasons(historical, task)).not.toContain("version_incompatible_asset");
  });
});
