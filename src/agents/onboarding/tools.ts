import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { env } from "cloudflare:workers";
import type { UserAuthContext } from "@/auth";
import {
  type AgentRow,
  listAgents,
  listChannelsForAgents
} from "@/db/models/agents";
import { getAdminChannelId } from "@/db/models/app-configs";
import { getSlackUser } from "@/db/models/users";

/**
 * Onboarding concierge tools — a single consolidated, **read-only** `directory_read`
 * tool (no tool proliferation, matching the admin pattern). Operations:
 *   - `agents` — the agents a caller can reach, and the channels they live in
 *   - `health` — on-demand registry status for the caller
 *
 * `health` self-scopes to the caller's `UserAuthContext`. There is no deny (the
 * concierge serves everyone). `directory_read` never writes, and
 * `trigger_reconcile` only asks for a sync the nightly cron runs anyway.
 *
 * Logic is split from the AI-SDK wiring so it unit-tests without an LLM.
 */
export interface OnboardingToolDeps {
  ctx: UserAuthContext | null;
}

type ToolResult = Record<string, unknown>;

function shapeAgent(a: AgentRow, channels: string[]): ToolResult {
  return {
    name: a.name,
    kind: a.kind,
    displayName: a.displayName,
    channels
  };
}

// ---------------------------------------------------------------------------
// Pure handlers (exported for tests).
// ---------------------------------------------------------------------------

/**
 * Every enabled agent — built-ins + custom — surfaced to any caller. Agent names
 * and the channels they live in are routing info, not secrets: a name mention
 * only routes in a channel the admin already allowed, so showing the directory
 * is what lets the concierge route members to the right place.
 */
export async function directoryAgents(): Promise<ToolResult> {
  const enabled = (await listAgents()).filter((a) => a.enabled);
  const channelsByAgent = await listChannelsForAgents(
    enabled.map((a) => a.name)
  );
  const byAgent = new Map<string, string[]>();
  for (const { agentName, channelId } of channelsByAgent) {
    const entry = byAgent.get(agentName);
    if (entry) entry.push(channelId);
    else byAgent.set(agentName, [channelId]);
  }
  return {
    agents: enabled.map((a) => shapeAgent(a, byAgent.get(a.name) ?? []))
  };
}

/** On-demand status for the caller, computed live from the registry. */
export async function directoryHealth(
  deps: OnboardingToolDeps
): Promise<ToolResult> {
  if (!deps.ctx) {
    return {
      registered: false,
      note: "I can't identify your Slack user yet. Try again shortly — new users are picked up by the next directory sync."
    };
  }
  const user = await getSlackUser(deps.ctx.slackUserId);
  const registered = user != null && !user.deleted;
  const enabledAgentCount = (await listAgents()).filter(
    (a) => a.enabled
  ).length;

  return {
    registered,
    enabledAgentCount,
    // Whether the caller administers the agents, and whether the gatekeeper has
    // resolved the channel that decides it — the two things worth being able to
    // read back from a DM.
    administersAgents: deps.ctx.isOrgAdmin,
    adminChannelConfigured: (await getAdminChannelId()) != null,
    note: registered
      ? undefined
      : "You're not registered yet — the next directory sync (reconcile) will pick you up; admin powers follow from your admin-channel membership."
  };
}

// ---------------------------------------------------------------------------
// AI-SDK tool wiring — thin wrapper over the handlers above.
// ---------------------------------------------------------------------------

export type DirectoryReadArgs = {
  operation: "agents" | "health";
};

async function directoryRead(
  deps: OnboardingToolDeps,
  args: DirectoryReadArgs
): Promise<ToolResult> {
  switch (args.operation) {
    case "agents":
      return directoryAgents();
    case "health":
      return directoryHealth(deps);
  }
}

/**
 * Start a reconcile run. Open to anyone who can DM the concierge: the run is
 * idempotent, and the same one starts every night regardless.
 */
export async function triggerReconcile(): Promise<ToolResult> {
  const instance = await env.RECONCILE_WORKFLOW.create({});
  return {
    triggered: true,
    instanceId: instance.id
  };
}

/**
 * Build the onboarding concierge's tool set. The caller is resolved per call,
 * from the registry, because the person behind an instance can gain or lose
 * admin standing between one message and the next.
 */
export function buildOnboardingTools(deps: {
  caller: () => Promise<UserAuthContext | null>;
}): ToolSet {
  return {
    directory_read: tool({
      description:
        "Read-only directory lookups for routing and status. " +
        "operation=agents lists agents you can reach (and the channels they're in); " +
        "operation=health reports whether you're registered, whether you administer " +
        "the agents, and basic system status.",
      inputSchema: z.object({
        operation: z.enum(["agents", "health"])
      }),
      execute: async (args) => directoryRead({ ctx: await deps.caller() }, args)
    }),
    trigger_reconcile: tool({
      description:
        "Trigger an asynchronous reconcile workflow run to sync Slack reality into the registry.",
      inputSchema: z.object({}),
      execute: () => triggerReconcile()
    })
  };
}
