#!/usr/bin/env node

import { writeFileSync } from "node:fs";
import path from "node:path";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import type { AssetSelectionFeatures } from "../../src/team-assets/types.js";

type Args = Record<string, string>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || !argv[index + 1]) throw new Error("options must be --name value pairs");
    args[argv[index].slice(2)] = argv[index + 1];
  }
  return args;
}

function required(args: Args, name: string): string {
  if (!args[name]) throw new Error(`missing --${name}`);
  return path.resolve(args[name]);
}

function numberValue(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeFeatures(value: unknown): AssetSelectionFeatures | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  return {
    lexicalRelevance: numberValue(raw.lexicalRelevance, 0),
    semanticRelevance: numberValue(raw.semanticRelevance, 0),
    relevance: numberValue(raw.relevance, 0),
    trust: numberValue(raw.trust, 0.5),
    pathMatch: numberValue(raw.pathMatch, 0),
    codeGraphMatch: numberValue(raw.codeGraphMatch, 0),
    actionability: numberValue(raw.actionability, 0),
    signalMatch: numberValue(raw.signalMatch, 0),
    domainMatch: numberValue(raw.domainMatch, 0),
    domainMatchCount: numberValue(raw.domainMatchCount, 0),
    distinctiveDomainMatchCount: numberValue(raw.distinctiveDomainMatchCount, 0),
    taskTypeMatch: numberValue(raw.taskTypeMatch, 0),
    symptomMatch: numberValue(raw.symptomMatch, -1),
    versionCompatibility: numberValue(raw.versionCompatibility, 0.5),
    freshness: numberValue(raw.freshness, 1),
    historicalEffect: numberValue(raw.historicalEffect, 0.5),
    tokenCost: numberValue(raw.tokenCost, 0),
  };
}

const args = parseArgs(process.argv.slice(2));
const db = required(args, "db");
const output = required(args, "output");
const store = new SqliteMetadataStore(db);
store.init();
try {
  const events = [] as Awaited<ReturnType<SqliteMetadataStore["listAssetEvents"]>>["items"];
  const pageSize = 10_000;
  for (let offset = 0; ; offset += pageSize) {
    const page = (await store.listAssetEvents({}, { limit: pageSize, offset })).items;
    events.push(...page);
    if (page.length < pageSize) break;
  }
  const outcomes = new Map<string, number>();
  for (const event of events) {
    const key = `${event.task_id}\0${event.trace_id ?? ""}\0${event.asset_id}`;
    const label = event.event_type === "corrected" ? -1
      : event.event_type === "contributed" ? 3
        : event.event_type === "validated" ? 2
          : event.event_type === "used" ? 1
            : 0;
    if (label === -1) outcomes.set(key, -1);
    else if (label !== 0 && outcomes.get(key) !== -1) {
      outcomes.set(key, Math.max(outcomes.get(key) ?? Number.NEGATIVE_INFINITY, label));
    }
  }
  const rows = events
    .filter((event) => event.event_type === "recalled" && Boolean(event.trace_id))
    .flatMap((event) => {
      let detail: { features?: unknown } = {};
      try { detail = JSON.parse(event.detail_json) as { features?: unknown }; } catch { return []; }
      const features = normalizeFeatures(detail.features);
      if (!features) return [];
      const queryId = `${event.task_id}:${event.trace_id}`;
      const key = `${event.task_id}\0${event.trace_id ?? ""}\0${event.asset_id}`;
      return [{ query_id: queryId, asset_id: event.asset_id, label: outcomes.get(key) ?? 0, features }];
    });
  const labelsByQuery = new Map<string, Set<number>>();
  for (const row of rows) {
    const labels = labelsByQuery.get(row.query_id) ?? new Set<number>();
    labels.add(row.label);
    labelsByQuery.set(row.query_id, labels);
  }
  const trainable = rows.filter((row) => {
    const labels = labelsByQuery.get(row.query_id) ?? new Set<number>();
    return [...labels].some((label) => label > 0) && labels.has(0);
  });
  writeFileSync(output, `${trainable.map((row) => JSON.stringify(row)).join("\n")}${trainable.length ? "\n" : ""}`);
  process.stdout.write(`${JSON.stringify({
    output,
    events_scanned: events.length,
    rows: trainable.length,
    queries: new Set(trainable.map((row) => row.query_id)).size,
  }, null, 2)}\n`);
} finally {
  store.close();
}
