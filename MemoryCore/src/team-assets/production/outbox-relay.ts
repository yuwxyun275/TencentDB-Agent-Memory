import { withSpan } from "../../core/report/trace-middleware.js";
import { runWithTraceContext, serializeTraceContext } from "../../core/report/trace-propagation.js";
import type { AssetEventBus } from "./event-bus.js";
import type { AssetPipelineEvent, OutboxEventRecord } from "./types.js";

export interface OutboxRepository {
  claimOutbox(batchSize: number, leaseSeconds: number): Promise<OutboxEventRecord[]>;
  markOutboxPublished(eventId: string): Promise<void>;
  markOutboxFailed(eventId: string, error: string, retryDelaySeconds: number, dead: boolean): Promise<void>;
}

export interface OutboxRelayOptions {
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  retryDelaySeconds?: number;
  /** Executes synchronously when Redis is unavailable. */
  directFallback?: (event: AssetPipelineEvent) => Promise<void>;
}

export interface OutboxRelayResult {
  claimed: number;
  published: number;
  directFallbacks: number;
  failed: number;
  dead: number;
}

function storedTraceContext(record: OutboxEventRecord): Record<string, unknown> | undefined {
  const value = record.payload._trace_context;
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function toPipelineEvent(record: OutboxEventRecord): AssetPipelineEvent {
  return {
    eventId: record.eventId,
    eventType: record.eventType,
    aggregateId: record.aggregateId,
    teamId: record.teamId,
    projectId: record.projectId,
    payloadRef: `mysql-outbox://${record.eventId}`,
    attempt: record.attempts,
    occurredAt: record.createdAt,
    traceContext: serializeTraceContext(),
  };
}

export class OutboxRelay {
  private readonly batchSize: number;
  private readonly leaseSeconds: number;
  private readonly maxAttempts: number;
  private readonly retryDelaySeconds: number;

  constructor(
    private readonly repository: OutboxRepository,
    private readonly bus: AssetEventBus,
    private readonly options: OutboxRelayOptions = {},
  ) {
    this.batchSize = Math.max(1, options.batchSize ?? 100);
    this.leaseSeconds = Math.max(1, options.leaseSeconds ?? 30);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8);
    this.retryDelaySeconds = Math.max(0, options.retryDelaySeconds ?? 5);
  }

  async runOnce(): Promise<OutboxRelayResult> {
    return withSpan("team_assets.outbox.relay", {}, async (span) => {
      const records = await this.repository.claimOutbox(this.batchSize, this.leaseSeconds);
      const result: OutboxRelayResult = { claimed: records.length, published: 0, directFallbacks: 0, failed: 0, dead: 0 };
      for (const record of records) {
        await runWithTraceContext(storedTraceContext(record), () => withSpan("team_assets.outbox.publish", {
          "team_asset.event_id": record.eventId,
          "team_asset.event_type": record.eventType,
          "team_asset.team_id": record.teamId,
          "team_asset.project_id": record.projectId,
        }, async (eventSpan) => {
          const event = toPipelineEvent(record);
          try {
            await this.bus.publish(event);
            await this.repository.markOutboxPublished(record.eventId);
            result.published += 1;
            eventSpan.setAttribute("team_asset.outbox.outcome", "published");
          } catch (publishError) {
            try {
              if (!this.options.directFallback) throw publishError;
              await this.options.directFallback(event);
              await this.repository.markOutboxPublished(record.eventId);
              result.directFallbacks += 1;
              eventSpan.setAttribute("team_asset.outbox.outcome", "direct_fallback");
            } catch (error) {
              const dead = record.attempts >= this.maxAttempts;
              await this.repository.markOutboxFailed(
                record.eventId,
                error instanceof Error ? error.message : String(error),
                this.retryDelaySeconds * Math.max(1, record.attempts),
                dead,
              );
              result.failed += 1;
              if (dead) result.dead += 1;
              eventSpan.setAttribute("team_asset.outbox.outcome", dead ? "dead" : "retry");
              eventSpan.recordException(error instanceof Error ? error : new Error(String(error)));
            }
          }
        }));
      }
      span.setAttribute("team_asset.outbox.claimed", result.claimed);
      span.setAttribute("team_asset.outbox.published", result.published);
      span.setAttribute("team_asset.outbox.direct_fallbacks", result.directFallbacks);
      span.setAttribute("team_asset.outbox.failed", result.failed);
      return result;
    });
  }
}
