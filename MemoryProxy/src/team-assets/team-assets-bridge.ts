import type { Context } from "hono";
import { TeamAssetsInjector } from "../injection/injectors/team-assets-injector.js";
import type { AgentContext } from "../injection/types.js";
import { currentProxyTraceId } from "../observability.js";
import type { ProxyConfig } from "../types.js";

interface BridgeRequest {
  query?: unknown;
  team_id?: unknown;
  project_id?: unknown;
  task_id?: unknown;
  agent_id?: unknown;
  repository?: unknown;
  branch?: unknown;
  version?: unknown;
  paths?: unknown;
  token_budget?: unknown;
  max_assets?: unknown;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Direct CodeBuddy/JIT bridge for team-asset context. It reuses the same
 * injector as the automatic pre-task path, while keeping user credentials at
 * the Proxy boundary instead of exposing Core's service token to the CLI.
 */
export function createTeamAssetsBridgeHandler(config: ProxyConfig) {
  return async (c: Context): Promise<Response> => {
    const body: BridgeRequest = await c.req.json<BridgeRequest>().catch(() => ({}));
    const query = text(body.query);
    const teamId = text(body.team_id) ?? c.req.header("x-team-id");
    const projectId = text(body.project_id) ?? c.req.header("x-project-id");
    const taskId = text(body.task_id) ?? c.req.header("x-task-id");
    const agentId = text(body.agent_id) ?? c.req.header("x-agent-id") ?? "codebuddy";
    const userKey = c.req.header("x-tdai-user-key");
    const serviceId = c.req.header("x-tdai-service-id") ?? config.coreSkill.serviceId;

    if (!query || !teamId || !taskId || !userKey) {
      return c.json({
        code: 400,
        message: "query, team_id, task_id and x-tdai-user-key are required",
      }, 400);
    }

    const injector = new TeamAssetsInjector({
      core: config.coreSkill,
      tokenBudget: typeof body.token_budget === "number" ? body.token_budget : 1_200,
      maxAssets: typeof body.max_assets === "number" ? body.max_assets : 6,
    });
    const ctx: AgentContext = {
      messages: [
        { role: "system", blocks: [{ type: "text", content: "system" }] },
        { role: "user", blocks: [{ type: "text", content: `<user_query>${query}</user_query>` }] },
      ],
      requestParams: {},
      metadata: {
        protocol: "openai",
        traceId: currentProxyTraceId() ?? "",
        keyId: "team-assets-bridge",
        modelId: "context-only",
        stream: false,
        agentSource: "codebuddy",
        spaceId: serviceId,
        custom: {
          userKey,
          session: {
            team_id: teamId,
            project_id: projectId,
            task_id: taskId,
            agent_id: agentId,
            space_id: serviceId,
          },
          codingContext: {
            projectId,
            repository: text(body.repository),
            branch: text(body.branch),
            version: text(body.version),
            paths: Array.isArray(body.paths)
              ? body.paths.filter((item): item is string => typeof item === "string")
              : undefined,
          },
        },
      },
    };
    const blocks = await injector.execute(ctx);
    const block = blocks[0];
    return c.json({
      code: 0,
      data: {
        trace_id: currentProxyTraceId(),
        markdown: block?.content ?? "",
        selected_assets: block?.metadata?.assetIds ?? [],
        estimated_tokens: block?.metadata?.estimatedTokens ?? 0,
        cache_status: block?.metadata?.cacheStatus ?? "disabled",
      },
    });
  };
}
