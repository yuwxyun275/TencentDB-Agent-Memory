#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  trainPairwiseLinearRanker,
  LinearAssetRanker,
  type LearningToRankRow,
} from "../../src/team-assets/learning-to-rank.js";

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) args[token.slice(2)] = true;
    else {
      args[token.slice(2)] = next;
      index += 1;
    }
  }
  return args;
}

function required(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`missing --${name}`);
  return path.resolve(value);
}

function numberArg(args: Args, name: string, fallback: number): number {
  const value = typeof args[name] === "string" ? Number(args[name]) : fallback;
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
}

const args = parseArgs(process.argv.slice(2));
const input = required(args, "input");
const output = required(args, "output");
const rows = readFileSync(input, "utf8")
  .split(/\r?\n/)
  .filter((line) => line.trim())
  .map((line, index) => {
    const raw = JSON.parse(line) as Record<string, unknown>;
    const row: LearningToRankRow = {
      queryId: String(raw.query_id ?? raw.queryId ?? "").trim(),
      assetId: String(raw.asset_id ?? raw.assetId ?? "").trim(),
      label: Number(raw.label),
      features: raw.features as LearningToRankRow["features"],
    };
    if (!row.queryId || !row.assetId || !Number.isFinite(row.label) || !row.features) {
      throw new Error(`${input}:${index + 1} is not a valid ranker row`);
    }
    return row;
  });
const queryIds = [...new Set(rows.map((row) => row.queryId))].sort();
const validationFraction = Math.max(0, Math.min(0.5, numberArg(args, "validation-fraction", 0.2)));
const seed = typeof args.seed === "string" ? args.seed : "topic4-ltr-v1";
const validationCount = queryIds.length >= 5 ? Math.max(1, Math.floor(queryIds.length * validationFraction)) : 0;
const validationQueries = new Set(queryIds
  .map((queryId) => ({
    queryId,
    hash: createHash("sha256").update(`${seed}\0${queryId}`).digest("hex"),
  }))
  .sort((left, right) => left.hash.localeCompare(right.hash))
  .slice(0, validationCount)
  .map((item) => item.queryId));
const trainRows = rows.filter((row) => !validationQueries.has(row.queryId));
const validationRows = rows.filter((row) => validationQueries.has(row.queryId));
const model = trainPairwiseLinearRanker(trainRows, {
  epochs: Math.max(1, Math.floor(numberArg(args, "epochs", 250))),
  learningRate: numberArg(args, "learning-rate", 0.03),
  l2: numberArg(args, "l2", 0.001),
  blendWithBaseline: numberArg(args, "blend", 0.65),
});
writeFileSync(output, `${JSON.stringify(model, null, 2)}\n`);
const ranker = new LinearAssetRanker(model);
let correctPairs = 0;
let validationPairs = 0;
for (const queryId of validationQueries) {
  const group = validationRows.filter((row) => row.queryId === queryId);
  for (let left = 0; left < group.length; left += 1) {
    for (let right = left + 1; right < group.length; right += 1) {
      if (group[left].label === group[right].label) continue;
      const preferred = group[left].label > group[right].label ? group[left] : group[right];
      const other = preferred === group[left] ? group[right] : group[left];
      if (ranker.score(preferred.features, 50) > ranker.score(other.features, 50)) correctPairs += 1;
      validationPairs += 1;
    }
  }
}
const report = {
  schema_version: "team-asset-ltr-report-v1",
  input,
  output,
  rows: rows.length,
  train_rows: trainRows.length,
  train_queries: queryIds.length - validationQueries.size,
  validation_rows: validationRows.length,
  validation_queries: validationQueries.size,
  trained_pairs: model.trainedPairs,
  validation_pairs: validationPairs,
  validation_pairwise_accuracy: validationPairs > 0 ? correctPairs / validationPairs : null,
  epochs: model.epochs,
  seed,
};
const reportOutput = typeof args.report === "string" ? path.resolve(args.report) : `${output}.report.json`;
writeFileSync(reportOutput, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ ...report, report: reportOutput }, null, 2)}\n`);
