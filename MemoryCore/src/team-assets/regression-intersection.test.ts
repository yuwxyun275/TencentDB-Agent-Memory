import { describe, expect, it } from "vitest";
import {
  coveredRegressionVariant,
  deriveHistoricalRegressionIntersection,
} from "./regression-intersection.js";

describe("deriveHistoricalRegressionIntersection", () => {
  it("derives one-factor cross cases from a current reproducer and historical literals", () => {
    const result = deriveHistoricalRegressionIntersection(
      "xr.where(True, ds.air, ds.air, keep_attrs=True).time.attrs",
      "+ actual = xr.where(cond, 1, 0, keep_attrs=True)\n+ assert actual.attrs == {}",
    );

    expect(result).toEqual({
      currentCall: "xr.where(True, ds.air, ds.air, keep_attrs=True)",
      priorCall: "xr.where(cond, 1, 0, keep_attrs=True)",
      variants: [
        {
          argumentPosition: 2,
          call: "xr.where(True, 1, ds.air, keep_attrs=True)",
        },
        {
          argumentPosition: 3,
          call: "xr.where(True, ds.air, 0, keep_attrs=True)",
        },
      ],
    });
  });

  it("does not invent a matrix for unrelated calls", () => {
    expect(deriveHistoricalRegressionIntersection(
      "client.fetch(resource)",
      "assert cache.lookup(key) is None",
    )).toBeUndefined();
  });

  it("focuses on the literal role named by a historical symptom", () => {
    const result = deriveHistoricalRegressionIntersection(
      "xr.where(True, ds.air, ds.air, keep_attrs=True)",
      "actual = xr.where(cond, 1, 0, keep_attrs=True)",
      "xr.where(cond, scalar, y, keep_attrs=True) raises IndexError",
    );

    expect(result?.variants).toEqual([{
      argumentPosition: 2,
      call: "xr.where(True, 1, ds.air, keep_attrs=True)",
    }]);
  });

  it("derives metadata ownership from an accepted implementation delta", () => {
    const result = deriveHistoricalRegressionIntersection(
      "xr.where(True, ds.air, ds.air, keep_attrs=True)",
      "actual = xr.where(cond, 1, 0, keep_attrs=True)",
      "xr.where(cond, scalar, y, keep_attrs=True)",
      [
        "@@ -1825,11 +1825,10 @@ def where(cond, x, y, keep_attrs=None):",
        "-keep_attrs = lambda attrs, context: attrs[1]",
        "+keep_attrs = lambda attrs, context: getattr(x, 'attrs', {})",
      ].join("\n"),
    );

    expect(result?.ownershipInvariant).toEqual({
      sourceName: "x",
      sourceArgumentPosition: 2,
      metadataField: "attrs",
      fallback: "{}",
    });
  });

  it("requires the literal edge role while another current object role remains non-literal", () => {
    const intersection = deriveHistoricalRegressionIntersection(
      "xr.where(True, ds.air, ds.air, keep_attrs=True)",
      "actual = xr.where(cond, 1, 0, keep_attrs=True)",
      "xr.where(cond, scalar, y, keep_attrs=True)",
    )!;
    expect(coveredRegressionVariant(
      "+actual = xr.where(cond, 1, y_with_metadata, keep_attrs=True)",
      intersection,
      2,
    )).toBe(true);
    expect(coveredRegressionVariant(
      "+actual = xr.where(cond, x_with_metadata, y_with_metadata, keep_attrs=True)",
      intersection,
      2,
    )).toBe(false);
    expect(coveredRegressionVariant(
      "+actual = xr.where(cond, 1, 0, keep_attrs=True)",
      intersection,
      2,
    )).toBe(false);
  });

  it("requires machine-verifiable ownership assertions when the accepted delta defines an owner", () => {
    const intersection = deriveHistoricalRegressionIntersection(
      "xr.where(True, ds.air, ds.air, keep_attrs=True)",
      "actual = xr.where(cond, 1, 0, keep_attrs=True)",
      "xr.where(cond, scalar, y, keep_attrs=True)",
      [
        "@@ def where(cond, x, y, keep_attrs=None):",
        "+keep_attrs = lambda attrs, context: getattr(x, 'attrs', {})",
      ].join("\n"),
    )!;
    const correct = [
      "+actual = xr.where(True, 1, metadata_y, keep_attrs=True)",
      "+assert actual.attrs == {}",
      "+assert actual.time.attrs == {}",
    ].join("\n");
    const wrongNestedOwner = [
      "+actual = xr.where(True, 1, metadata_y, keep_attrs=True)",
      "+assert actual.attrs == {}",
      "+assert actual.time.attrs == {'source': 'y'}",
    ].join("\n");

    expect(coveredRegressionVariant(correct, intersection, 2)).toBe(true);
    expect(coveredRegressionVariant(wrongNestedOwner, intersection, 2)).toBe(false);
    expect(coveredRegressionVariant(
      "+actual = xr.where(True, 1, metadata_y, keep_attrs=True)",
      intersection,
      2,
    )).toBe(false);
  });
});
