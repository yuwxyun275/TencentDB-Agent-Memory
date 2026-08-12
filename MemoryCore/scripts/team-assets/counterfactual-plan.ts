#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { planCounterfactualRuns, type CounterfactualSourceRun } from "../../src/team-assets/counterfactual.js";

type Args = Record<string, string>;

function args(argv: string[]): Args {
  const result: Args = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || !argv[index + 1]) throw new Error("options must be --name value pairs");
    result[argv[index].slice(2)] = argv[index + 1];
  }
  return result;
}

function required(values: Args, name: string): string {
  if (!values[name]) throw new Error(`missing --${name}`);
  return path.resolve(values[name]);
}

function resolvedIds(file: string): Set<string> {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  return new Set((Array.isArray(raw.resolved_ids) ? raw.resolved_ids : []).map(String));
}

const values = args(process.argv.slice(2));
const resultsFile = required(values, "results");
const validationFile = required(values, "validation");
const output = required(values, "output");
const resolved = resolvedIds(validationFile);
const sourceRuns: CounterfactualSourceRun[] = readFileSync(resultsFile, "utf8")
  .split(/\r?\n/)
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line) as Record<string, unknown>)
  .map((row) => ({
    taskId: String(row.instance_id),
    outcome: resolved.has(String(row.instance_id)) ? "resolved" : "unresolved",
    selectedAssetIds: Array.isArray(row.selected_assets) ? row.selected_assets.map(String) : [],
    usedAssetIds: Array.isArray(row.used_assets) ? row.used_assets.map(String) : [],
    validatedAssetIds: Array.isArray(row.validated_assets) ? row.validated_assets.map(String) : undefined,
  }));
const plans = planCounterfactualRuns(sourceRuns, Number(values.limit ?? 50));
writeFileSync(output, `${plans.map((plan) => JSON.stringify({
  task_id: plan.taskId,
  selected_asset_ids: plan.selectedAssetIds,
  ablate_asset_id: plan.ablateAssetId,
  reason: plan.reason,
})).join("\n")}${plans.length ? "\n" : ""}`);
process.stdout.write(`${JSON.stringify({ output, planned_runs: plans.length }, null, 2)}\n`);

