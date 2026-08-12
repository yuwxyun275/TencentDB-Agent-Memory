import { afterEach, describe, expect, it } from "vitest";
import type { EmbeddingService } from "../core/store/embedding.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import type { MechanismAssetRecord } from "./mechanism-generalizer.js";
import {
  buildCrossRepositoryNeighbors,
  decodeFloat32Base64,
  embedMechanismRecords,
  encodeFloat32Base64,
  renderMechanismClusteringInput,
  selectMechanismLabelPairs,
  type MechanismVectorRecord,
} from "./mechanism-similarity.js";

function record(assetId: string, repository: string, independentSource = `source-${assetId}`): MechanismAssetRecord {
  return {
    assetId,
    title: `Asset ${assetId}`,
    kind: "failure_pattern",
    claim: `Fix the causal failure for ${assetId}`,
    repository,
    independentSource,
    revisionId: `revision-${assetId}`,
    revision: 1,
    revisionContentHash: `hash-${assetId}`,
    evidenceState: "reviewed",
    applicability: { repositories: [repository] },
    risks: [],
    mechanismSignature: {
      family: "state_consistency",
      trigger: "A state-dependent read returns stale data after an update.",
      rootCause: "The derived state is not invalidated when its source changes.",
      action: "Invalidate or recompute the derived state after the source update.",
      validation: "Update the source and assert that the next read observes the new value.",
    },
    signatureSource: "stored",
    revisionMetadata: {},
    extractionScoreJson: "{}",
  };
}

class FakeEmbedding implements EmbeddingService {
  calls = 0;

  async embed(): Promise<Float32Array> {
    return new Float32Array([1, 0, 0]);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.calls += 1;
    return texts.map(() => new Float32Array([1, 0, 0]));
  }

  getDimensions(): number { return 3; }
  getProviderInfo() { return { provider: "test", model: "fake-v1" }; }
  isReady(): boolean { return true; }
  startWarmup(): void {}
}

describe("mechanism similarity", () => {
  const stores: SqliteMetadataStore[] = [];
  afterEach(() => stores.splice(0).forEach((store) => store.close()));

  it("round-trips portable Float32 vectors", () => {
    const input = new Float32Array([1.25, -2.5, 0.125]);
    expect(Array.from(decodeFloat32Base64(encodeFloat32Base64(input), 3))).toEqual(Array.from(input));
    expect(() => decodeFloat32Base64(encodeFloat32Base64(input), 2)).toThrow(/dimension mismatch/);
  });

  it("embeds immutable revisions once and reuses the same model-versioned cache", async () => {
    const store = new SqliteMetadataStore(":memory:");
    stores.push(store);
    store.init();
    const embedding = new FakeEmbedding();
    const records = [record("a", "repo-a"), record("b", "repo-b")];
    expect(renderMechanismClusteringInput(records[0])).toContain("Ignore repository names");

    const first = await embedMechanismRecords(store, embedding, records, { batchSize: 10 });
    const second = await embedMechanismRecords(store, embedding, records, { batchSize: 10 });

    expect(first).toMatchObject({ embedded: 2, reused: 0, batches: 1 });
    expect(second).toMatchObject({ embedded: 0, reused: 2, batches: 0 });
    expect(embedding.calls).toBe(1);
    expect(store.listAssetMechanismEmbeddings({ provider: "test", model: "fake-v1" }).total).toBe(2);
  });

  it("builds cross-repository mutual Top-K pairs only", () => {
    const vectors: MechanismVectorRecord[] = [
      { record: record("a", "repo-a"), vector: new Float32Array([1, 0]), inputText: "", embedding: {} as never },
      { record: record("b", "repo-b"), vector: new Float32Array([0.99, 0.1]), inputText: "", embedding: {} as never },
      { record: record("c", "repo-c"), vector: new Float32Array([0, 1]), inputText: "", embedding: {} as never },
      { record: record("d", "repo-a"), vector: new Float32Array([0, 0.9]), inputText: "", embedding: {} as never },
    ];
    const result = buildCrossRepositoryNeighbors(vectors, 1);

    expect(result.neighbors.every((item) => item.sourceRepository !== item.targetRepository)).toBe(true);
    expect(result.neighbors.find((item) => item.sourceAssetId === "a" && item.targetAssetId === "b")?.mutual).toBe(true);
    expect(result.neighbors.some((item) => item.sourceAssetId === "a" && item.targetAssetId === "d")).toBe(false);
    const pairs = selectMechanismLabelPairs(vectors, result.neighbors, 10);
    expect(new Set(pairs.map((pair) => pair.pair_id)).size).toBe(pairs.length);
    expect(pairs[0].label).toBe("");
  });
});
