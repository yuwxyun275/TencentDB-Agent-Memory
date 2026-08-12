import { describe, expect, it } from "vitest";
import { reconstructPostToolUse } from "./runtime-hook-replay.js";

describe("runtime hook replay", () => {
  it("pairs CodeBuddy tool uses with their results", () => {
    const events = [
      { message: { content: [{ type: "tool_use", id: "call-1", name: "Read", input: { file_path: "/repo/a.py" } }] } },
      { message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "def f(): pass" }] } },
      { message: { content: [{ type: "tool_use", id: "call-2", name: "Edit", input: { file_path: "/repo/a.py" } }] } },
      { message: { content: [{ type: "tool_result", tool_use_id: "call-2", content: "ok" }] } },
    ];
    expect(reconstructPostToolUse(events, "/repo")).toEqual([{
      session_id: "offline-replay",
      cwd: "/repo",
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/repo/a.py" },
      tool_response: "def f(): pass",
    }]);
  });
});
