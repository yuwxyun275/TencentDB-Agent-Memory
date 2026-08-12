import { spawn } from "node:child_process";

export interface StreamingCommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Optional stdin payload for commands whose prompts exceed OS argv limits. */
  input?: string;
  timeoutMs: number;
  maxBufferBytes: number;
  terminalLine: (line: string) => boolean;
  terminalGraceMs?: number;
  killGraceMs?: number;
}

export interface StreamingCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  terminatedAfterTerminalLine: boolean;
}

export async function runStreamingCommand(
  command: string,
  args: string[],
  options: StreamingCommandOptions,
): Promise<StreamingCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pendingLine = "";
    let timedOut = false;
    let terminalSeen = false;
    let terminatedAfterTerminalLine = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let terminationTimer: NodeJS.Timeout | undefined;
    let hardKillTimer: NodeJS.Timeout | undefined;

    const clearTimers = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (terminationTimer) clearTimeout(terminationTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
    };

    const terminate = (afterTerminalLine: boolean): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (afterTerminalLine) terminatedAfterTerminalLine = true;
      child.kill("SIGTERM");
      hardKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, options.killGraceMs ?? 2_000);
    };

    const inspectLines = (chunk: string): void => {
      pendingLine += chunk;
      const lines = pendingLine.split(/\r?\n/);
      pendingLine = lines.pop() ?? "";
      if (terminalSeen) return;
      for (const line of lines) {
        if (!line.trim() || !options.terminalLine(line)) continue;
        terminalSeen = true;
        terminationTimer = setTimeout(
          () => terminate(true),
          options.terminalGraceMs ?? 250,
        );
        break;
      }
    };

    const enforceBufferLimit = (): void => {
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) <= options.maxBufferBytes) return;
      terminate(false);
      clearTimers();
      reject(new Error(`command output exceeded ${options.maxBufferBytes} bytes`));
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      inspectLines(chunk);
      enforceBufferLimit();
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      enforceBufferLimit();
    });
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.once("close", (exitCode, signal) => {
      clearTimers();
      resolve({
        stdout,
        stderr,
        exitCode,
        signal,
        timedOut,
        terminatedAfterTerminalLine,
      });
    });

    if (options.input !== undefined) {
      child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
        // The command may exit after producing its terminal result while the
        // parent is still flushing a large prompt. EPIPE is harmless then.
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin?.end(options.input);
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate(false);
    }, options.timeoutMs);
  });
}
