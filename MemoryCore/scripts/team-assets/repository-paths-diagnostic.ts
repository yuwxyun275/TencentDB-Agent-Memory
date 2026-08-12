#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inferRepositoryPathEvidence } from "./repository-paths.js";

type Args = Record<string, string | boolean>;
interface TaskRow { instance_id: string; problem_statement: string }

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
  return value.trim();
}

const args = parseArgs(process.argv.slice(2));
const tasksFile = path.resolve(required(args, "tasks"));
const workspaceRoot = path.resolve(required(args, "workspace-root"));
const workspaceMode = typeof args["workspace-mode"] === "string" ? args["workspace-mode"] : "minimal_context";
const output = path.resolve(required(args, "output"));
const limit = typeof args.limit === "string" ? Math.max(1, Number(args.limit)) : Number.MAX_SAFE_INTEGER;
const tasks = readFileSync(tasksFile, "utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .slice(0, limit)
  .map((line) => JSON.parse(line) as TaskRow);

const rows = [];
for (const task of tasks) {
  const workspace = path.join(workspaceRoot, workspaceMode, task.instance_id.replace(/[^A-Za-z0-9_.-]/g, "_"));
  if (!existsSync(path.join(workspace, ".git"))) throw new Error(`missing workspace: ${workspace}`);
  rows.push({
    instance_id: task.instance_id,
    ...(await inferRepositoryPathEvidence(workspace, task.problem_statement)),
  });
}
writeFileSync(output, `${JSON.stringify({ generated_at: new Date().toISOString(), rows }, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ output, tasks: rows.length }, null, 2)}\n`);
