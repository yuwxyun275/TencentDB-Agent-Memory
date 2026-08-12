import { describe, expect, it } from "vitest";
import type { AssetContextItem } from "./types.js";
import { inferObservedAssetActions } from "./usage-attribution.js";

const asset: AssetContextItem = {
  assetId: "asset-test-strategy",
  revision: 1,
  kind: "test_strategy",
  title: "Skipped unittest PDB regression",
  claim: "Add a unittest skip test under PDB and assert that tearDown called is absent.",
  evidenceState: "source_verified",
  sourceRefs: ["trajectory:history#step-1"],
  applicability: { paths: ["testing/test_debugging.py"] },
  selectionScore: 80,
  estimatedTokens: 30,
  risks: [],
  novelAspects: ["unittest skip PDB tearDown called"],
  expectedActionChange: "Add the focused regression in testing/test_debugging.py.",
};

const historicalAsset: AssetContextItem = {
  ...asset,
  assetId: "asset-historical-solution",
  kind: "historical_solution",
  regressionIntersection: {
    currentCall: "xr.where(True, ds.air, ds.air, keep_attrs=True)",
    priorCall: "xr.where(cond, 1, 0, keep_attrs=True)",
    variants: [{
      argumentPosition: 2,
      call: "xr.where(True, 1, ds.air, keep_attrs=True)",
    }],
  },
};

describe("inferObservedAssetActions", () => {
  it("attributes an exact test path and content fingerprint", () => {
    const patch = [
      "diff --git a/testing/test_debugging.py b/testing/test_debugging.py",
      "--- a/testing/test_debugging.py",
      "+++ b/testing/test_debugging.py",
      "+def test_pdb_unittest_skip():",
      "+    assert 'tearDown called' not in output",
    ].join("\n");
    const [result] = inferObservedAssetActions([asset], patch);
    expect(result.assetId).toBe(asset.assetId);
    expect(result.attributionMethod).toBe("observed_action_match");
    expect(result.matchedTerms).toEqual(expect.arrayContaining(["unittest", "teardown", "called"]));
  });

  it("does not equate selection or a path-only change with use", () => {
    const unrelatedPatch = [
      "diff --git a/testing/test_debugging.py b/testing/test_debugging.py",
      "--- a/testing/test_debugging.py",
      "+++ b/testing/test_debugging.py",
      "+def test_other_behavior():",
      "+    assert result == 1",
    ].join("\n");
    expect(inferObservedAssetActions([asset], unrelatedPatch)).toEqual([]);
    expect(inferObservedAssetActions([asset], "")).toEqual([]);
  });

  it("attributes a historical asset only when its regression intersection appears in a test", () => {
    const adoptedPatch = [
      "diff --git a/xarray/tests/test_computation.py b/xarray/tests/test_computation.py",
      "--- a/xarray/tests/test_computation.py",
      "+++ b/xarray/tests/test_computation.py",
      "+def test_where_scalar_x_keeps_output_attrs():",
      "+    actual = xr.where(True, 1, metadata_y, keep_attrs=True)",
      "+    assert actual.attrs == expected_attrs",
    ].join("\n");
    const [result] = inferObservedAssetActions([historicalAsset], adoptedPatch);
    expect(result.assetId).toBe(historicalAsset.assetId);
    expect(result.action.ref).toBe("xarray/tests/test_computation.py");
    expect(result.matchedTerms).toEqual(["regression_intersection", "argument_2"]);
  });

  it("does not attribute object-only, both-scalar, or production-only calls", () => {
    const testPatch = (call: string) => [
      "diff --git a/xarray/tests/test_computation.py b/xarray/tests/test_computation.py",
      "--- a/xarray/tests/test_computation.py",
      "+++ b/xarray/tests/test_computation.py",
      `+    actual = ${call}`,
    ].join("\n");
    expect(inferObservedAssetActions([historicalAsset], testPatch(
      "xr.where(True, metadata_x, metadata_y, keep_attrs=True)",
    ))).toEqual([]);
    expect(inferObservedAssetActions([historicalAsset], testPatch(
      "xr.where(True, 1, 0, keep_attrs=True)",
    ))).toEqual([]);
    expect(inferObservedAssetActions([historicalAsset], [
      "diff --git a/xarray/core/computation.py b/xarray/core/computation.py",
      "--- a/xarray/core/computation.py",
      "+++ b/xarray/core/computation.py",
      "+    actual = xr.where(True, 1, metadata_y, keep_attrs=True)",
    ].join("\n"))).toEqual([]);
  });
});
