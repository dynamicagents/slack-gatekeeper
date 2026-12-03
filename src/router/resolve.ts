import type { AgentRow } from "@/db/models/agents";
import { getAgent, getAgentsForChannel } from "@/db/models/agents";
import { isAdminChannel } from "@/db/models/app-configs";
import { getSlackChannelName } from "@/db/models/channels";
import { findAllAgentNameMentions } from "./parse";

/** A resolved agent target plus the cleaned prompt. */
export interface ResolvedTarget {
  kind: "agent";
  agent: AgentRow;
  /** Original user text. */
  text: string;
  /** Display name of the channel, resolved once for the whole fan-out. */
  channelName: string | null;
}

export interface ResolveInput {
  channelId: string;
  text: string;
}

/** Slack DM channel ids start with `D` (`C` = channel, `G` = group). */
export function isDmChannel(channelId: string): boolean {
  return channelId.startsWith("D");
}

/**
 * Resolve which agents should receive a Slack message. The Gatekeeper no longer
 * decides who replies — it fans the turn out to every agent woken by the event
 * and each agent classifies internally whether to respond.
 *
 * Selection:
 *   - `channel_messages` agents on the channel → always.
 *   - `mention` agents on the channel → only when named (machine or display name).
 *   - The admin channel → `admin` built-in (always; it's a channel_messages agent).
 *   - DMs               → `onboarding` built-in (always; a DM is an implicit mention).
 * Returns an empty list when nothing applies — the caller stays silent.
 */
export async function resolveTargets(
  input: ResolveInput
): Promise<ResolvedTarget[]> {
  const text = input.text;
  const channelEntries = await getAgentsForChannel(input.channelId);
  const isAdmin = await isAdminChannel(input.channelId);
  const isDm = isDmChannel(input.channelId);
  const channelName = await getSlackChannelName(input.channelId);

  const byName = new Map<string, ResolvedTarget>();
  const add = (agent: AgentRow) => {
    if (!byName.has(agent.name))
      byName.set(agent.name, {
        kind: "agent",
        agent,
        text,
        channelName
      });
  };

  // Channel agents: proactive always; mention-only when named (machine or display).
  const mentionNames = channelEntries.flatMap((a) => {
    const names = [a.name];
    if (a.displayName) names.push(a.displayName);
    return names;
  });
  const mentioned = new Set(
    findAllAgentNameMentions(text, mentionNames).map((n) => n.toLowerCase())
  );
  for (const agent of channelEntries) {
    if (agent.notifyOn === "channel_messages") {
      add(agent);
      continue;
    }

    if (
      mentioned.has(agent.name) ||
      (agent.displayName != null &&
        mentioned.has(agent.displayName.toLowerCase()))
    ) {
      add(agent);
    }
  }

  // The admin channel → admin built-in (proactive co-worker). This is the first
  // of the three independent checks that keep the admin's tools inside its own
  // channel; dispatch and the mounted tenant are the other two.
  //
  // Its avatar and display name are NOT layered on here: the admin's are stored
  // apart from its shared registry row, and which to render is resolved at
  // delivery time (see `agentRenderIdentity`). Overriding the row here too would
  // be a second source of truth for the same thing.
  if (isAdmin) {
    const admin = await getAgent("admin");
    if (admin?.enabled) add(admin);
  }
  // DM → onboarding built-in (DM is an implicit mention).
  if (isDm) {
    const onboarding = await getAgent("onboarding");
    if (onboarding?.enabled) add(onboarding);
  }

  return [...byName.values()];
}
