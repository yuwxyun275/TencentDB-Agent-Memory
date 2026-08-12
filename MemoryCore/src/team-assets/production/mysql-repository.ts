import { randomUUID } from "node:crypto";
import { serializeTraceContext } from "../../core/report/trace-propagation.js";
import type { AssetCandidateProvider } from "../retriever.js";
import type { CodingTaskContext } from "../types.js";
import type {
  AssetLifecycleOutboxInput,
  AssetProjectionInput,
  OutboxEventRecord,
  TenantContext,
} from "./types.js";

type Row = Record<string, unknown>;

export interface MySqlConnectionLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

export interface MySqlPoolLike {
  execute(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  getConnection(): Promise<MySqlConnectionLike>;
  end(): Promise<void>;
}

export interface MySqlTeamAssetRepositoryOptions {
  url?: string;
  pool?: MySqlPoolLike;
  strictTenant?: boolean;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value as Row[] : [];
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return JSON.parse(value) as Record<string, unknown>;
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function booleanQuery(query: string): string {
  return [...new Set(query.toLowerCase().match(/[a-z0-9_./-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? [])]
    .slice(0, 24)
    // This projection is a broad first-stage candidate source. Requiring every
    // task word here causes false negatives whenever the issue contains extra
    // prose; hybrid ranking and policy gates perform the strict selection.
    .map((term) => term.replace(/[+\-<>()~*\"@]/g, ""))
    .filter((term) => term.length > 1)
    .join(" ");
}

/**
 * Production read projection and transactional outbox repository.
 *
 * The existing metadata store remains the asset authority. This projection
 * only narrows a large tenant corpus to a bounded candidate set. Every query
 * includes team, project and user membership predicates; callers cannot turn
 * tenant isolation off per request.
 */
export class MySqlTeamAssetRepository implements AssetCandidateProvider {
  private pool?: MySqlPoolLike;
  private poolPromise?: Promise<MySqlPoolLike>;
  private readonly strictTenant: boolean;

  constructor(private readonly options: MySqlTeamAssetRepositoryOptions) {
    this.pool = options.pool;
    this.strictTenant = options.strictTenant ?? true;
  }

  private async db(): Promise<MySqlPoolLike> {
    if (this.pool) return this.pool;
    if (!this.options.url) throw new Error("TEAM_ASSET_MYSQL_URL is required");
    if (!this.poolPromise) {
      const moduleName = "mysql2/promise";
      this.poolPromise = import(moduleName).then((mysql) => mysql.createPool({
        uri: this.options.url,
        connectionLimit: Number(process.env.TEAM_ASSET_MYSQL_POOL_SIZE ?? 16),
        enableKeepAlive: true,
        waitForConnections: true,
        queueLimit: 1_000,
      }) as unknown as MySqlPoolLike);
    }
    this.pool = await this.poolPromise;
    return this.pool;
  }

  bindTenant(tenant: TenantContext): AssetCandidateProvider {
    return {
      findCandidateAssetIds: (task, limit) => this.findCandidateAssetIdsForTenant(tenant, task, limit),
    };
  }

  async provisionProject(
    tenant: TenantContext,
    projectName: string,
    repository?: string,
    role: "owner" | "maintainer" | "developer" | "viewer" = "owner",
  ): Promise<void> {
    const db = await this.db();
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(`
        INSERT IGNORE INTO platform_projects (project_id, team_id, name, repository, status)
        VALUES (?, ?, ?, ?, 'active')
      `, [tenant.projectId, tenant.teamId, projectName, repository ?? null]);
      const [result] = await connection.execute(`
        SELECT team_id FROM platform_projects WHERE project_id = ? FOR UPDATE
      `, [tenant.projectId]);
      const existingTeam = rows(result)[0]?.team_id;
      if (String(existingTeam) !== tenant.teamId) {
        throw new Error(`project ${tenant.projectId} belongs to a different team`);
      }
      await connection.execute(`
        UPDATE platform_projects
           SET name = ?, repository = ?, status = 'active'
         WHERE project_id = ? AND team_id = ?
      `, [projectName, repository ?? null, tenant.projectId, tenant.teamId]);
      await connection.execute(`
        INSERT INTO platform_project_members (team_id, project_id, user_id, role, status)
        VALUES (?, ?, ?, ?, 'active')
        ON DUPLICATE KEY UPDATE role = VALUES(role), status = 'active'
      `, [tenant.teamId, tenant.projectId, tenant.userId, role]);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async findCandidateAssetIds(task: CodingTaskContext, limit: number): Promise<string[]> {
    if (this.strictTenant) {
      throw new Error("tenant context must be bound before querying the production asset projection");
    }
    if (!task.projectId) return [];
    return this.findCandidateAssetIdsForTenant({
      teamId: task.teamId,
      projectId: task.projectId,
      userId: "system",
    }, task, limit);
  }

  async findCandidateAssetIdsForTenant(
    tenant: TenantContext,
    task: CodingTaskContext,
    limit: number,
  ): Promise<string[]> {
    if (task.teamId !== tenant.teamId || task.projectId !== tenant.projectId) return [];
    const boundedLimit = Math.max(1, Math.min(1_000, Math.floor(limit)));
    const query = booleanQuery([
      task.query,
      ...(task.paths ?? []),
      ...(task.symbols ?? []),
      ...(task.errors ?? []),
    ].join(" "));
    const db = await this.db();
    const [result] = await db.execute(`
      SELECT p.asset_id,
             CASE WHEN ? = '' THEN 0
                  ELSE MATCH(p.search_text) AGAINST (? IN BOOLEAN MODE)
             END AS lexical_score
        FROM team_asset_projection p
        JOIN platform_projects project
          ON project.project_id = p.project_id
         AND project.team_id = p.team_id
         AND project.status = 'active'
        JOIN platform_project_members member
          ON member.project_id = p.project_id
         AND member.team_id = p.team_id
         AND member.user_id = ?
         AND member.status = 'active'
       WHERE p.team_id = ?
         AND p.project_id = ?
         AND p.status = 'active'
         AND (p.expires_at IS NULL OR p.expires_at > CURRENT_TIMESTAMP(3))
         AND (? = '' OR MATCH(p.search_text) AGAINST (? IN BOOLEAN MODE))
       ORDER BY lexical_score DESC, p.updated_at DESC, p.asset_id ASC
       LIMIT ${boundedLimit}
    `, [query, query, tenant.userId, tenant.teamId, tenant.projectId, query, query]);
    return rows(result).map((row) => String(row.asset_id));
  }

  async upsertProjectionAndEnqueue(input: AssetProjectionInput): Promise<string> {
    const db = await this.db();
    const connection = await db.getConnection();
    const eventId = randomUUID();
    try {
      await connection.beginTransaction();
      await connection.execute(`
        INSERT INTO team_asset_projection (
          asset_id, revision_id, team_id, project_id, asset_kind, name,
          search_text, evidence_state, repository, version, content_hash,
          status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
        ON DUPLICATE KEY UPDATE
          revision_id = VALUES(revision_id), asset_kind = VALUES(asset_kind),
          name = VALUES(name), search_text = VALUES(search_text),
          evidence_state = VALUES(evidence_state), repository = VALUES(repository),
          version = VALUES(version), content_hash = VALUES(content_hash),
          status = 'active', updated_at = VALUES(updated_at)
      `, [
        input.assetId, input.revisionId, input.teamId, input.projectId,
        input.assetKind, input.name, input.searchText, input.evidenceState,
        input.repository ?? null, input.version ?? null, input.contentHash,
        input.updatedAt ?? new Date().toISOString().slice(0, 23).replace("T", " "),
      ]);
      const payload = {
        ...input,
        _trace_context: serializeTraceContext(),
      };
      await connection.execute(`
        INSERT INTO team_asset_outbox (
          event_id, aggregate_type, aggregate_id, event_type,
          team_id, project_id, payload_json, status, attempts, available_at
        ) VALUES (?, 'team_asset', ?, 'asset_projection_upserted', ?, ?, ?, 'pending', 0, CURRENT_TIMESTAMP(3))
      `, [eventId, input.assetId, input.teamId, input.projectId, JSON.stringify(payload)]);
      await connection.commit();
      return eventId;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Publish an append-only lifecycle fact through the same durable Outbox.
   * The authoritative metadata event has already been written by MemoryCore;
   * this event updates derived caches and analytics asynchronously.
   */
  async enqueueLifecycleEvent(input: AssetLifecycleOutboxInput): Promise<string> {
    const payload = {
      event_id: input.eventId,
      asset_id: input.assetId,
      task_id: input.taskId ?? null,
      actor_id: input.actorId,
      ...(input.payload ?? {}),
      _trace_context: serializeTraceContext(),
    };
    await (await this.db()).execute(`
      INSERT IGNORE INTO team_asset_outbox (
        event_id, aggregate_type, aggregate_id, event_type,
        team_id, project_id, payload_json, status, attempts, available_at
      ) VALUES (?, 'team_asset_event', ?, ?, ?, ?, ?, 'pending', 0, CURRENT_TIMESTAMP(3))
    `, [
      input.eventId,
      input.assetId,
      input.eventType,
      input.teamId,
      input.projectId,
      JSON.stringify(payload),
    ]);
    return input.eventId;
  }

  async claimOutbox(batchSize: number, leaseSeconds: number): Promise<OutboxEventRecord[]> {
    const db = await this.db();
    const connection = await db.getConnection();
    const limit = Math.max(1, Math.min(500, Math.floor(batchSize)));
    try {
      await connection.beginTransaction();
      const [result] = await connection.execute(`
        SELECT event_id, aggregate_type, aggregate_id, event_type,
               team_id, project_id, payload_json, attempts, created_at
          FROM team_asset_outbox
         WHERE (status = 'pending' AND available_at <= CURRENT_TIMESTAMP(3))
            OR (status = 'publishing' AND locked_at < CURRENT_TIMESTAMP(3) - INTERVAL ? SECOND)
         ORDER BY created_at ASC
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED
      `, [Math.max(1, Math.floor(leaseSeconds))]);
      const selected = rows(result);
      if (selected.length > 0) {
        const placeholders = selected.map(() => "?").join(",");
        await connection.execute(`
          UPDATE team_asset_outbox
             SET status = 'publishing', locked_at = CURRENT_TIMESTAMP(3), attempts = attempts + 1
           WHERE event_id IN (${placeholders})
        `, selected.map((row) => row.event_id));
      }
      await connection.commit();
      return selected.map((row) => ({
        eventId: String(row.event_id),
        aggregateType: String(row.aggregate_type),
        aggregateId: String(row.aggregate_id),
        eventType: String(row.event_type),
        teamId: String(row.team_id),
        projectId: String(row.project_id),
        payload: jsonObject(row.payload_json),
        attempts: Number(row.attempts) + 1,
        createdAt: new Date(String(row.created_at)).toISOString(),
      }));
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async markOutboxPublished(eventId: string): Promise<void> {
    await (await this.db()).execute(`
      UPDATE team_asset_outbox
         SET status = 'published', published_at = CURRENT_TIMESTAMP(3), last_error = NULL
       WHERE event_id = ?
    `, [eventId]);
  }

  async markOutboxFailed(eventId: string, error: string, retryDelaySeconds: number, dead: boolean): Promise<void> {
    await (await this.db()).execute(`
      UPDATE team_asset_outbox
         SET status = ?, last_error = ?, locked_at = NULL,
             available_at = CURRENT_TIMESTAMP(3) + INTERVAL ? SECOND
       WHERE event_id = ?
    `, [dead ? "dead" : "pending", error.slice(0, 4_000), Math.max(0, Math.floor(retryDelaySeconds)), eventId]);
  }

  async hasProcessed(group: string, eventId: string): Promise<boolean> {
    const [result] = await (await this.db()).execute(`
      SELECT 1 FROM team_asset_processed_events
       WHERE consumer_group = ? AND event_id = ? LIMIT 1
    `, [group, eventId]);
    return rows(result).length > 0;
  }

  async markProcessed(group: string, eventId: string, resultHash: string): Promise<void> {
    await (await this.db()).execute(`
      INSERT IGNORE INTO team_asset_processed_events (consumer_group, event_id, result_hash)
      VALUES (?, ?, ?)
    `, [group, eventId, resultHash]);
  }

  async close(): Promise<void> {
    await this.pool?.end();
    this.pool = undefined;
    this.poolPromise = undefined;
  }
}
