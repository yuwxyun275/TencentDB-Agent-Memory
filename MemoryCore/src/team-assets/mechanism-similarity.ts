import { createHash } from "node:crypto";
import type { EmbeddingService } from "../core/store/embedding.js";
import type { IMetadataStore } from "../metadata/store/interface.js";
import type { AssetMechanismEmbeddingEntity } from "../metadata/types.js";
import type { MechanismAssetRecord } from "./mechanism-generalizer.js";
import { renderMechanismSignature } from "./mechanism.js";
import type { AssetMechanismSignature } from "./types.js";

export const MECHANISM_EMBEDDING_PROMPT_VERSION = "mechanism-clustering-v1";

export interface MechanismVectorRecord {
  record: MechanismAssetRecord;
  embedding: AssetMechanismEmbeddingEntity;
  vector: Float32Array;
  inputText: string;
}

export interface MechanismEmbeddingResult {
  vectors: MechanismVectorRecord[];
  provider: string;
  model: string;
  dimensions: number;
  promptVersion: string;
  embedded: number;
  reused: number;
  batches: number;
}

export interface MechanismNeighbor {
  sourceAssetId: string;
  targetAssetId: string;
  sourceRepository: string;
  targetRepository: string;
  similarity: number;
  sourceRank: number;
  targetRank?: number;
  mutual: boolean;
}

export interface MechanismLabelPair {
  pair_id: string;
  similarity: number;
  mutual_top_k: boolean;
  left_rank: number;
  right_rank?: number;
  left: ReturnType<typeof labelAsset>;
  right: ReturnType<typeof labelAsset>;
  /** Human label: same_mechanism | related_but_different | unrelated. */
  label: string;
  reviewer_notes: string;
}

export interface SimilarityDistribution {
  count: number;
  min: number | null;
  p10: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export function hashMechanismEmbeddingInput(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function embeddingKey(assetId: string, revisionId: string): string {
  return `${assetId}\u0000${revisionId}`;
}

export function renderMechanismEmbeddingInput(signature: AssetMechanismSignature): string {
  return [
    "Task: cluster reusable software-engineering experience by causal mechanism.",
    "Compare the trigger, root cause, corrective action, validation method, and applicability boundary.",
    "Ignore repository names, file paths, symbol names, and incidental wording.",
    "Mechanism:",
    renderMechanismSignature(signature),
  ].join("\n");
}

export function renderMechanismClusteringInput(record: MechanismAssetRecord): string {
  return renderMechanismEmbeddingInput(record.mechanismSignature);
}

export function renderMechanismQueryInput(query: string): string {
  return [
    "Task: retrieve reusable software-engineering experience by causal mechanism.",
    "Match the task to trigger, root cause, corrective action, validation method, and applicability boundary.",
    "Ignore repository names, file paths, symbol names, and incidental wording.",
    "Current task:",
    query,
  ].join("\n");
}

/** Encodes an explicit little-endian Float32 stream, independent of host byte order. */
export function encodeFloat32Base64(vector: Float32Array): string {
  const bytes = Buffer.allocUnsafe(vector.length * 4);
  for (let index = 0; index < vector.length; index += 1) {
    bytes.writeFloatLE(vector[index], index * 4);
  }
  return bytes.toString("base64");
}

export function decodeFloat32Base64(value: string, expectedDimensions?: number): Float32Array {
  const bytes = Buffer.from(value, "base64");
  if (bytes.byteLength % 4 !== 0) throw new Error("invalid Float32 embedding payload");
  const dimensions = bytes.byteLength / 4;
  if (expectedDimensions !== undefined && dimensions !== expectedDimensions) {
    throw new Error(`embedding dimension mismatch: expected ${expectedDimensions}, got ${dimensions}`);
  }
  const vector = new Float32Array(dimensions);
  for (let index = 0; index < dimensions; index += 1) {
    vector[index] = bytes.readFloatLE(index * 4);
  }
  return vector;
}

export async function embedMechanismRecords(
  store: IMetadataStore,
  embeddingService: EmbeddingService,
  records: MechanismAssetRecord[],
  options: { batchSize?: number; promptVersion?: string } = {},
): Promise<MechanismEmbeddingResult> {
  const { provider, model } = embeddingService.getProviderInfo();
  const dimensions = embeddingService.getDimensions();
  const promptVersion = options.promptVersion ?? MECHANISM_EMBEDDING_PROMPT_VERSION;
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 32));
  const existing = await store.listAssetMechanismEmbeddings(
    { provider, model, dimensions, prompt_version: promptVersion },
    { limit: 100_000, offset: 0 },
  );
  const existingByRevision = new Map(
    existing.items.map((item) => [embeddingKey(item.asset_id, item.revision_id), item]),
  );
  const inputs = records.map((record) => {
    const inputText = renderMechanismClusteringInput(record);
    return { record, inputText, inputHash: hashMechanismEmbeddingInput(inputText) };
  });
  const resolved = new Map<string, AssetMechanismEmbeddingEntity>();
  const pending = inputs.filter(({ record, inputHash }) => {
    const cached = existingByRevision.get(embeddingKey(record.assetId, record.revisionId));
    if (!cached || cached.input_hash !== inputHash) return true;
    // Decode now so corrupt or dimension-mismatched cache entries are refreshed.
    try {
      decodeFloat32Base64(cached.vector_base64, dimensions);
      resolved.set(embeddingKey(record.assetId, record.revisionId), cached);
      return false;
    } catch {
      return true;
    }
  });
  let batches = 0;
  for (let start = 0; start < pending.length; start += batchSize) {
    const batch = pending.slice(start, start + batchSize);
    const vectors = await embeddingService.embedBatch(batch.map((item) => item.inputText));
    if (vectors.length !== batch.length) {
      throw new Error(`embedding response count mismatch: expected ${batch.length}, got ${vectors.length}`);
    }
    batches += 1;
    for (let index = 0; index < batch.length; index += 1) {
      const item = batch[index];
      const vector = vectors[index];
      if (vector.length !== dimensions) {
        throw new Error(`embedding dimension mismatch for ${item.record.assetId}: expected ${dimensions}, got ${vector.length}`);
      }
      const saved = await store.upsertAssetMechanismEmbedding({
        asset_id: item.record.assetId,
        revision_id: item.record.revisionId,
        provider,
        model,
        dimensions,
        prompt_version: promptVersion,
        input_hash: item.inputHash,
        vector_base64: encodeFloat32Base64(vector),
        metadata_json: JSON.stringify({
          repository: item.record.repository,
          signature_source: item.record.signatureSource,
        }),
      });
      resolved.set(embeddingKey(item.record.assetId, item.record.revisionId), saved);
    }
  }
  const resultVectors = inputs.map(({ record, inputText }) => {
    const embedding = resolved.get(embeddingKey(record.assetId, record.revisionId));
    if (!embedding) throw new Error(`embedding not resolved for ${record.assetId}`);
    return {
      record,
      embedding,
      vector: decodeFloat32Base64(embedding.vector_base64, dimensions),
      inputText,
    };
  });
  return {
    vectors: resultVectors,
    provider,
    model,
    dimensions,
    promptVersion,
    embedded: pending.length,
    reused: records.length - pending.length,
    batches,
  };
}

export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) throw new Error("cannot compare embeddings with different dimensions");
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  const denominator = Math.sqrt(leftNorm * rightNorm);
  return denominator > 1e-12 ? dot / denominator : 0;
}

function directedKey(sourceAssetId: string, targetAssetId: string): string {
  return `${sourceAssetId}\u0000${targetAssetId}`;
}

function pairKey(leftAssetId: string, rightAssetId: string): string {
  return [leftAssetId, rightAssetId].sort().join("\u0000");
}

export function buildCrossRepositoryNeighbors(
  records: MechanismVectorRecord[],
  topK = 10,
): { neighbors: MechanismNeighbor[]; eligibleSimilarities: number[] } {
  const limit = Math.max(1, Math.floor(topK));
  const ranked = new Map<string, Array<{ target: MechanismVectorRecord; similarity: number }>>();
  const eligibleSimilarities: number[] = [];

  const compareCandidates = (
    left: { target: MechanismVectorRecord; similarity: number },
    right: { target: MechanismVectorRecord; similarity: number },
  ) => right.similarity - left.similarity
    || left.target.record.assetId.localeCompare(right.target.record.assetId);

  const retainTopK = (
    sourceAssetId: string,
    candidate: { target: MechanismVectorRecord; similarity: number },
  ) => {
    const candidates = ranked.get(sourceAssetId) ?? [];
    candidates.push(candidate);
    if (candidates.length > limit) {
      let worstIndex = 0;
      for (let index = 1; index < candidates.length; index += 1) {
        if (compareCandidates(candidates[worstIndex], candidates[index]) < 0) worstIndex = index;
      }
      candidates.splice(worstIndex, 1);
    }
    ranked.set(sourceAssetId, candidates);
  };

  for (let leftIndex = 0; leftIndex < records.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < records.length; rightIndex += 1) {
      const left = records[leftIndex];
      const right = records[rightIndex];
      if (left.record.repository === right.record.repository) continue;
      if (left.record.independentSource === right.record.independentSource) continue;
      const similarity = cosineSimilarity(left.vector, right.vector);
      eligibleSimilarities.push(similarity);
      retainTopK(left.record.assetId, { target: right, similarity });
      retainTopK(right.record.assetId, { target: left, similarity });
    }
  }
  const selected = new Map<string, { rank: number; similarity: number }>();
  for (const [sourceAssetId, candidates] of ranked) {
    candidates.sort(compareCandidates);
    candidates.slice(0, limit).forEach((candidate, index) => {
      selected.set(directedKey(sourceAssetId, candidate.target.record.assetId), {
        rank: index + 1,
        similarity: candidate.similarity,
      });
    });
  }
  const byId = new Map(records.map((item) => [item.record.assetId, item]));
  const neighbors: MechanismNeighbor[] = [];
  for (const [key, value] of selected) {
    const [sourceAssetId, targetAssetId] = key.split("\u0000");
    const reverse = selected.get(directedKey(targetAssetId, sourceAssetId));
    const source = byId.get(sourceAssetId)!;
    const target = byId.get(targetAssetId)!;
    neighbors.push({
      sourceAssetId,
      targetAssetId,
      sourceRepository: source.record.repository,
      targetRepository: target.record.repository,
      similarity: value.similarity,
      sourceRank: value.rank,
      targetRank: reverse?.rank,
      mutual: reverse !== undefined,
    });
  }
  neighbors.sort((left, right) => right.similarity - left.similarity || left.sourceRank - right.sourceRank);
  return { neighbors, eligibleSimilarities };
}

function labelAsset(record: MechanismAssetRecord) {
  return {
    asset_id: record.assetId,
    revision_id: record.revisionId,
    repository: record.repository,
    independent_source: record.independentSource,
    title: record.title,
    kind: record.kind,
    claim: record.claim,
    mechanism_signature: record.mechanismSignature,
  };
}

export function selectMechanismLabelPairs(
  vectors: MechanismVectorRecord[],
  neighbors: MechanismNeighbor[],
  limit = 100,
): MechanismLabelPair[] {
  const byId = new Map(vectors.map((item) => [item.record.assetId, item.record]));
  const unique = new Map<string, MechanismNeighbor>();
  // Mutual edges are the candidate graph. High-scoring one-way edges fill the label budget
  // so the threshold can be calibrated with both positive-looking and negative examples.
  for (const neighbor of [...neighbors].sort((left, right) => (
    Number(right.mutual) - Number(left.mutual) || right.similarity - left.similarity
  ))) {
    const key = pairKey(neighbor.sourceAssetId, neighbor.targetAssetId);
    const previous = unique.get(key);
    if (!previous || (!previous.mutual && neighbor.mutual)) unique.set(key, neighbor);
  }
  return [...unique.values()].slice(0, Math.max(1, Math.floor(limit))).map((neighbor) => {
    const leftId = neighbor.sourceAssetId < neighbor.targetAssetId ? neighbor.sourceAssetId : neighbor.targetAssetId;
    const rightId = leftId === neighbor.sourceAssetId ? neighbor.targetAssetId : neighbor.sourceAssetId;
    const leftToRight = neighbors.find((item) => item.sourceAssetId === leftId && item.targetAssetId === rightId);
    const rightToLeft = neighbors.find((item) => item.sourceAssetId === rightId && item.targetAssetId === leftId);
    return {
      pair_id: createHash("sha256").update(`${leftId}\u0000${rightId}`).digest("hex").slice(0, 20),
      similarity: neighbor.similarity,
      mutual_top_k: Boolean(leftToRight && rightToLeft),
      left_rank: leftToRight?.sourceRank ?? rightToLeft?.targetRank ?? neighbor.sourceRank,
      right_rank: rightToLeft?.sourceRank ?? leftToRight?.targetRank,
      left: labelAsset(byId.get(leftId)!),
      right: labelAsset(byId.get(rightId)!),
      label: "",
      reviewer_notes: "",
    };
  });
}

function percentile(sorted: number[], ratio: number): number | null {
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * ratio;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function similarityDistribution(values: number[]): SimilarityDistribution {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  return {
    count: sorted.length,
    min: percentile(sorted, 0),
    p10: percentile(sorted, 0.10),
    p25: percentile(sorted, 0.25),
    p50: percentile(sorted, 0.50),
    p75: percentile(sorted, 0.75),
    p90: percentile(sorted, 0.90),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: percentile(sorted, 1),
  };
}
