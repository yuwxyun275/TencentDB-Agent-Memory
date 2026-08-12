import { createHash } from "node:crypto";
import { withSpan } from "../../core/report/trace-middleware.js";
import { runWithTraceContext } from "../../core/report/trace-propagation.js";
import type { AssetEventBus, StreamMessage } from "./event-bus.js";
import type { AssetPipelineEvent } from "./types.js";

export interface ProcessedEventStore {
  hasProcessed(group: string, eventId: string): Promise<boolean>;
  markProcessed(group: string, eventId: string, resultHash: string): Promise<void>;
}

export class MemoryProcessedEventStore implements ProcessedEventStore {
  private readonly processed = new Set<string>();

  async hasProcessed(group: string, eventId: string): Promise<boolean> {
    return this.processed.has(`${group}:${eventId}`);
  }

  async markProcessed(group: string, eventId: string): Promise<void> {
    this.processed.add(`${group}:${eventId}`);
  }
}

export interface AssetWorkerOptions {
  group?: string;
  consumer?: string;
  batchSize?: number;
  blockMs?: number;
  maxAttempts?: number;
}

export interface AssetWorkerResult {
  received: number;
  processed: number;
  duplicates: number;
  failed: number;
  dead: number;
}

export class AssetPipelineWorker {
  private readonly group: string;
  private readonly consumer: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly maxAttempts: number;

  constructor(
    private readonly bus: AssetEventBus,
    private readonly processedEvents: ProcessedEventStore,
    private readonly handler: (event: AssetPipelineEvent) => Promise<unknown>,
    options: AssetWorkerOptions = {},
  ) {
    this.group = options.group ?? "team-asset-workers";
    this.consumer = options.consumer ?? `worker-${process.pid}`;
    this.batchSize = Math.max(1, options.batchSize ?? 20);
    this.blockMs = Math.max(0, options.blockMs ?? 1_000);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  }

  async runOnce(): Promise<AssetWorkerResult> {
    const messages = await this.bus.read(this.group, this.consumer, this.batchSize, this.blockMs);
    const result: AssetWorkerResult = { received: messages.length, processed: 0, duplicates: 0, failed: 0, dead: 0 };
    for (const message of messages) await this.processMessage(message, result);
    return result;
  }

  private async processMessage(message: StreamMessage, result: AssetWorkerResult): Promise<void> {
    await runWithTraceContext(message.event.traceContext, () => withSpan("team_assets.worker.process", {
      "team_asset.event_id": message.event.eventId,
      "team_asset.event_type": message.event.eventType,
      "team_asset.team_id": message.event.teamId,
      "team_asset.project_id": message.event.projectId,
    }, async (span) => {
      if (await this.processedEvents.hasProcessed(this.group, message.event.eventId)) {
        await this.bus.ack(this.group, message.messageId);
        result.duplicates += 1;
        span.setAttribute("team_asset.worker.outcome", "duplicate");
        return;
      }
      try {
        const output = await this.handler(message.event);
        const resultHash = createHash("sha256").update(JSON.stringify(output ?? null)).digest("hex");
        await this.processedEvents.markProcessed(this.group, message.event.eventId, resultHash);
        await this.bus.ack(this.group, message.messageId);
        result.processed += 1;
        span.setAttribute("team_asset.worker.outcome", "processed");
      } catch (error) {
        result.failed += 1;
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        if (message.event.attempt >= this.maxAttempts) {
          await this.bus.deadLetter(message, error instanceof Error ? error.message : String(error));
          await this.bus.ack(this.group, message.messageId);
          result.dead += 1;
          span.setAttribute("team_asset.worker.outcome", "dead_letter");
        } else {
          await this.bus.publish({
            ...message.event,
            attempt: message.event.attempt + 1,
          });
          await this.bus.ack(this.group, message.messageId);
          span.setAttribute("team_asset.worker.outcome", "retry");
        }
      }
    }));
  }
}
