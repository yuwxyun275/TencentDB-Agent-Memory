import { createHash } from "node:crypto";

export function evaluationSessionId(
  evalRunId: string,
  taskId: string,
  mode: string,
  attempt: number,
): string {
  const digest = createHash("sha1")
    .update(`${evalRunId}:${taskId}:${attempt}`)
    .digest("hex")
    .slice(0, 16);
  return `topic4-${mode}-${digest}`;
}
