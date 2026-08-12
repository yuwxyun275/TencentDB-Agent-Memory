import { describe, expect, it } from "vitest";
import type { JudgedMechanismPair } from "./mechanism-grouping.js";
import { buildMechanismCandidateGroups } from "./mechanism-grouping.js";

function row(left: string, right: string, label: JudgedMechanismPair["judgment"]["label"], confidence = 0.9): JudgedMechanismPair {
  const side = (id: string) => ({
    asset_id: id,
    revision_id: `revision-${id}`,
    repository: `repo-${id}`,
    independent_source: `source-${id}`,
    title: id,
    kind: "historical_solution" as const,
    claim: id,
    mechanism_signature: { trigger: id, rootCause: id, action: id, validation: id },
  });
  return {
    pair_id: `${left}-${right}`,
    similarity: 0.82,
    mutual_top_k: true,
    left_rank: 1,
    right_rank: 1,
    left: side(left),
    right: side(right),
    label: "",
    reviewer_notes: "",
    judgment: { pairId: `${left}-${right}`, label, confidence, reasons: [] },
  };
}

describe("mechanism grouping", () => {
  it("builds candidate components only from confident same-mechanism edges", () => {
    const result = buildMechanismCandidateGroups([
      row("a", "b", "same_mechanism"),
      row("b", "c", "same_mechanism"),
      row("c", "d", "related_but_different"),
      row("e", "f", "same_mechanism"),
      row("x", "y", "same_mechanism", 0.7),
    ]);

    expect(result.positiveEdges).toBe(3);
    expect(result.positiveAssets).toBe(5);
    expect(result.groups.map((group) => group.assetIds)).toEqual([["a", "b", "c"], ["e", "f"]]);
    expect(result.eligibleGroups).toHaveLength(1);
    expect(result.eligibleGroups[0].assetIds).toEqual(["a", "b", "c"]);
    expect(result.groups[1].rejectionReasons).toContain("insufficient_independent_sources");
  });
});
