import { describe, expect, it, vi } from "vitest";
import { MemoryAssetEventBus, type AssetEventBus } from "./event-bus.js";
import { OutboxRelay, type OutboxRepository } from "./outbox-relay.js";
import type { OutboxEventRecord } from "./types.js";
import { AssetPipelineWorker, MemoryProcessedEventStore } from "./worker.js";

function record(attempts = 1): OutboxEventRecord {
  return {
    eventId: "event-1", aggregateType: "team_asset", aggregateId: "asset-1",
    eventType: "asset_projection_upserted", teamId: "team-1", projectId: "project-1",
    payload: {}, attempts, createdAt: new Date(0).toISOString(),
  };
}

function repository(records: OutboxEventRecord[]): OutboxRepository & Record<string, ReturnType<typeof vi.fn>> {
  return {
    claimOutbox: vi.fn(async () => records),
    markOutboxPublished: vi.fn(async () => undefined),
    markOutboxFailed: vi.fn(async () => undefined),
  };
}

describe("production asset event pipeline", () => {
  it("publishes an outbox record then processes it once", async () => {
    const repo = repository([record()]);
    const bus = new MemoryAssetEventBus();
    const relay = new OutboxRelay(repo, bus);
    const handler = vi.fn(async () => ({ indexed: true }));
    const worker = new AssetPipelineWorker(bus, new MemoryProcessedEventStore(), handler, { blockMs: 0 });

    expect(await relay.runOnce()).toMatchObject({ claimed: 1, published: 1 });
    expect(await worker.runOnce()).toMatchObject({ received: 1, processed: 1 });
    expect(handler).toHaveBeenCalledOnce();
    expect(await worker.runOnce()).toMatchObject({ received: 0 });
  });

  it("uses the direct Outbox path when Redis Streams is unavailable", async () => {
    const repo = repository([record()]);
    const failingBus: AssetEventBus = {
      publish: vi.fn(async () => { throw new Error("redis unavailable"); }),
      read: vi.fn(async () => []), ack: vi.fn(async () => undefined),
      deadLetter: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    };
    const fallback = vi.fn(async () => undefined);
    const relay = new OutboxRelay(repo, failingBus, { directFallback: fallback });

    expect(await relay.runOnce()).toMatchObject({ directFallbacks: 1, failed: 0 });
    expect(fallback).toHaveBeenCalledOnce();
    expect(repo.markOutboxPublished).toHaveBeenCalledWith("event-1");
  });

  it("moves poison events to a dead-letter stream after the retry limit", async () => {
    const bus = new MemoryAssetEventBus();
    await bus.publish({
      eventId: "event-bad", eventType: "bad", aggregateId: "asset-bad",
      teamId: "team-1", projectId: "project-1", payloadRef: "mysql-outbox://event-bad",
      attempt: 5, occurredAt: new Date(0).toISOString(),
    });
    const worker = new AssetPipelineWorker(
      bus,
      new MemoryProcessedEventStore(),
      async () => { throw new Error("invalid payload"); },
      { maxAttempts: 5, blockMs: 0 },
    );

    expect(await worker.runOnce()).toMatchObject({ failed: 1, dead: 1 });
    expect(bus.deadLetters).toHaveLength(1);
  });

  it("requeues a failed event with an incremented attempt", async () => {
    const bus = new MemoryAssetEventBus();
    await bus.publish({
      eventId: "event-retry", eventType: "retry", aggregateId: "asset-retry",
      teamId: "team-1", projectId: "project-1", payloadRef: "mysql-outbox://event-retry",
      attempt: 1, occurredAt: new Date(0).toISOString(),
    });
    let calls = 0;
    const worker = new AssetPipelineWorker(
      bus,
      new MemoryProcessedEventStore(),
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("temporary failure");
        return { recovered: true };
      },
      { maxAttempts: 3, blockMs: 0 },
    );

    expect(await worker.runOnce()).toMatchObject({ failed: 1, dead: 0 });
    expect(await worker.runOnce()).toMatchObject({ processed: 1 });
    expect(calls).toBe(2);
    expect(bus.deadLetters).toHaveLength(0);
  });
});
