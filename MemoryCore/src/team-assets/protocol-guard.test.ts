import { describe, expect, it } from "vitest";
import { auditCodingAgentProtocol } from "./protocol-guard.js";

function assistantTool(name: string, input: Record<string, unknown>): unknown {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", name, input }] },
  };
}

describe("coding-agent benchmark protocol guard", () => {
  it("allows local repository inspection and focused tests", () => {
    const audit = auditCodingAgentProtocol([
      assistantTool("Read", { file_path: "src/auth.py" }),
      assistantTool("Bash", { command: "git diff --check && pytest tests/test_auth.py" }),
    ]);

    expect(audit).toMatchObject({ passed: true, inspectedToolCalls: 2, blockedToolCalls: 0, violations: [] });
  });

  it("rejects web tools, network commands, and repository history access", () => {
    const audit = auditCodingAgentProtocol([
      assistantTool("WebSearch", { query: "upstream patch" }),
      assistantTool("Bash", { command: "curl https://example.com/patch.diff" }),
      assistantTool("Bash", { command: "git show HEAD~1:src/auth.py" }),
    ]);

    expect(audit.passed).toBe(false);
    expect(audit.violations.map((item) => item.code)).toEqual([
      "forbidden_tool",
      "network_command",
      "git_history_command",
    ]);
  });

  it("rejects dependency downloads and git network access", () => {
    const audit = auditCodingAgentProtocol([
      assistantTool("Bash", { command: "python -m pip install -e ." }),
      assistantTool("Bash", { command: "pnpm install" }),
      assistantTool("Bash", { command: "git ls-remote origin" }),
    ]);

    expect(audit.passed).toBe(false);
    expect(audit.violations.map((item) => item.code)).toEqual([
      "network_command",
      "network_command",
      "network_command",
    ]);
  });

  it("does not flag forbidden words that only appear in non-Bash tool input", () => {
    const audit = auditCodingAgentProtocol([
      assistantTool("Read", { file_path: "docs/curl-and-git-show.md" }),
      assistantTool("Grep", { pattern: "requests.get" }),
    ]);

    expect(audit.passed).toBe(true);
  });

  it("does not count a command denied by the benchmark PreToolUse hook as executed leakage", () => {
    const audit = auditCodingAgentProtocol([
      {
        type: "assistant",
        message: {
          content: [{
            type: "tool_use",
            id: "blocked-1",
            name: "Bash",
            input: { command: "git log --oneline -5" },
          }],
        },
      },
      {
        type: "user",
        message: {
          content: [{
            type: "tool_result",
            tool_use_id: "blocked-1",
            content: [{ type: "text", text: "Error: Benchmark protocol blocks Git history." }],
          }],
        },
      },
    ]);

    expect(audit).toMatchObject({ passed: true, inspectedToolCalls: 1, blockedToolCalls: 1, violations: [] });
  });
});
