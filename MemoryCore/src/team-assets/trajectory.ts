import { createHash } from "node:crypto";
import type { NormalizedTrajectory, TrajectoryEvent } from "./types.js";

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function messageContent(value: unknown): string {
  if (!Array.isArray(value)) return stringify(value);
  return value.map((block) => {
    if (typeof block === "string") return block;
    if (!block || typeof block !== "object") return stringify(block);
    const item = block as Record<string, unknown>;
    if (typeof item.text === "string") return item.text;
    if (item.type === "tool_use") return stringify({ name: item.name, input: item.input });
    if (item.type === "tool_result") return messageContent(item.content);
    return "";
  }).filter(Boolean).join("\n");
}

function roleOf(value: unknown, fallback: TrajectoryEvent["role"]): TrajectoryEvent["role"] {
  return value === "user" || value === "assistant" || value === "tool" || value === "system" ? value : fallback;
}

function stableTrajectoryId(raw: unknown): string {
  return `trajectory-${createHash("sha256").update(stringify(raw)).digest("hex").slice(0, 16)}`;
}

/** Normalizes SWE-agent, OpenHands-style events, and OpenAI message traces. */
export function normalizeTrajectory(raw: Record<string, unknown>): NormalizedTrajectory {
  const trajectoryId = String(raw.instance_id ?? raw.trajectory_id ?? raw.id ?? stableTrajectoryId(raw));
  const events: TrajectoryEvent[] = [];
  const add = (event: Omit<TrajectoryEvent, "eventId"> & { eventId?: string }) => {
    if (!event.content.trim()) return;
    events.push({ ...event, eventId: event.eventId ?? `event-${events.length + 1}` });
  };

  const trajectory = Array.isArray(raw.trajectory) ? raw.trajectory : null;
  if (trajectory) {
    trajectory.forEach((entry, index) => {
      const step = (entry ?? {}) as Record<string, unknown>;
      const response = stringify(step.response ?? step.thought);
      if (response) add({ eventId: `step-${index + 1}-assistant`, role: "assistant", content: response, metadata: { step: index + 1 } });
      const action = stringify(step.action ?? step.tool_call);
      if (action) add({
        eventId: `step-${index + 1}-action`,
        role: "assistant",
        content: action,
        toolName: typeof step.tool_name === "string" ? step.tool_name : undefined,
        toolInput: step.action ?? step.tool_call,
        metadata: { step: index + 1 },
      });
      const observation = stringify(step.observation ?? step.result);
      if (observation) add({
        eventId: `step-${index + 1}-observation`,
        role: "tool",
        content: observation,
        toolOutput: step.observation ?? step.result,
        exitCode: typeof step.exit_code === "number" ? step.exit_code : undefined,
        metadata: { step: index + 1 },
      });
    });
  }

  const messages = Array.isArray(raw.messages) ? raw.messages : Array.isArray(raw.query) ? raw.query : null;
  if (events.length === 0 && messages) {
    messages.forEach((entry, index) => {
      const message = (entry ?? {}) as Record<string, unknown>;
      const firstToolCall = Array.isArray(message.tool_calls)
        ? message.tool_calls[0] as Record<string, unknown> | undefined
        : undefined;
      const toolFunction = firstToolCall?.function as Record<string, unknown> | undefined;
      const content = messageContent(message.content ?? message.message ?? message.text);
      const toolCallContent = toolFunction
        ? stringify({ name: toolFunction.name, arguments: toolFunction.arguments })
        : messageContent(message.tool_calls);
      add({
        eventId: String(message.id ?? `message-${index + 1}`),
        role: roleOf(message.role, "user"),
        content: content || toolCallContent,
        toolName: typeof message.name === "string"
          ? message.name
          : typeof toolFunction?.name === "string"
            ? toolFunction.name
            : undefined,
        toolInput: message.tool_input ?? toolFunction?.arguments ?? message.tool_calls,
        toolOutput: message.tool_output,
        exitCode: typeof message.exit_code === "number" ? message.exit_code : undefined,
        timestamp: typeof message.timestamp === "string" ? message.timestamp : undefined,
      });
    });
  }

  const rawEvents = Array.isArray(raw.events) ? raw.events : null;
  if (events.length === 0 && rawEvents) {
    rawEvents.forEach((entry, index) => {
      const event = (entry ?? {}) as Record<string, unknown>;
      const source = String(event.source ?? event.role ?? "").toLowerCase();
      const role = source.includes("agent") || source.includes("assistant")
        ? "assistant"
        : source.includes("tool") || event.observation != null
          ? "tool"
          : source.includes("system")
            ? "system"
            : "user";
      add({
        eventId: String(event.id ?? `event-${index + 1}`),
        role,
        content: stringify(event.message ?? event.content ?? event.action ?? event.observation),
        toolName: typeof event.tool_name === "string" ? event.tool_name : undefined,
        toolInput: event.action,
        toolOutput: event.observation,
        exitCode: typeof event.exit_code === "number" ? event.exit_code : undefined,
        timestamp: typeof event.timestamp === "string" ? event.timestamp : undefined,
      });
    });
  }

  const acceptedPatch = typeof raw.accepted_patch === "string" ? raw.accepted_patch : undefined;
  const acceptedTestPatch = typeof raw.accepted_test_patch === "string" ? raw.accepted_test_patch : undefined;
  if (acceptedPatch) {
    add({
      eventId: "accepted-patch",
      role: "tool",
      toolName: "accepted_historical_patch",
      content: acceptedPatch,
      exitCode: raw.resolved === true ? 0 : undefined,
    });
  }
  if (acceptedTestPatch) {
    add({
      eventId: "accepted-test-patch",
      role: "tool",
      toolName: "accepted_historical_test_patch",
      content: acceptedTestPatch,
      exitCode: raw.resolved === true ? 0 : undefined,
    });
  }

  return {
    trajectoryId,
    repository: typeof raw.repo === "string" ? raw.repo : typeof raw.repository === "string" ? raw.repository : undefined,
    issue: typeof raw.problem_statement === "string" ? raw.problem_statement : typeof raw.issue === "string" ? raw.issue : undefined,
    version: typeof raw.base_commit === "string" ? raw.base_commit : typeof raw.version === "string" ? raw.version : undefined,
    events,
    patch: acceptedPatch ?? (typeof raw.patch === "string" ? raw.patch : typeof raw.model_patch === "string" ? raw.model_patch : undefined),
    resolved: typeof raw.resolved === "boolean"
      ? raw.resolved
      : typeof raw.reward === "number"
        ? raw.reward > 0
        : undefined,
    metadata: Object.fromEntries(
      Object.entries(raw).filter(([key]) => ![
        "trajectory", "messages", "query", "events", "accepted_patch", "accepted_test_patch",
        "patch", "test_patch", "model_patch",
      ].includes(key)),
    ),
  };
}

export function parseTrajectoryText(text: string): NormalizedTrajectory[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const rows = JSON.parse(trimmed) as Record<string, unknown>[];
    if (rows.length > 0 && rows.every((row) => typeof row.role === "string" && "content" in row)) {
      return [normalizeTrajectory({ messages: rows })];
    }
    return rows.map(normalizeTrajectory);
  }
  try {
    const row = JSON.parse(trimmed) as Record<string, unknown>;
    return [normalizeTrajectory(row)];
  } catch {
    return trimmed
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => normalizeTrajectory(JSON.parse(line) as Record<string, unknown>));
  }
}
