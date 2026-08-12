#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SqliteMetadataStore } from "../../src/metadata/store/sqlite-adapter.js";
import { indexOracleAssignments } from "../../src/team-assets/oracle.js";
import { TeamAssetRetriever } from "../../src/team-assets/retriever.js";
import { extractTaskSignals } from "../../src/team-assets/task-signals.js";

type Args = Record<string, string | boolean>;
interface TaskRow { instance_id?: string; task_id?: string; repo?: string; problem_statement?: string; query?: string; version?: string }

function parseArgs(argv: string[]): { command: string; args: Args } {
  const [command = "help", ...rest] = argv;
  const args: Args = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith("--")) continue;
    const next = rest[index + 1];
    if (!next || next.startsWith("--")) args[token.slice(2)] = true;
    else {
      args[token.slice(2)] = next;
      index += 1;
    }
  }
  return { command, args };
}

function required(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`missing --${name}`);
  return value.trim();
}

function readJsonl(file: string): unknown[] {
  return readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

async function generate(args: Args): Promise<void> {
  const db = path.resolve(required(args, "db"));
  const tasksFile = path.resolve(required(args, "tasks"));
  const output = path.resolve(required(args, "output"));
  const teamId = required(args, "team-id");
  const limit = Math.max(1, Number(typeof args.limit === "string" ? args.limit : 10));
  const candidateLimit = Math.max(1, Number(typeof args["candidate-limit"] === "string" ? args["candidate-limit"] : 12));
  const tasks = (readJsonl(tasksFile) as TaskRow[]).slice(0, limit);
  const store = new SqliteMetadataStore(db);
  store.init();
  try {
    const retriever = new TeamAssetRetriever(store);
    const rows = [];
    for (const task of tasks) {
      const taskId = String(task.instance_id ?? task.task_id ?? "").trim();
      const query = String(task.problem_statement ?? task.query ?? "").trim();
      if (!taskId || !query) throw new Error(`task row is missing id or query`);
      const signals = extractTaskSignals(query);
      const candidates = (await retriever.retrieve({
        taskId,
        teamId,
        query,
        repository: task.repo,
        version: task.version,
        paths: signals.paths,
        symbols: signals.symbols,
        errors: signals.errors,
        taskType: signals.taskType,
        tokenBudget: 800,
        maxAssets: 5,
      }))
        .sort((left, right) => right.selectionScore - left.selectionScore)
        .slice(0, candidateLimit);
      rows.push({
        task_id: taskId,
        repository: task.repo ?? null,
        asset_ids: [],
        rationale: "",
        annotator: "",
        reviewed_at: "",
        candidates: candidates.map((candidate) => ({
          asset_id: candidate.asset.asset_id,
          title: candidate.asset.name,
          kind: candidate.revision.asset_kind,
          claim: candidate.revision.claim,
          selection_score: candidate.selectionScore,
          features: candidate.features,
          playbook: candidate.playbook ?? null,
          paths: candidate.applicability.paths ?? [],
          sources: candidate.sources.map((source) => source.source_span
            ? `${source.source_uri}#${source.source_span}`
            : source.source_uri),
        })),
      });
    }
    writeFileSync(output, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    process.stdout.write(`${JSON.stringify({ output, tasks: rows.length, candidate_limit: candidateLimit }, null, 2)}\n`);
  } finally {
    store.close();
  }
}

async function validate(args: Args): Promise<void> {
  const db = path.resolve(required(args, "db"));
  const input = path.resolve(required(args, "input"));
  const teamId = required(args, "team-id");
  const assignments = indexOracleAssignments(readJsonl(input));
  const store = new SqliteMetadataStore(db);
  store.init();
  try {
    const teamAssets = new Set((await store.listAssetsByTeam(teamId, { limit: 10_000, offset: 0 })).items.map((asset) => asset.asset_id));
    const missing = [...assignments.values()].flatMap((assignment) => (
      assignment.assetIds.filter((assetId) => !teamAssets.has(assetId)).map((assetId) => ({ task_id: assignment.taskId, asset_id: assetId }))
    ));
    if (missing.length > 0) throw new Error(`oracle labels reference unavailable assets: ${JSON.stringify(missing)}`);
    process.stdout.write(`${JSON.stringify({ input, tasks: assignments.size, assets: [...assignments.values()].reduce((sum, row) => sum + row.assetIds.length, 0), valid: true }, null, 2)}\n`);
  } finally {
    store.close();
  }
}

const { command, args } = parseArgs(process.argv.slice(2));
if (command === "generate") await generate(args);
else if (command === "validate") await validate(args);
else throw new Error("usage: oracle-tool generate --db DB --tasks TASKS --team-id TEAM --output FILE | validate --db DB --input FILE --team-id TEAM");

