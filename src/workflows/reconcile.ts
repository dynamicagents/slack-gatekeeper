import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { ADMIN_CHANNEL_NAME } from "@/config";
import {
  upsertSlackUser,
  markUserDeleted,
  listActiveSlackUserIds
} from "@/db/models/users";
import {
  getAdminChannelId,
  setAdminChannelId,
  getSlackTeamId,
  setSlackTeamId
} from "@/db/models/app-configs";
import {
  upsertSlackChannel,
  getSlackChannelIdByName
} from "@/db/models/channels";
import {
  iterateSlackUsers,
  iterateSlackChannels,
  fetchChannelMemberIds,
  getBotUserId,
  getBotInfo
} from "@/wrappers/slack";

export interface ReconcileResult {
  channelsUpserted: number;
  usersUpserted: number;
  usersDeactivated: number;
  /** True only when the Slack team_id anchor was pinned for the first time. */
  teamIdBootstrapped: boolean;
}

export interface TeamIdAnchorResult {
  teamIdBootstrapped: boolean;
  drifted: boolean;
}

export interface ChannelSyncResult {
  channelsUpserted: number;
}

export interface AdminChannelResult {
  channelId: string | null;
}

export interface UserSyncResult {
  usersUpserted: number;
  usersDeactivated: number;
}

type ReconcileWorkflowPayload = Record<string, never>;

/**
 * Team-id anchor — Trust-On-First-Use (TOFU). On mismatch, log loudly and
 * abort reconcile without throwing so Workflow retries are not wasted.
 */
export async function anchorTeamId(): Promise<TeamIdAnchorResult> {
  const result: TeamIdAnchorResult = {
    teamIdBootstrapped: false,
    drifted: false
  };

  const { teamId: liveTeamId } = await getBotInfo();
  if (!liveTeamId) return result;

  const pinned = await getSlackTeamId();
  if (pinned === null) {
    await setSlackTeamId(liveTeamId);
    result.teamIdBootstrapped = true;
    console.log("[reconcile] Slack team_id anchored (first run)", {
      teamId: liveTeamId
    });
    return result;
  }

  if (pinned !== liveTeamId) {
    result.drifted = true;
    console.error(
      `[reconcile] FATAL: bot token has drifted to a different Slack workspace. ` +
        `This worker's state is permanently bound to team_id=${pinned}. ` +
        `All channel IDs, user IDs, and auth assumptions belong to that workspace. ` +
        `Continuing would silently corrupt the registry. ` +
        `Deploy a brand-new Worker for the new workspace — see README for migration guidance.`,
      { pinned, liveTeamId }
    );
  }

  return result;
}

/** Upsert every named Slack channel into D1 from a single conversations.list pass. */
export async function syncChannels(): Promise<ChannelSyncResult> {
  let channelsUpserted = 0;
  for await (const c of iterateSlackChannels()) {
    await upsertSlackChannel({ channelId: c.id, name: c.name });
    channelsUpserted++;
  }
  return { channelsUpserted };
}

/**
 * Resolve the admin channel from the D1 channel registry (populated by
 * syncChannels in the prior step). Writes only on change.
 *
 * Returns the channel the deployment is *actually* administered from: the name
 * lookup when it finds one, and otherwise the id already stored. The fallback is
 * load-bearing. The stored pointer is an id and a Slack rename keeps a channel's
 * id, so between renaming {@link ADMIN_CHANNEL_NAME} here and renaming the
 * channel in Slack — in either order — the name resolves to nothing while the
 * pointer is still right. Returning `null` there would hand {@link syncUsers} an
 * empty membership and strip every user's admin standing until the names agreed
 * again.
 *
 * Never clears the pointer, for the same reason: a name that resolves to nothing
 * is a deployment mid-rename, not an instruction to leave the agents
 * unadministered.
 */
export async function resolveAdminChannel(): Promise<AdminChannelResult> {
  const stored = await getAdminChannelId();
  const byName = await getSlackChannelIdByName(ADMIN_CHANNEL_NAME);
  if (byName && byName !== stored) {
    await setAdminChannelId(byName);
  }
  return { channelId: byName ?? stored };
}

/**
 * Sync users + owner/admin flags + deactivation sweep.
 *
 * `isOrgAdmin` is the admin channel's membership, convergently: every user in
 * `users.list` is written with whether they are in it, so this one pass both
 * grants and revokes, and it is what repairs a membership event the lifecycle
 * workflow never saw. The bot is excluded from it the way the lifecycle handler
 * skips its own join — the app being in the channel is not the app
 * administering itself.
 *
 * An unresolved admin channel (`null`) would revoke everyone, so
 * {@link resolveAdminChannel} is careful never to return one while a pointer is
 * stored.
 */
export async function syncUsers(
  adminChannelId: string | null
): Promise<UserSyncResult> {
  const result: UserSyncResult = {
    usersUpserted: 0,
    usersDeactivated: 0
  };

  const adminIds = adminChannelId
    ? await fetchChannelMemberIds(adminChannelId)
    : new Set<string>();
  const botUserId = await getBotUserId();
  if (botUserId) adminIds.delete(botUserId);

  const activeBefore = await listActiveSlackUserIds();
  const seen = new Set<string>();
  for await (const u of iterateSlackUsers()) {
    seen.add(u.id);
    await upsertSlackUser({
      slackUserId: u.id,
      displayName: u.displayName,
      isPrimaryOwner: u.isPrimaryOwner,
      isOrgAdmin: adminIds.has(u.id),
      deleted: u.deleted
    });
    result.usersUpserted++;
  }

  for (const id of activeBefore) {
    if (!seen.has(id)) {
      await markUserDeleted(id, true);
      result.usersDeactivated++;
    }
  }

  return result;
}

/** Durable, retriable reconcile runner with granular retry boundaries. */
export class ReconcileWorkflow extends WorkflowEntrypoint<
  Env,
  ReconcileWorkflowPayload
> {
  async run(
    event: WorkflowEvent<ReconcileWorkflowPayload>,
    step: WorkflowStep
  ) {
    const result: ReconcileResult = {
      channelsUpserted: 0,
      usersUpserted: 0,
      usersDeactivated: 0,
      teamIdBootstrapped: false
    };

    // Wrap the whole run so a failing step surfaces with detail. Without this,
    // a step whose retries are exhausted bubbles up as Cloudflare's opaque
    // "workflow" exception log (just the workflow name, no cause). Slack API
    // calls inside the steps throw on transient errors (rate limits, timeouts)
    // and on missing scopes — those are the usual culprits and are otherwise
    // invisible. We log the real cause, then rethrow to preserve retry/backoff.
    try {
      const anchor = await step.do("anchor-team-id", () => anchorTeamId());
      result.teamIdBootstrapped = anchor.teamIdBootstrapped;
      if (anchor.drifted) return result;

      const channels = await step.do("sync-channels", () => syncChannels());
      result.channelsUpserted = channels.channelsUpserted;

      // One step, not two: syncUsers writes each user's admin standing from
      // this channel's membership, which is the whole of what a separate
      // roster-diffing step used to do.
      const admin = await step.do("resolve-admin-channel", () =>
        resolveAdminChannel()
      );
      const users = await step.do("sync-users", () =>
        syncUsers(admin.channelId)
      );
      result.usersUpserted = users.usersUpserted;
      result.usersDeactivated = users.usersDeactivated;

      return result;
    } catch (err) {
      console.error("[reconcile] workflow run failed", {
        instanceId: event.instanceId,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      });
      throw err;
    }
  }
}
