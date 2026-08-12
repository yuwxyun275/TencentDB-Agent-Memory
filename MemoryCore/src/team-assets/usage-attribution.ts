import { tokenize } from "./tokenizer.js";
import { coveredRegressionVariant } from "./regression-intersection.js";
import type { AssetContextItem } from "./types.js";

export interface ObservedAssetAction {
  assetId: string;
  action: {
    type: "test";
    ref: string;
    description: string;
  };
  attributionMethod: "observed_action_match";
  matchedTerms: string[];
}

const GENERIC_TERMS = new Set([
  "action", "agent", "assert", "change", "code", "current", "file", "issue", "output",
  "project", "regression", "repository", "should", "test", "tests", "using", "verify",
]);

function expandedTokens(text: string): string[] {
  const base = tokenize(text);
  return [...new Set(base.flatMap((term) => [
    term,
    ...term.split(/[_-]+/).filter((part) => part.length >= 3),
  ]))];
}

function addedLinesByPath(patch: string): Map<string, string> {
  const result = new Map<string, string[]>();
  let currentPath: string | undefined;
  for (const line of patch.split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      currentPath = header[2];
      if (!result.has(currentPath)) result.set(currentPath, []);
      continue;
    }
    if (currentPath && line.startsWith("+") && !line.startsWith("+++")) {
      result.get(currentPath)?.push(line.slice(1));
    }
  }
  return new Map([...result].map(([file, lines]) => [file, lines.join("\n")]));
}

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:tests?|testing)(?:\/|_|$)|(?:^|\/)test_[^/]+|(?:\.test|\.spec)\.[^/]+$/i.test(path);
}

function addedLinesAsDiff(value: string): string {
  return value.split(/\r?\n/).map((line) => `+${line}`).join("\n");
}

/**
 * Independently verifies adoption of narrowly-scoped test assets from the
 * observable patch. Exact file and content fingerprints are both required;
 * retrieval or injection alone can never produce a used event.
 */
export function inferObservedAssetActions(
  items: AssetContextItem[],
  patch: string,
): ObservedAssetAction[] {
  const additions = addedLinesByPath(patch);
  const observed: ObservedAssetAction[] = [];
  for (const item of items) {
    if (item.regressionIntersection) {
      const testAdditions = [...additions.entries()].filter(([path]) => isTestPath(path));
      const variantPaths = item.regressionIntersection.variants.map((variant) =>
        testAdditions.find(([, addedText]) => coveredRegressionVariant(
          addedLinesAsDiff(addedText),
          item.regressionIntersection!,
          variant.argumentPosition,
        ))?.[0],
      );
      if (variantPaths.every((path): path is string => Boolean(path))) {
        observed.push({
          assetId: item.assetId,
          action: {
            type: "test",
            ref: [...new Set(variantPaths)].join(","),
            description: "Patch independently covered every required historical/current regression intersection.",
          },
          attributionMethod: "observed_action_match",
          matchedTerms: [
            "regression_intersection",
            ...item.regressionIntersection.variants.map((variant) => `argument_${variant.argumentPosition}`),
          ],
        });
        continue;
      }
    }
    if (item.kind !== "test_strategy") continue;
    const expectedPaths = item.applicability.paths ?? [];
    const changedExpectedPaths = expectedPaths.filter((file) => additions.has(file));
    if (changedExpectedPaths.length === 0) continue;
    const addedText = changedExpectedPaths.map((file) => additions.get(file) ?? "").join("\n");
    if (!/(?:^|\W)(?:assert|expect|test_)/i.test(addedText)) continue;
    const fingerprint = [item.claim, ...(item.novelAspects ?? []), item.expectedActionChange ?? ""].join(" ");
    const terms = expandedTokens(fingerprint)
      .filter((term) => term.length >= 4 && !GENERIC_TERMS.has(term));
    const addedTokens = new Set(expandedTokens(addedText));
    const matchedTerms = terms.filter((term) => addedTokens.has(term));
    if (matchedTerms.length < 3) continue;
    observed.push({
      assetId: item.assetId,
      action: {
        type: "test",
        ref: changedExpectedPaths.join(","),
        description: "Patch independently matched the selected test asset's path and content fingerprint.",
      },
      attributionMethod: "observed_action_match",
      matchedTerms: matchedTerms.slice(0, 12),
    });
  }
  return observed;
}
