import { describe, expect, it } from "vitest";
import { runStreamingCommand } from "./streaming-command.js";

function isResult(line: string): boolean {
  try {
    return (JSON.parse(line) as { type?: string }).type === "result";
  } catch {
    return false;
  }
}

describe("runStreamingCommand", () => {
  it("terminates a lingering process after receiving the terminal event", async () => {
    const started = Date.now();
    const result = await runStreamingCommand(process.execPath, [
      "-e",
      "console.log(JSON.stringify({type:'result'})); setInterval(() => {}, 1000)",
    ], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      maxBufferBytes: 1024 * 1024,
      terminalLine: isResult,
      terminalGraceMs: 10,
    });

    expect(result.stdout).toContain('"type":"result"');
    expect(result.terminatedAfterTerminalLine).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("allows a command to exit normally before a terminal event", async () => {
    const result = await runStreamingCommand(process.execPath, ["-e", "console.log('done')"], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      maxBufferBytes: 1024 * 1024,
      terminalLine: isResult,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("done");
    expect(result.terminatedAfterTerminalLine).toBe(false);
  });

  it("terminates a command at the configured timeout", async () => {
    const result = await runStreamingCommand(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000)",
    ], {
      cwd: process.cwd(),
      timeoutMs: 50,
      maxBufferBytes: 1024 * 1024,
      terminalLine: isResult,
      killGraceMs: 50,
    });

    expect(result.timedOut).toBe(true);
    expect(result.terminatedAfterTerminalLine).toBe(false);
  });
});
