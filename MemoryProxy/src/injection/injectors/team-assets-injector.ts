import type { CoreSkillConfig } from "../../types.js";
import { extractUserQueryText } from "../../common/user-query-extractor.js";
import { getLastUserMessage, getMessageText } from "../context.js";
import { HOOK_PRIORITY, type AgentContext, type ContextBlock, type InjectionHook } from "../types.js";

interface ContextItem {
  assetId: string;
  estimatedTokens: number;
}

interface ContextPackage {
  taskId: string;
  markdown: string;
  selected: ContextItem[];
}

interface Envelope<T> {
  code: number;
  data?: T;
  message?: string;
}

export interface TeamAssetsInjectorConfig {
  core: CoreSkillConfig;
  tokenBudget?: number;
  maxAssets?: number;
}

export class TeamAssetsInjector implements InjectionHook {
  id = "team-assets-injector";
  point = "system.suffix" as const;
  anchor = { slot: "task_context", relation: "inside_append" as const };
  priority = HOOK_PRIORITY.MEMORY + 50;
  description = "Inject a minimal, permission-filtered team asset context package.";
  cacheStrategy = "none" as const;

  constructor(private readonly config: TeamAssetsInjectorConfig) {}

  async execute(ctx: AgentContext): Promise<ContextBlock[]> {
    const custom = ctx.metadata.custom as Record<string, unknown> | undefined;
    const session = custom?.session as {
      team_id?: string;
      task_id?: string;
      agent_id?: string;
      space_id?: string;
    } | undefined;
    const userKey = typeof custom?.userKey === "string" ? custom.userKey : undefined;
    const coding = custom?.codingContext as {
      repository?: string;
      branch?: string;
      version?: string;
      paths?: string[];
    } | undefined;
    const lastUser = getLastUserMessage(ctx);
    const query = lastUser ? extractUserQueryText(getMessageText(lastUser)) : "";
    if (!session?.team_id || !session.task_id || !userKey || !query) return [];

    const serviceId = session.space_id || ctx.metadata.spaceId || this.config.core.serviceId;
    const result = await this.post<ContextPackage>("/v3/meta/team-assets/context", userKey, serviceId, {
      task_id: session.task_id,
      team_id: session.team_id,
      agent_id: session.agent_id,
      query,
      repository: coding?.repository,
      branch: coding?.branch,
      version: coding?.version,
      paths: coding?.paths,
      token_budget: this.config.tokenBudget ?? 1200,
      max_assets: this.config.maxAssets ?? 6,
    });
    if (!result?.markdown || result.selected.length === 0) return [];

    await Promise.all(result.selected.map((item) => this.post(
      "/v3/meta/team-assets/event/append",
      userKey,
      serviceId,
      {
        asset_id: item.assetId,
        task_id: result.taskId,
        event_type: "injected",
        actor_type: "system",
        actor_id: ctx.metadata.agentSource || "codebuddy-proxy",
        trace_id: ctx.metadata.traceId,
        token_cost: item.estimatedTokens,
      },
    )));

    return [{
      type: "text",
      content: result.markdown,
      metadata: {
        source: this.id,
        assetIds: result.selected.map((item) => item.assetId),
        tokenBudget: this.config.tokenBudget ?? 1200,
      },
    }];
  }

  private async post<T = unknown>(path: string, userKey: string, serviceId: string, body: unknown): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.core.timeoutMs);
    try {
      const response = await fetch(`${this.config.core.endpoint.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.config.core.serviceToken}`,
          "x-tdai-service-id": serviceId,
          "x-tdai-user-key": userKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const envelope = await response.json() as Envelope<T>;
      return envelope.code === 0 && envelope.data ? envelope.data : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
