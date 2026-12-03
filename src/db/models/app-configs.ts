import { eq, sql, and } from "drizzle-orm";
import { getDb } from "../client";
import * as schema from "../schema";
import { sanitizeDisplayName } from "@/util/slack-text";

/**
 * The deployment's key/value configuration store — one scope, because there is
 * one deployment: a Worker is bound to a single Slack workspace for good (see
 * `anchorTeamId`), and the gatekeeper no longer partitions anything below it.
 *
 * The table it writes is still `workspace_configs`, whose primary key is
 * `(workspace_id, key)`. Nothing scopes by that column any more, so every write
 * here names {@link CONFIG_SCOPE} and every read matches it; the column, and
 * this constant with it, are dropped by the migration that rebuilds the table as
 * a key/value store. Keeping the column satisfied rather than removing it now is
 * what lets this release deploy over the live Worker: migrations are applied
 * before the new code is published, so the schema either release runs against
 * has to suit both.
 */
const CONFIG_SCOPE = 0;

// ---------------------------------------------------------------------------
// Key namespaces
// ---------------------------------------------------------------------------

/**
 * Keys the admin agent manages at runtime. Unlike {@link SystemConfigKeys},
 * these are exposed through admin tools and intentionally mutable by it.
 */
const OperatorConfigKeys = {
  /**
   * JSON array of approved domain patterns for remote (custom) A2A agents.
   * Each entry covers that domain and all its subdomains. An absent or empty
   * array means no remote agents are approved (deny-all). Managed via the
   * `agents_domains_add` / `agents_domains_remove` admin tools.
   */
  REMOTE_AGENT_ALLOWED_DOMAINS: "remote_agent_allowed_domains",
  /**
   * Public URL of the admin agent's avatar, generated via Workers AI and served
   * from the avatar Durable Object (`/icons/admin/{key}`). Read by the delivery
   * boundary to override the shared `admin` registry row's `iconUrl`. Managed
   * via the `self_set_avatar` admin tool.
   */
  ADMIN_ICON_URL: "admin_icon_url",
  /**
   * Display name of the admin agent, set by the admin itself via the
   * `self_set_display_name` tool, and read by the delivery boundary to override
   * the row's `displayName`. Write it only through {@link setAdminDisplayName},
   * which sanitizes it.
   */
  ADMIN_DISPLAY_NAME: "admin_display_name"
} as const;

/**
 * Keys written only by internal system code (reconcile, first-request
 * discovery). Not exposed through admin tools: writing one through
 * {@link setConfig} is an intentional operator override, not routine
 * configuration. Keep custom keys out of this namespace to avoid colliding with
 * them.
 */
export const SystemConfigKeys = {
  /**
   * The Slack `team_id` this worker is anchored to. Written once by the first
   * successful reconcile (Trust-On-First-Use); never overwritten by reconcile
   * thereafter. Compared against every incoming `/slack/events` `team_id`.
   */
  SLACK_TEAM_ID: "slack_team_id",
  /**
   * The public origin (scheme + host) of this deployed worker. Auto-discovered
   * on the first inbound `/slack/events` request and cached in the module scope
   * for the isolate's lifetime. Written to D1 once per isolate cold-start so the
   * Message Workflow (which has no `Request` in scope) can read it for JWT signing.
   * Updates automatically when Cloudflare recycles isolates after a domain change.
   */
  PUBLIC_URL: "public_url",
  /**
   * Slack channel id of the one admin channel — the channel named by
   * `ADMIN_CHANNEL_NAME` (`src/config.ts`), resolved to an id by reconcile.
   * Membership of it is the admin permission, so this row is what every
   * admin-channel check reads (see {@link isAdminChannel}).
   *
   * Stored as an id rather than resolved by name per request: a channel keeps
   * its id through a Slack rename, so the pointer survives one, and the hot path
   * costs a single keyed read.
   */
  ADMIN_CHANNEL_ID: "admin_channel_id"
} as const;

export type SystemConfigKey =
  (typeof SystemConfigKeys)[keyof typeof SystemConfigKeys];

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/**
 * Upsert a config value.
 * Calling this on a system key from outside internal code is intentional only
 * for deliberate operator overrides (e.g. resetting the team anchor after an
 * intentional Slack-workspace migration).
 */
export async function setConfig(key: string, value: string): Promise<void> {
  const db = getDb();
  await db
    .insert(schema.workspaceConfigs)
    .values({ workspaceId: CONFIG_SCOPE, key, value })
    .onConflictDoUpdate({
      target: [
        schema.workspaceConfigs.workspaceId,
        schema.workspaceConfigs.key
      ],
      set: { value, updatedAt: sql`(unixepoch())` }
    });
}

/**
 * Read a config value.
 * Returns `null` when the row does not exist (absence = unset).
 */
export async function getConfig(key: string): Promise<string | null> {
  const db = getDb();
  const rows = await db
    .select({ value: schema.workspaceConfigs.value })
    .from(schema.workspaceConfigs)
    .where(
      and(
        eq(schema.workspaceConfigs.workspaceId, CONFIG_SCOPE),
        eq(schema.workspaceConfigs.key, key)
      )
    )
    .limit(1);
  return rows[0]?.value ?? null;
}

/**
 * Remove a config entry entirely (absence = unset).
 * No-op if the row does not exist.
 */
export async function unsetConfig(key: string): Promise<void> {
  const db = getDb();
  await db
    .delete(schema.workspaceConfigs)
    .where(
      and(
        eq(schema.workspaceConfigs.workspaceId, CONFIG_SCOPE),
        eq(schema.workspaceConfigs.key, key)
      )
    );
}

// ---------------------------------------------------------------------------
// System config helpers
// ---------------------------------------------------------------------------

export async function getSlackTeamId(): Promise<string | null> {
  return getConfig(SystemConfigKeys.SLACK_TEAM_ID);
}

export async function setSlackTeamId(teamId: string): Promise<void> {
  return setConfig(SystemConfigKeys.SLACK_TEAM_ID, teamId);
}

export async function getPublicUrl(): Promise<string | null> {
  return getConfig(SystemConfigKeys.PUBLIC_URL);
}

export async function setPublicUrl(url: string): Promise<void> {
  return setConfig(SystemConfigKeys.PUBLIC_URL, url);
}

export async function getAdminChannelId(): Promise<string | null> {
  return getConfig(SystemConfigKeys.ADMIN_CHANNEL_ID);
}

export async function setAdminChannelId(channelId: string): Promise<void> {
  return setConfig(SystemConfigKeys.ADMIN_CHANNEL_ID, channelId);
}

/**
 * Whether `channelId` is the admin channel — the question behind every
 * admin-channel check, in one place so there is one answer.
 *
 * The admin tools have no permission check of their own: being able to post in
 * this channel is the permission (see `src/agents/admin/tools.ts`). So this
 * decides who administers every agent, and it is deliberately an equality test
 * against a stored id and nothing else — no name matching, no prefix, and
 * `false` while the pointer is unset, which leaves the admin unreachable rather
 * than reachable from somewhere unintended.
 */
export async function isAdminChannel(channelId: string): Promise<boolean> {
  const adminChannelId = await getAdminChannelId();
  return adminChannelId !== null && adminChannelId === channelId;
}

// ---------------------------------------------------------------------------
// Operator config helpers
// ---------------------------------------------------------------------------

/**
 * Read the list of approved remote agent domains. Returns an empty array if not
 * configured (which means no remote agents are approved — deny-all semantics
 * enforced in `validateRemoteEndpoint`).
 */
export async function getAllowedRemoteAgentDomains(): Promise<string[]> {
  const raw = await getConfig(OperatorConfigKeys.REMOTE_AGENT_ALLOWED_DOMAINS);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export async function setAllowedRemoteAgentDomains(
  domains: string[]
): Promise<void> {
  return setConfig(
    OperatorConfigKeys.REMOTE_AGENT_ALLOWED_DOMAINS,
    JSON.stringify(domains)
  );
}

/** Read the admin agent's avatar URL (null = use the default bot icon). */
export async function getAdminIconUrl(): Promise<string | null> {
  return getConfig(OperatorConfigKeys.ADMIN_ICON_URL);
}

/** Set (upsert) the admin agent's avatar URL. */
export async function setAdminIconUrl(url: string): Promise<void> {
  return setConfig(OperatorConfigKeys.ADMIN_ICON_URL, url);
}

/**
 * Read the admin agent's display name (null = use the registry row's default).
 */
export async function getAdminDisplayName(): Promise<string | null> {
  return getConfig(OperatorConfigKeys.ADMIN_DISPLAY_NAME);
}

/**
 * Set (upsert) the admin agent's display name. The **only** writer of this key:
 * it sanitizes the name (see {@link sanitizeDisplayName}) so a stored name can
 * never carry a Slack command sequence into a message. Writing the key through
 * the generic {@link setConfig} bypasses that and is not allowed.
 */
export async function setAdminDisplayName(displayName: string): Promise<void> {
  return setConfig(
    OperatorConfigKeys.ADMIN_DISPLAY_NAME,
    sanitizeDisplayName(displayName)
  );
}
