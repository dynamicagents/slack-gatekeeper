import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../client";
import * as schema from "../schema";
import { getAdminDisplayName, getAdminIconUrl } from "./app-configs";
import { sanitizeDisplayName } from "@/util/slack-text";
import { DEFAULT_TASK_DEADLINE_SECONDS } from "@/config";

/**
 * What `agents.workspace_id` and `agent_channels.workspace_id` are written with.
 *
 * Both columns are `NOT NULL` and nothing reads either one: the gatekeeper has a
 * single scope, and the migration that drops them rebuilds both tables. Until
 * then every insert names this, because a schema change and the code that stops
 * needing it cannot land in the same deploy — migrations are applied before the
 * new Worker is published, so the live one has to tolerate the new schema.
 *
 * Delete this with those columns, not before.
 */
const LEGACY_WORKSPACE_ID = 0;

export type AgentRow = typeof schema.agents.$inferSelect;
/**
 * Where an agent runs: `local` is one of this Worker's own core tenants (see
 * `src/agents/worker.ts`), `remote` is reached over HTTP at its endpoint.
 */
export type AgentKind = AgentRow["kind"];
export type NotifyOn = AgentRow["notifyOn"];

export interface RegisterAgentInput {
  name: string;
  kind: AgentKind;
  displayName?: string | null;
  /** Required: custom agents are remote and addressed by this HTTP endpoint. */
  a2aEndpoint: string;
  /**
   * Required (no default): which agent to address at that endpoint.
   *
   * One origin serves several agents over a single A2A endpoint, so the
   * endpoint alone does not identify one. Non-empty for every kind — built-ins
   * carry their own (`admin`, `onboarding`) rather than a placeholder.
   */
  tenantId: string;
  /** Required (no default): when the agent is woken — mention vs every message. */
  notifyOn: NotifyOn;
  /**
   * This agent's processing-leg budget in seconds. Optional *here* only so the
   * fallback lives in exactly one place: omitted, the row is written with
   * {@link DEFAULT_TASK_DEADLINE_SECONDS}. The column itself has no database
   * default, and the stored value is never null — an agent always has a limit —
   * so no reader has to coalesce.
   */
  taskDeadlineSeconds?: number;
  /** Pinned AgentCard signing identity (custom agents; verified at registration). */
  cardSigningJku?: string | null;
  cardSigningKid?: string | null;
  /** Gatekeeper-hosted, admin-generated avatar URL (never sourced from the AgentCard). */
  iconUrl?: string | null;
}

/** Patch for `updateAgent` — only provided fields are written. */
export interface UpdateAgentPatch {
  displayName?: string | null;
  iconUrl?: string | null;
  a2aEndpoint?: string;
  tenantId?: string;
  enabled?: boolean;
  notifyOn?: NotifyOn;
  /**
   * New leg budget in seconds. Absent leaves the stored value alone, like every
   * other field here; there is no way to clear it, because "no deadline" is not a
   * state an agent can be in. Resetting means passing the default explicitly.
   *
   * The new value applies to tasks started after the change. A task already being
   * watched keeps the deadline it started with — the ReactionWorkflow reads an
   * agent's budget once, when it first sees the task.
   */
  taskDeadlineSeconds?: number;
  cardSigningJku?: string | null;
  cardSigningKid?: string | null;
}

/**
 * Insert a new agent row. Caller is responsible for uniqueness checks.
 *
 * `displayName` is sanitized here, at the write, so no unsafe name can enter the
 * table in the first place — see {@link sanitizeDisplayName}. This is the last
 * writer in the path, and the admin tools reject a *human-chosen* name outright
 * rather than silently rewriting it; sanitizing here covers the names the gatekeeper
 * does not control (a remote agent's own A2A card).
 */
export async function registerAgent(
  input: RegisterAgentInput
): Promise<AgentRow> {
  const db = getDb();
  const rows = await db
    .insert(schema.agents)
    .values({
      name: input.name.trim().toLowerCase(),
      kind: input.kind,
      displayName: sanitizeDisplayName(input.displayName ?? "") || null,
      iconUrl: input.iconUrl?.trim() || null,
      a2aEndpoint: input.a2aEndpoint,
      tenantId: input.tenantId,
      notifyOn: input.notifyOn,
      // Always written explicitly: the column has no database default, so the
      // config constant is the one place the default is decided — and a write
      // path that forgets it fails on NOT NULL rather than storing an hour nobody
      // chose.
      taskDeadlineSeconds:
        input.taskDeadlineSeconds ?? DEFAULT_TASK_DEADLINE_SECONDS,
      workspaceId: LEGACY_WORKSPACE_ID,
      cardSigningJku: input.cardSigningJku ?? null,
      cardSigningKid: input.cardSigningKid ?? null
    })
    .returning();
  return rows[0];
}

/** Attach an agent to a channel (idempotent). */
export async function attachAgentChannel(input: {
  agentName: string;
  channelId: string;
}): Promise<void> {
  const db = getDb();
  await db
    .insert(schema.agentChannels)
    .values({
      agentName: input.agentName,
      channelId: input.channelId,
      workspaceId: LEGACY_WORKSPACE_ID
    })
    .onConflictDoNothing();
}

export async function getAgent(name: string): Promise<AgentRow | null> {
  const db = getDb();
  const rows = await db
    .select()
    .from(schema.agents)
    .where(eq(schema.agents.name, name))
    .limit(1);
  return rows[0] ?? null;
}

/** How an agent presents in Slack: `chat.postMessage`'s `username` + `icon_url`. */
export interface AgentRenderIdentity {
  /** Never null — the display name, falling back to the machine name. */
  displayName: string;
  /** Null = Slack renders the default bot icon. */
  iconUrl: string | null;
}

/**
 * Resolve how `agent` should render when posting.
 *
 * For every agent this is just its registry row — except the admin. `agents.name`
 * is the primary key, so the admin's row is the one the migrations seeded and
 * cannot be edited through the admin tools; the name and avatar it chooses for
 * itself are config values instead (written by `self_set_avatar` /
 * `self_set_display_name`). Reading the row directly renders it as the seeded
 * "Admin Agent" with no avatar, so every path that posts as an agent must come
 * through here.
 */
export async function agentRenderIdentity(
  agent: AgentRow
): Promise<AgentRenderIdentity> {
  // Names are safe by construction here: every writer sanitizes (registerAgent,
  // updateAgent, setAdminDisplayName), so nothing needs defanging at render.
  const row: AgentRenderIdentity = {
    displayName: agent.displayName ?? agent.name,
    iconUrl: agent.iconUrl ?? null
  };
  // Both fields, in the order dispatch routes on them: `kind` decides built-in
  // or remote, `tenantId` decides *which* built-in (see `isBuiltin` in
  // `src/a2a/dispatch.ts`). Tenant alone would be the wrong question here — a
  // tenant id names an agent at *its own* endpoint, registration accepts any
  // string, and a remote agent whose operator happens to call it `admin` would
  // then post its replies and its human-in-the-loop prompts under the name and
  // avatar this deployment's admin chose for itself.
  if (agent.kind !== "local" || agent.tenantId !== "admin") return row;

  const [displayName, iconUrl] = await Promise.all([
    getAdminDisplayName(),
    getAdminIconUrl()
  ]);
  return {
    displayName: displayName || row.displayName,
    iconUrl: iconUrl || row.iconUrl
  };
}

export async function listAgents(): Promise<AgentRow[]> {
  const db = getDb();
  return db.select().from(schema.agents);
}

/** Enabled agents configured for a channel, used for context default routing. */
export async function getAgentsForChannel(
  channelId: string
): Promise<AgentRow[]> {
  const db = getDb();
  const rows = await db
    .select({ agent: schema.agents })
    .from(schema.agentChannels)
    .innerJoin(
      schema.agents,
      eq(schema.agentChannels.agentName, schema.agents.name)
    )
    .where(
      and(
        eq(schema.agentChannels.channelId, channelId),
        eq(schema.agents.enabled, true)
      )
    );
  return rows.map((r) => r.agent);
}

/** Check if a specific agent is configured and enabled for a channel. */
export async function getAgentInChannel(
  channelId: string,
  agentName: string
): Promise<AgentRow | null> {
  const db = getDb();
  const rows = await db
    .select({ agent: schema.agents })
    .from(schema.agentChannels)
    .innerJoin(
      schema.agents,
      eq(schema.agentChannels.agentName, schema.agents.name)
    )
    .where(
      and(
        eq(schema.agentChannels.channelId, channelId),
        eq(schema.agentChannels.agentName, agentName),
        eq(schema.agents.enabled, true)
      )
    )
    .limit(1);
  return rows[0]?.agent ?? null;
}

/** Channel ids this agent is attached to (via agent_channels). */
export async function getAgentChannels(agentName: string): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .select({ channelId: schema.agentChannels.channelId })
    .from(schema.agentChannels)
    .where(eq(schema.agentChannels.agentName, agentName));
  return rows.map((r) => r.channelId);
}

/** Channel ids for a set of agents in one query (avoids N+1 in list paths). */
export async function listChannelsForAgents(
  agentNames: string[]
): Promise<{ agentName: string; channelId: string }[]> {
  const db = getDb();
  if (agentNames.length === 0) return [];
  return db
    .select({
      agentName: schema.agentChannels.agentName,
      channelId: schema.agentChannels.channelId
    })
    .from(schema.agentChannels)
    .where(inArray(schema.agentChannels.agentName, agentNames));
}

/**
 * Update mutable fields of an agent. Only provided patch fields are written.
 * `displayName` is sanitized on the way in for the same reason as in
 * {@link registerAgent}.
 */
export async function updateAgent(
  name: string,
  patch: UpdateAgentPatch
): Promise<AgentRow | null> {
  const db = getDb();
  const rows = await db
    .update(schema.agents)
    .set({
      ...(patch.displayName !== undefined
        ? { displayName: sanitizeDisplayName(patch.displayName ?? "") || null }
        : {}),
      ...(patch.iconUrl !== undefined
        ? { iconUrl: patch.iconUrl?.trim() || null }
        : {}),
      ...(patch.a2aEndpoint !== undefined
        ? { a2aEndpoint: patch.a2aEndpoint }
        : {}),
      ...(patch.tenantId !== undefined ? { tenantId: patch.tenantId } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.notifyOn !== undefined ? { notifyOn: patch.notifyOn } : {}),
      ...(patch.taskDeadlineSeconds !== undefined
        ? { taskDeadlineSeconds: patch.taskDeadlineSeconds }
        : {}),
      ...(patch.cardSigningJku !== undefined
        ? { cardSigningJku: patch.cardSigningJku }
        : {}),
      ...(patch.cardSigningKid !== undefined
        ? { cardSigningKid: patch.cardSigningKid }
        : {}),
      updatedAt: sql`(unixepoch())`
    })
    .where(eq(schema.agents.name, name))
    .returning();
  return rows[0] ?? null;
}

/**
 * Delete an agent and everything that references it. `agents.name` is the FK
 * parent of `agent_channels`, `agent_tasks`, `hitl_forms` and `hitl_requests`, all declared
 * `ON DELETE no action` — and D1 *does* enforce foreign keys, so every child
 * has to go first or the parent delete is rejected outright.
 *
 * One `batch` so it is all-or-nothing: run as separate statements, a rejected
 * parent delete leaves the agent registered but stripped of its channels —
 * present in the registry and unreachable from Slack.
 */
export async function unregisterAgent(name: string): Promise<void> {
  const db = getDb();
  await db.batch([
    db
      .delete(schema.agentChannels)
      .where(eq(schema.agentChannels.agentName, name)),
    db.delete(schema.agentTasks).where(eq(schema.agentTasks.agentName, name)),
    db.delete(schema.hitlForms).where(eq(schema.hitlForms.agentName, name)),
    db
      .delete(schema.hitlRequests)
      .where(eq(schema.hitlRequests.agentName, name)),
    db.delete(schema.agents).where(eq(schema.agents.name, name))
  ]);
}

/** Detach an agent from a channel. */
export async function detachAgentChannel(
  agentName: string,
  channelId: string
): Promise<void> {
  const db = getDb();
  await db
    .delete(schema.agentChannels)
    .where(
      and(
        eq(schema.agentChannels.agentName, agentName),
        eq(schema.agentChannels.channelId, channelId)
      )
    );
}
