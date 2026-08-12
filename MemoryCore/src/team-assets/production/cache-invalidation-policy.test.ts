import { describe, expect, it } from "vitest";
import { invalidatesAssetRetrievalCache } from "./types.js";

describe("asset retrieval cache invalidation policy", () => {
  it.each(["asset_projection_upserted", "validated", "contributed", "corrected"])(
    "invalidates for retrieval-changing event %s",
    (eventType) => expect(invalidatesAssetRetrievalCache(eventType)).toBe(true),
  );

  it.each(["recalled", "selected", "injected", "used"])(
    "keeps cache for audit-only event %s",
    (eventType) => expect(invalidatesAssetRetrievalCache(eventType)).toBe(false),
  );
});
