import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamAssetsInjector } from "../team-assets-injector.js";
import type { AgentContext } from "../../types.js";

function context(userKey = "user-key"): AgentContext {
  return {
    messages: [
      { role: "system", blocks: [{ type: "text", content: "system" }] },
      { role: "user", blocks: [{ type: "text", content: "<user_query>Fix stale auth cache</user_query>" }] },
    ],
    requestParams: {},
    metadata: {
      protocol: "openai",
      traceId: "trace-1",
      keyId: "key-1",
      modelId: "deepseek-v4-flash",
      stream: true,
      agentSource: "codebuddy",
      spaceId: "default",
      custom: {
        userKey,
        session: { team_id: "team-1", task_id: "task-1", agent_id: "agent-1", space_id: "default" },
        codingContext: {
          repository: "org/repo",
          version: "v2",
          paths: ["src/auth/session.ts"],
        },
      },
    },
  };
}

describe("TeamAssetsInjector", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("injects the context package and records injected events", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 0,
        data: {
          taskId: "task-1",
          markdown: "<team_assets>[asset:ast-1] clear cache</team_assets>",
          selected: [{ assetId: "ast-1", estimatedTokens: 20 }],
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { event_id: "event-1" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const injector = new TeamAssetsInjector({
      core: { endpoint: "http://core", serviceToken: "token", serviceId: "default", timeoutMs: 1000 },
      tokenBudget: 500,
      maxAssets: 3,
    });

    const blocks = await injector.execute(context());
    expect(blocks).toHaveLength(1);
    expect(blocks[0].content).toContain("[asset:ast-1]");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/v3/meta/team-assets/context");
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toMatchObject({
      repository: "org/repo",
      version: "v2",
      paths: ["src/auth/session.ts"],
    });
    expect(String(fetchMock.mock.calls[1][0])).toContain("/v3/meta/team-assets/event/append");
  });

  it("does nothing without a user key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const injector = new TeamAssetsInjector({
      core: { endpoint: "http://core", serviceToken: "token", serviceId: "default", timeoutMs: 1000 },
    });
    expect(await injector.execute(context(""))).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
