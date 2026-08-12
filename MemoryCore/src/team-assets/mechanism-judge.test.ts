import { describe, expect, it } from "vitest";
import {
  normalizeMechanismPairJudgments,
  selectStratifiedAuditPairs,
  selectStratifiedAuditPairsByBands,
} from "./mechanism-judge.js";
import type { MechanismLabelPair } from "./mechanism-similarity.js";

function pair(id: string, similarity: number): MechanismLabelPair {
  const side = (suffix: string) => ({
    asset_id: `${id}-${suffix}`,
    revision_id: `revision-${suffix}`,
    repository: `repo-${suffix}`,
    independent_source: `source-${suffix}`,
    title: `Asset ${suffix}`,
    kind: "historical_solution" as const,
    claim: `Claim ${suffix}`,
    mechanism_signature: {
      trigger: `Trigger ${suffix}`,
      rootCause: `Root cause ${suffix}`,
      action: `Action ${suffix}`,
      validation: `Validation ${suffix}`,
    },
  });
  return {
    pair_id: id,
    similarity,
    mutual_top_k: true,
    left_rank: 1,
    right_rank: 1,
    left: side("left"),
    right: side("right"),
    label: "",
    reviewer_notes: "",
  };
}

describe("mechanism pair judge", () => {
  it("normalizes only valid, allowed and unique judgments", () => {
    const result = normalizeMechanismPairJudgments([
      { pair_id: "p1", label: "same_mechanism", confidence: 1.3, reasons: ["same root cause"] },
      { pair_id: "p1", label: "unrelated", confidence: 0.2 },
      { pair_id: "p2", label: "unsupported", confidence: 0.8 },
      { pair_id: "unknown", label: "unrelated", confidence: 0.9 },
    ], new Set(["p1", "p2"]));

    expect(result).toEqual([{
      pairId: "p1",
      label: "same_mechanism",
      confidence: 1,
      reasons: ["same root cause"],
    }]);
  });

  it("samples the entire below-threshold score range deterministically", () => {
    const pairs = Array.from({ length: 26 }, (_, index) => pair(`p${index}`, 0.654 + index * 0.0018));
    const sample = selectStratifiedAuditPairs(pairs, 10);

    expect(sample).toHaveLength(10);
    expect(sample.map((item) => item.pair_id)).toEqual(selectStratifiedAuditPairs(pairs, 10).map((item) => item.pair_id));
    expect(sample[0].similarity).toBeLessThan(0.66);
    expect(sample.at(-1)!.similarity).toBeGreaterThan(0.695);
  });

  it("samples every configured similarity band without boundary duplication", () => {
    const pairs = Array.from({ length: 31 }, (_, index) => pair(`p${index}`, 0.70 + index * 0.01));
    const bands = [
      { label: "0.70-0.75", minInclusive: 0.70, maxExclusive: 0.75 },
      { label: "0.75-0.80", minInclusive: 0.75, maxExclusive: 0.80 },
      { label: "0.80-0.85", minInclusive: 0.80, maxExclusive: 0.85 },
      { label: "0.85-1.01", minInclusive: 0.85, maxExclusive: 1.01 },
    ];
    const sample = selectStratifiedAuditPairsByBands(pairs, bands, 3);

    expect(sample).toHaveLength(12);
    expect(new Set(sample.map(({ pair: item }) => item.pair_id)).size).toBe(12);
    for (const { pair: item, band } of sample) {
      expect(item.similarity).toBeGreaterThanOrEqual(band.minInclusive);
      expect(item.similarity).toBeLessThan(band.maxExclusive);
    }
    expect(sample.map(({ pair: item }) => item.pair_id)).toEqual(
      selectStratifiedAuditPairsByBands(pairs, bands, 3).map(({ pair: item }) => item.pair_id),
    );
  });
});
