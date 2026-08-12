import { describe, expect, it } from "vitest";
import { evaluationSessionId } from "./eval-session.js";

describe("evaluationSessionId", () => {
  it("isolates independent repetitions of the same task and strategy", () => {
    const first = evaluationSessionId("run-a", "repo__issue-1", "runtime_context", 1);
    const second = evaluationSessionId("run-b", "repo__issue-1", "runtime_context", 1);

    expect(first).not.toBe(second);
    expect(first).toBe(evaluationSessionId("run-a", "repo__issue-1", "runtime_context", 1));
    expect(first).toMatch(/^topic4-runtime_context-[0-9a-f]{16}$/);
  });
});
