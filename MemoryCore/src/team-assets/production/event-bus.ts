import type { AssetPipelineEvent } from "./types.js";

export interface StreamMessage {
  messageId: string;
  event: AssetPipelineEvent;
}

export interface AssetEventBus {
  publish(event: AssetPipelineEvent): Promise<string>;
  read(group: string, consumer: string, count: number, blockMs: number): Promise<StreamMessage[]>;
  ack(group: string, messageId: string): Promise<void>;
  deadLetter(message: StreamMessage, error: string): Promise<void>;
  close(): Promise<void>;
}

export class MemoryAssetEventBus implements AssetEventBus {
  private sequence = 0;
  private readonly messages: StreamMessage[] = [];
  private readonly acknowledged = new Set<string>();
  readonly deadLetters: Array<{ message: StreamMessage; error: string }> = [];

  async publish(event: AssetPipelineEvent): Promise<string> {
    const messageId = `${Date.now()}-${this.sequence++}`;
    this.messages.push({ messageId, event: structuredClone(event) });
    return messageId;
  }

  async read(_group: string, _consumer: string, count: number): Promise<StreamMessage[]> {
    return this.messages.filter((message) => !this.acknowledged.has(message.messageId)).slice(0, count);
  }

  async ack(_group: string, messageId: string): Promise<void> {
    this.acknowledged.add(messageId);
  }

  async deadLetter(message: StreamMessage, error: string): Promise<void> {
    this.deadLetters.push({ message, error });
    this.acknowledged.add(message.messageId);
  }

  async close(): Promise<void> {}
}

interface RedisStreamsLike {
  xgroup(...args: Array<string | number>): Promise<unknown>;
  xadd(...args: Array<string | number>): Promise<string>;
  xreadgroup(...args: Array<string | number>): Promise<unknown>;
  xack(stream: string, group: string, id: string): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect?(): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
}

export interface RedisAssetEventBusOptions {
  url: string;
  stream?: string;
  deadLetterStream?: string;
  maxLength?: number;
  client?: RedisStreamsLike;
}

function parseMessages(value: unknown): StreamMessage[] {
  if (!Array.isArray(value)) return [];
  const output: StreamMessage[] = [];
  for (const stream of value) {
    if (!Array.isArray(stream) || !Array.isArray(stream[1])) continue;
    for (const raw of stream[1]) {
      if (!Array.isArray(raw) || !Array.isArray(raw[1])) continue;
      const fields = raw[1] as string[];
      const eventIndex = fields.indexOf("event");
      if (eventIndex < 0 || !fields[eventIndex + 1]) continue;
      output.push({
        messageId: String(raw[0]),
        event: JSON.parse(fields[eventIndex + 1]) as AssetPipelineEvent,
      });
    }
  }
  return output;
}

export class RedisAssetEventBus implements AssetEventBus {
  private client?: RedisStreamsLike;
  private clientPromise?: Promise<RedisStreamsLike>;
  private readonly stream: string;
  private readonly deadLetterStream: string;
  private readonly maxLength: number;
  private readonly groups = new Set<string>();

  constructor(private readonly options: RedisAssetEventBusOptions) {
    this.client = options.client;
    this.stream = options.stream ?? "tdai:team-assets:events";
    this.deadLetterStream = options.deadLetterStream ?? "tdai:team-assets:events:dlq";
    this.maxLength = Math.max(1_000, options.maxLength ?? 100_000);
  }

  private async redis(): Promise<RedisStreamsLike> {
    if (this.client) return this.client;
    if (!this.clientPromise) {
      this.clientPromise = import("ioredis").then(({ default: Redis }) => {
        const client = new Redis(this.options.url, {
          lazyConnect: true,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 2,
          connectTimeout: 1_000,
          retryStrategy: () => null,
        }) as unknown as RedisStreamsLike;
        client.on?.("error", () => undefined);
        this.client = client;
        const connectable = client as RedisStreamsLike & { connect?: () => Promise<void> };
        return connectable.connect?.().then(() => client).catch((error) => {
          client.disconnect?.();
          if (this.client === client) this.client = undefined;
          throw error;
        }) ?? client;
      });
    }
    this.client = await this.clientPromise;
    return this.client;
  }

  private resetClient(): void {
    this.client?.disconnect?.();
    this.client = undefined;
    this.clientPromise = undefined;
    this.groups.clear();
  }

  private async ensureGroup(group: string): Promise<void> {
    if (this.groups.has(group)) return;
    try {
      await (await this.redis()).xgroup("CREATE", this.stream, group, "0", "MKSTREAM");
    } catch (error) {
      if (!String(error).includes("BUSYGROUP")) throw error;
    }
    this.groups.add(group);
  }

  async publish(event: AssetPipelineEvent): Promise<string> {
    try {
      return await (await this.redis()).xadd(
        this.stream, "MAXLEN", "~", this.maxLength, "*", "event_id", event.eventId, "event", JSON.stringify(event),
      );
    } catch (error) {
      this.resetClient();
      throw error;
    }
  }

  async read(group: string, consumer: string, count: number, blockMs: number): Promise<StreamMessage[]> {
    await this.ensureGroup(group);
    try {
      const value = await (await this.redis()).xreadgroup(
        "GROUP", group, consumer, "COUNT", Math.max(1, count), "BLOCK", Math.max(0, blockMs),
        "STREAMS", this.stream, ">",
      );
      return parseMessages(value);
    } catch (error) {
      this.resetClient();
      throw error;
    }
  }

  async ack(group: string, messageId: string): Promise<void> {
    await (await this.redis()).xack(this.stream, group, messageId);
  }

  async deadLetter(message: StreamMessage, error: string): Promise<void> {
    await (await this.redis()).xadd(
      this.deadLetterStream, "MAXLEN", "~", this.maxLength, "*",
      "event_id", message.event.eventId, "error", error.slice(0, 4_000), "event", JSON.stringify(message.event),
    );
  }

  async close(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
    this.resetClient();
  }
}
