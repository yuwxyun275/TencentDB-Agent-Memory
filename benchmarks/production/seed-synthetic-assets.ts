import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";

interface Options {
  url: string;
  assets: number;
  batch: number;
  teamId: string;
  projectId: string;
  userId: string;
  output: string;
}

function options(): Options {
  const values = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i += 2) values.set(process.argv[i], process.argv[i + 1]);
  return {
    url: values.get("--mysql-url") ?? process.env.TEAM_ASSET_MYSQL_URL ?? "mysql://tdai:tdai-local-change-me@127.0.0.1:13306/tdai_assets",
    assets: Math.max(1, Number(values.get("--assets") ?? 10_000)),
    batch: Math.max(1, Number(values.get("--batch") ?? 500)),
    teamId: values.get("--team") ?? "load-team",
    projectId: values.get("--project") ?? "load-project",
    userId: values.get("--user") ?? "load-user",
    output: values.get("--output") ?? "team-asset-seed-report.json",
  };
}

const domains = ["auth", "cache", "database", "http", "parser", "scheduler", "storage", "testing"];
const failures = ["timeout", "stale state", "race condition", "invalid token", "missing cleanup", "wrong branch"];

async function main(): Promise<void> {
  const config = options();
  const require = createRequire(new URL("../../MemoryCore/package.json", import.meta.url));
  const mysql = require("mysql2/promise") as typeof import("mysql2/promise");
  const pool = mysql.createPool({ uri: config.url, connectionLimit: 8 });
  const started = performance.now();
  await pool.execute(`
    INSERT INTO platform_projects (project_id, team_id, name, repository)
    VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE team_id = VALUES(team_id), repository = VALUES(repository), status = 'active'
  `, [config.projectId, config.teamId, "Capacity test project", "synthetic/capacity"]);
  await pool.execute(`
    INSERT INTO platform_project_members (team_id, project_id, user_id, role)
    VALUES (?, ?, ?, 'owner')
    ON DUPLICATE KEY UPDATE team_id = VALUES(team_id), status = 'active'
  `, [config.teamId, config.projectId, config.userId]);

  for (let start = 0; start < config.assets; start += config.batch) {
    const end = Math.min(config.assets, start + config.batch);
    const placeholders: string[] = [];
    const parameters: unknown[] = [];
    for (let index = start; index < end; index += 1) {
      const domain = domains[index % domains.length];
      const failure = failures[index % failures.length];
      const text = `${domain} ${failure} symptom_${index % 1000} fix by validating state and running regression test`;
      placeholders.push("(?, ?, ?, ?, 'failure_pattern', ?, ?, 'test_validated', 'synthetic/capacity', 'v1', ?, 'active')");
      parameters.push(
        `synthetic-asset-${index}`, `synthetic-revision-${index}`, config.teamId, config.projectId,
        `${domain} ${failure} ${index}`, text, createHash("sha256").update(text).digest("hex"),
      );
    }
    await pool.execute(`
      INSERT INTO team_asset_projection (
        asset_id, revision_id, team_id, project_id, asset_kind, name,
        search_text, evidence_state, repository, version, content_hash, status
      ) VALUES ${placeholders.join(",")}
      ON DUPLICATE KEY UPDATE search_text = VALUES(search_text), content_hash = VALUES(content_hash), status = 'active'
    `, parameters);
  }
  const durationMs = performance.now() - started;
  const report = {
    protocol: "team-assets-synthetic-capacity-v1",
    generatedAt: new Date().toISOString(),
    syntheticOnly: true,
    purpose: "capacity_and_latency_not_relevance",
    assets: config.assets,
    durationMs,
    rowsPerSecond: config.assets / (durationMs / 1_000),
    tenant: { teamId: config.teamId, projectId: config.projectId, userId: config.userId },
  };
  await pool.end();
  await writeFile(config.output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

await main();
