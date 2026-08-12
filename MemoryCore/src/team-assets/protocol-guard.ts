export interface CodingAgentProtocolViolation {
  code: "forbidden_tool" | "network_command" | "git_history_command";
  tool: string;
  detail: string;
}

export interface CodingAgentProtocolAudit {
  passed: boolean;
  inspectedToolCalls: number;
  blockedToolCalls: number;
  violations: CodingAgentProtocolViolation[];
}

const FORBIDDEN_TOOLS = new Set(["websearch", "webfetch"]);
const NETWORK_COMMAND = /(?:^|[;&|]\s*)(?:curl|wget)\b|\b(?:requests\.(?:get|post)|urllib\.request|httpx\.(?:get|post)|aiohttp|socket\.create_connection)\b|\b(?:python\s+-m\s+)?pip(?:3)?\s+install\b|\b(?:npm|pnpm|yarn|bun)\s+(?:install|add)\b|\b(?:brew|apt(?:-get)?|conda|cargo)\s+install\b|\bgo\s+install\b|\bgit(?:\s+-C\s+\S+)?\s+(?:clone|fetch|pull|ls-remote)\b/i;
const GIT_HISTORY_COMMAND = /\bgit(?:\s+-C\s+\S+)?\s+(?:log|show|blame|reflog|rev-list|fetch|pull)\b|\bgh\s+(?:api|pr|issue|repo|search)\b/i;

interface ToolUse {
  id?: string;
  name: string;
  input: Record<string, unknown>;
}

function collectToolUses(events: unknown[]): ToolUse[] {
  const tools: ToolUse[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "tool_use" && typeof record.name === "string") {
      tools.push({
        id: typeof record.id === "string" ? record.id : undefined,
        name: record.name,
        input: record.input && typeof record.input === "object"
          ? record.input as Record<string, unknown>
          : {},
      });
    }
    Object.values(record).forEach(visit);
  };
  events.forEach(visit);
  return tools;
}

function collectPreToolBlockedIds(events: unknown[]): Set<string> {
  const blocked = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "tool_result" && typeof record.tool_use_id === "string") {
      const content = JSON.stringify(record.content ?? "");
      if (/Benchmark protocol blocks/i.test(content)) blocked.add(record.tool_use_id);
    }
    Object.values(record).forEach(visit);
  };
  events.forEach(visit);
  return blocked;
}

/** Independent post-run guard for benchmark leakage and future-history access. */
export function auditCodingAgentProtocol(events: unknown[]): CodingAgentProtocolAudit {
  const tools = collectToolUses(events);
  const blockedIds = collectPreToolBlockedIds(events);
  const violations: CodingAgentProtocolViolation[] = [];
  for (const tool of tools) {
    if (tool.id && blockedIds.has(tool.id)) continue;
    const normalizedName = tool.name.toLowerCase();
    if (FORBIDDEN_TOOLS.has(normalizedName)) {
      violations.push({
        code: "forbidden_tool",
        tool: tool.name,
        detail: `${tool.name} is disabled by the frozen benchmark protocol`,
      });
      continue;
    }
    if (normalizedName !== "bash") continue;
    const command = typeof tool.input.command === "string" ? tool.input.command : "";
    if (NETWORK_COMMAND.test(command)) {
      violations.push({
        code: "network_command",
        tool: tool.name,
        detail: command.slice(0, 500),
      });
    }
    if (GIT_HISTORY_COMMAND.test(command)) {
      violations.push({
        code: "git_history_command",
        tool: tool.name,
        detail: command.slice(0, 500),
      });
    }
  }
  return {
    passed: violations.length === 0,
    inspectedToolCalls: tools.length,
    blockedToolCalls: blockedIds.size,
    violations,
  };
}
