import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { LifecycleWorkflowParams } from "@/slack/types";
import { upsertSlackUser } from "@/db/models/users";
import { isAdminChannel } from "@/db/models/app-configs";
import { getBotUserId } from "@/wrappers/slack";

// ---------------------------------------------------------------------------
// Pure per-event handlers — exported for unit testing (mirrors classifyEvent).
// Every write is idempotent: Workflow steps retry and Slack redelivers events.
// ---------------------------------------------------------------------------

/** team_join → register the new user (flags stay default; reconcile owns them). */
export async function handleTeamJoin(
  params: LifecycleWorkflowParams
): Promise<void> {
  if (!params.userId) return;
  await upsertSlackUser({
    slackUserId: params.userId,
    displayName: params.displayName ?? null
  });
}

/**
 * Joining the admin channel ⇒ administering the agents; leaving it ⇒ not.
 *
 * The flag written is the same one reconcile derives from that channel's
 * membership, so the two writers agree by construction and the nightly run is
 * the backstop if an event is ever missed. This is the one place a membership
 * event writes a `slack_users` flag rather than only the id — deliberately,
 * because here the flag *is* the membership, and leaving it to reconcile would
 * tell somebody who just joined that they administer nothing until tomorrow.
 */
async function setAdminStanding(
  params: LifecycleWorkflowParams,
  botUserId: string | null,
  isAdmin: boolean
): Promise<void> {
  if (!params.channelId || !params.userId) return;
  if (botUserId && params.userId === botUserId) return; // bot's own join
  if (!(await isAdminChannel(params.channelId))) return; // not it — no-op
  await upsertSlackUser({ slackUserId: params.userId, isOrgAdmin: isAdmin });
}

/** Joining the admin channel ⇒ administering the agents. */
export async function handleMemberJoined(
  params: LifecycleWorkflowParams,
  botUserId: string | null
): Promise<void> {
  await setAdminStanding(params, botUserId, true);
}

/** Leaving the admin channel ⇒ no longer administering the agents. */
export async function handleMemberLeft(
  params: LifecycleWorkflowParams,
  botUserId: string | null
): Promise<void> {
  await setAdminStanding(params, botUserId, false);
}

// ---------------------------------------------------------------------------
// Workflow — thin dispatcher of idempotent steps over the handlers above.
// ---------------------------------------------------------------------------

/**
 * Durable, retriable handler for non-agent lifecycle events. The gatekeeper
 * triggers one instance per Slack `event_id`. Writes the D1 registry (users and
 * their admin standing); reconcile (cron) is the convergence backstop.
 */
export class LifecycleWorkflow extends WorkflowEntrypoint<
  Env,
  LifecycleWorkflowParams
> {
  async run(event: WorkflowEvent<LifecycleWorkflowParams>, step: WorkflowStep) {
    const { type, subtype } = event.payload;

    // Wrap the whole run so a failing step surfaces with detail. Without this,
    // a step whose retries are exhausted bubbles up as Cloudflare's opaque
    // "workflow" exception log (just the workflow name, no cause). The Slack
    // calls inside the steps (getBotUserId) and the D1 writes throw on transient
    // errors that are otherwise invisible. We log the real cause, then rethrow
    // to preserve retry/backoff.
    try {
      switch (type) {
        case "team_join":
          await step.do("team-join", () => handleTeamJoin(event.payload));
          return;

        case "member_joined_channel":
          await step.do("member-joined", async () => {
            const botUserId = await getBotUserId();
            await handleMemberJoined(event.payload, botUserId);
          });
          return;

        case "member_left_channel":
          await step.do("member-left", async () => {
            const botUserId = await getBotUserId();
            await handleMemberLeft(event.payload, botUserId);
          });
          return;

        default:
          // message_changed / message_deleted edits — no registry impact.
          await step.do("noop-message-edit", async () => {
            console.log("LifecycleWorkflow: no-op lifecycle event", {
              instanceId: event.instanceId,
              type,
              subtype
            });
          });
          return;
      }
    } catch (err) {
      console.error("[lifecycle] workflow run failed", {
        instanceId: event.instanceId,
        type,
        subtype,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      });
      throw err;
    }
  }
}
