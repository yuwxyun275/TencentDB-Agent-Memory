import type { AssetSelectionFeatures } from "./types.js";

export const RANKER_FEATURES = [
  "lexicalRelevance",
  "semanticRelevance",
  "trust",
  "pathMatch",
  "codeGraphMatch",
  "actionability",
  "signalMatch",
  "domainMatch",
  "distinctiveDomainMatchCount",
  "taskTypeMatch",
  "symptomMatch",
  "versionCompatibility",
  "freshness",
  "historicalEffect",
  "tokenCost",
] as const satisfies ReadonlyArray<keyof AssetSelectionFeatures>;

export interface LearningToRankRow {
  queryId: string;
  assetId: string;
  label: number;
  features: AssetSelectionFeatures;
}

export interface LinearRankerModel {
  schemaVersion: "team-asset-ltr-v1";
  featureNames: string[];
  means: number[];
  scales: number[];
  weights: number[];
  blendWithBaseline: number;
  trainedPairs: number;
  epochs: number;
}

export interface AssetFeatureRanker {
  score(features: AssetSelectionFeatures, baselineScore: number): number;
}

function sigmoid(value: number): number {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

function rawVector(features: AssetSelectionFeatures): number[] {
  return RANKER_FEATURES.map((name) => {
    const value = features[name];
    if (name === "symptomMatch" && value < 0) return 0.5;
    if (name === "tokenCost") return Math.log1p(Math.max(0, value));
    return value;
  });
}

function normalize(vector: number[], means: number[], scales: number[]): number[] {
  return vector.map((value, index) => (value - means[index]) / Math.max(1e-6, scales[index]));
}

function dot(left: number[], right: number[]): number {
  return left.reduce((sum, value, index) => sum + value * (right[index] ?? 0), 0);
}

export class LinearAssetRanker implements AssetFeatureRanker {
  constructor(readonly model: LinearRankerModel) {
    if (model.featureNames.join("\0") !== RANKER_FEATURES.join("\0")) {
      throw new Error("ranker feature schema does not match this build");
    }
    if (model.weights.length !== RANKER_FEATURES.length) throw new Error("invalid ranker weight count");
  }

  score(features: AssetSelectionFeatures, baselineScore: number): number {
    const vector = normalize(rawVector(features), this.model.means, this.model.scales);
    const learned = sigmoid(dot(vector, this.model.weights)) * 100;
    const blend = Math.max(0, Math.min(1, this.model.blendWithBaseline));
    return Math.round((learned * blend + baselineScore * (1 - blend)) * 100) / 100;
  }
}

export function parseLinearRankerModel(value: unknown): LinearRankerModel {
  if (!value || typeof value !== "object") throw new Error("ranker model must be an object");
  const raw = value as Record<string, unknown>;
  const model: LinearRankerModel = {
    schemaVersion: raw.schemaVersion as LinearRankerModel["schemaVersion"],
    featureNames: Array.isArray(raw.featureNames) ? raw.featureNames.map(String) : [],
    means: Array.isArray(raw.means) ? raw.means.map(Number) : [],
    scales: Array.isArray(raw.scales) ? raw.scales.map(Number) : [],
    weights: Array.isArray(raw.weights) ? raw.weights.map(Number) : [],
    blendWithBaseline: Number(raw.blendWithBaseline),
    trainedPairs: Number(raw.trainedPairs),
    epochs: Number(raw.epochs),
  };
  if (model.schemaVersion !== "team-asset-ltr-v1") throw new Error("unsupported ranker schema version");
  for (const [name, values] of [
    ["means", model.means],
    ["scales", model.scales],
    ["weights", model.weights],
  ] as const) {
    if (values.length !== RANKER_FEATURES.length || values.some((item) => !Number.isFinite(item))) {
      throw new Error(`invalid ranker ${name}`);
    }
  }
  if (!Number.isFinite(model.blendWithBaseline)) throw new Error("invalid ranker blendWithBaseline");
  return model;
}

export interface TrainLinearRankerOptions {
  epochs?: number;
  learningRate?: number;
  l2?: number;
  blendWithBaseline?: number;
}

/** Train a deterministic pairwise logistic ranker; no foundation-model fine-tuning is involved. */
export function trainPairwiseLinearRanker(
  rows: LearningToRankRow[],
  options: TrainLinearRankerOptions = {},
): LinearRankerModel {
  if (rows.length < 2) throw new Error("at least two labeled rows are required");
  const vectors = rows.map((row) => rawVector(row.features));
  const means = RANKER_FEATURES.map((_, index) => (
    vectors.reduce((sum, vector) => sum + vector[index], 0) / vectors.length
  ));
  const scales = RANKER_FEATURES.map((_, index) => {
    const variance = vectors.reduce((sum, vector) => sum + (vector[index] - means[index]) ** 2, 0) / vectors.length;
    return Math.max(1e-6, Math.sqrt(variance));
  });
  const normalized = rows.map((row, index) => ({ row, vector: normalize(vectors[index], means, scales) }));
  const byQuery = new Map<string, typeof normalized>();
  for (const item of normalized) {
    const group = byQuery.get(item.row.queryId) ?? [];
    group.push(item);
    byQuery.set(item.row.queryId, group);
  }
  const pairs: Array<{ positive: number[]; negative: number[] }> = [];
  for (const group of byQuery.values()) {
    for (let left = 0; left < group.length; left += 1) {
      for (let right = left + 1; right < group.length; right += 1) {
        if (group[left].row.label === group[right].row.label) continue;
        const positive = group[left].row.label > group[right].row.label ? group[left] : group[right];
        const negative = positive === group[left] ? group[right] : group[left];
        pairs.push({ positive: positive.vector, negative: negative.vector });
      }
    }
  }
  if (pairs.length === 0) throw new Error("labels contain no preference pairs");

  const weights = RANKER_FEATURES.map(() => 0);
  const epochs = Math.max(1, Math.floor(options.epochs ?? 250));
  const learningRate = options.learningRate ?? 0.03;
  const l2 = options.l2 ?? 0.001;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const rate = learningRate / Math.sqrt(1 + epoch * 0.02);
    for (const pair of pairs) {
      const difference = pair.positive.map((value, index) => value - pair.negative[index]);
      const error = 1 - sigmoid(dot(weights, difference));
      for (let index = 0; index < weights.length; index += 1) {
        weights[index] += rate * (error * difference[index] - l2 * weights[index]);
      }
    }
  }
  return {
    schemaVersion: "team-asset-ltr-v1",
    featureNames: [...RANKER_FEATURES],
    means,
    scales,
    weights,
    blendWithBaseline: Math.max(0, Math.min(1, options.blendWithBaseline ?? 0.65)),
    trainedPairs: pairs.length,
    epochs,
  };
}
