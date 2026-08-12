#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  prepareSweBenchSourceRecord,
  selectSweBenchSourceRows,
  type SweBenchSourceRow,
} from "../../src/team-assets/swebench-source.js";

type Args = Record<string, string>;

function argsOf(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/, "");
    const value = argv[index + 1];
    if (key && value) args[key] = value;
  }
  return args;
}

function required(args: Args, key: string): string {
  if (!args[key]) throw new Error(`missing --${key}`);
  return args[key];
}

function readRows(file: string): SweBenchSourceRow[] {
  const value = readFileSync(file, "utf8").trim();
  if (!value) return [];
  if (value.startsWith("[")) return JSON.parse(value) as SweBenchSourceRow[];
  return value.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as SweBenchSourceRow);
}

function readTaskIds(file?: string): Set<string> {
  if (!file) return new Set();
  const ids = new Set<string>();
  for (const row of readRows(file)) {
    if (typeof row.instance_id === "string") ids.add(row.instance_id);
  }
  return ids;
}

function hasTestContract(row: SweBenchSourceRow): boolean {
  return [row.FAIL_TO_PASS, row.PASS_TO_PASS].some((value) => {
    const normalized = typeof value === "string" ? value.trim() : value;
    return Array.isArray(normalized)
      ? normalized.length > 0
      : typeof normalized === "string" && !["", "[]", "{}", "null"].includes(normalized);
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const args = argsOf(process.argv.slice(2));
const input = path.resolve(required(args, "input"));
const output = path.resolve(required(args, "output"));
const manifestFile = path.resolve(required(args, "manifest"));
const dataset = args.dataset ?? "SWE-bench/SWE-bench";
const revision = required(args, "revision");
const split = (args.split ?? "train") as "train" | "dev";
if (split !== "train" && split !== "dev") throw new Error("--split must be train or dev");
const limit = Math.max(1, Number(args.limit ?? 50));
const seed = Number(args.seed ?? 20260810);
const excludedTaskIds = readTaskIds(args["exclude-task-ids"]);
const targetRows = args["exclude-task-ids"] ? readRows(args["exclude-task-ids"]) : [];
const targetRepositories = new Set(targetRows.map((row) => String(row.repo ?? "")).filter(Boolean));
const requireTestPatch = args["require-test-patch"] === "true";
const rows = readRows(input);
const selected = selectSweBenchSourceRows(rows, { limit, seed, excludedTaskIds, requireTestPatch });
if (selected.length < limit) throw new Error(`only ${selected.length} usable rows found, requested ${limit}`);
const prepared = selected.map((row) => prepareSweBenchSourceRecord(row, { dataset, revision, split }));
const outputText = `${prepared.map((row) => JSON.stringify(row)).join("\n")}\n`;
const repositoryCounts = prepared.reduce<Record<string, number>>((counts, row) => {
  const repository = String(row.repo);
  counts[repository] = (counts[repository] ?? 0) + 1;
  return counts;
}, {});
const selectedIds = prepared.map((row) => String(row.instance_id)).sort();
const selectedRepositories = new Set(prepared.map((row) => String(row.repo)));
const manifest = {
  schema_version: "topic4-swebench-source-v1",
  dataset,
  revision,
  split,
  source_parquet_sha256: args["source-parquet-sha256"],
  seed,
  input_rows: rows.length,
  usable_rows: rows.filter((row) => (
    typeof row.patch === "string" && row.patch.includes("diff --git ")
  )).length,
  input_with_test_patch: rows.filter((row) => (
    typeof row.test_patch === "string" && row.test_patch.includes("diff --git ")
  )).length,
  input_with_test_contract: rows.filter(hasTestContract).length,
  selected_rows: prepared.length,
  excluded_task_ids: excludedTaskIds.size,
  target_exclusion: args["target-dataset"] ? {
    dataset: args["target-dataset"],
    revision: args["target-revision"],
    split: args["target-split"],
    parquet_sha256: args["target-parquet-sha256"],
  } : undefined,
  require_test_patch: requireTestPatch,
  selected_with_test_patch: prepared.filter((row) => row.reference_test_patch_available === true).length,
  selected_with_test_contract: selected.filter(hasTestContract).length,
  selected_target_task_overlap: selectedIds.filter((id) => excludedTaskIds.has(id)).length,
  selected_target_repository_overlap: [...selectedRepositories]
    .filter((repository) => targetRepositories.has(repository))
    .sort(),
  repository_counts: repositoryCounts,
  selected_ids_sha256: sha256(selectedIds.join("\n")),
  output_sha256: sha256(outputText),
  output,
};
mkdirSync(path.dirname(output), { recursive: true });
mkdirSync(path.dirname(manifestFile), { recursive: true });
writeFileSync(output, outputText);
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
