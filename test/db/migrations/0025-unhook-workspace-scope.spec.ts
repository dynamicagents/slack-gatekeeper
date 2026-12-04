import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import {
  getAgent,
  getAgentChannels,
  registerAgent,
  unregisterAgent
} from "@/db/models/agents";
import { createAgentTask, getAgentTaskByToken } from "@/db/models/agent-tasks";
import { createHitlForm, getHitlForm } from "@/db/models/hitl-forms";
import { getConfig, setConfig, unsetConfig } from "@/db/models/app-configs";
import { applyPendingMigrations, useStorageReset } from "../../helpers/storage";
import { choiceForm } from "../../helpers/hitl";

// The schema as of the migration *before* the one under test: `workspace_id` on
// `agents` still `NOT NULL` behind a foreign key to `workspaces` and an index of
// its own, `workspace_configs` still keyed `(workspace_id, key)`, `hitl_requests`
// still holding rows. Everything here seeds onto that and then runs 0025 over it,
// which is the only way to see what it does to rows the code before it wrote.
useStorageReset({ through: "0024_collapse_workspaces_to_one_scope" });

/** A pre-0025 agent row: the column list #152's code writes, workspace and all. */
async function insertLegacyAgent(
  name: string,
  over: {
    workspaceId?: number;
    displayName?: string | null;
    iconUrl?: string | null;
    jku?: string | null;
  } = {}
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO agents
       (name, kind, display_name, icon_url, a2a_endpoint, tenant_id,
        card_signing_jku, card_signing_kid, enabled, notify_on,
        task_deadline_seconds, workspace_id, created_at, updated_at)
     VALUES (?, 'remote', ?, ?, 'https://example.com/' || ?, 'main', ?, ?, 1,
             'mention', 900, ?, 1700000000, 1700000001)`
  )
    .bind(
      name,
      over.displayName === undefined ? "Legacy Agent" : over.displayName,
      over.iconUrl === undefined ? "https://gw.example.com/icon.jpg" : over.iconUrl,
      name,
      // The card signing pin is a pair — a `jku` with no `kid` names no key — so
      // `kid` follows `jku` rather than being set independently.
      over.jku === undefined ? "https://agent.example.com/jwks.json" : over.jku,
      over.jku === undefined ? "key-1" : null,
      over.workspaceId ?? 0
    )
    .run();
}

/** PRAGMA table_info for one column of one table. */
async function columnInfo(
  table: string,
  column: string
): Promise<Record<string, unknown> | undefined> {
  const { results } = await env.DB.prepare(
    `PRAGMA table_info("${table}")`
  ).all<Record<string, unknown>>();
  return results.find((c) => c.name === column);
}

/** Index names on a table, implicit ones included. */
async function indexNames(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `PRAGMA index_list("${table}")`
  ).all<{ name: string }>();
  return results.map((i) => i.name);
}

/** Declared foreign keys of a table, as PRAGMA reports them. */
async function foreignKeys(
  table: string
): Promise<{ table: string; from: string; to: string }[]> {
  const { results } = await env.DB.prepare(
    `PRAGMA foreign_key_list("${table}")`
  ).all<{ table: string; from: string; to: string }>();
  return results.map(({ table: t, from, to }) => ({ table: t, from, to }));
}

async function tableNames(...names: string[]): Promise<string[]> {
  const list = names.map((n) => `'${n}'`).join(",");
  const { results } = await env.DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${list})`
  ).all<{ name: string }>();
  return results.map((r) => r.name).sort();
}

/** The stored `workspace_id` of an agent row, which no model reads any more. */
async function storedWorkspaceId(name: string): Promise<unknown> {
  const row = await env.DB.prepare(
    "SELECT workspace_id FROM agents WHERE name = ?"
  )
    .bind(name)
    .first<{ workspace_id: unknown }>();
  return row?.workspace_id;
}

beforeEach(async () => {
  // A second workspace, as the retired admin instance would have left it: 0001
  // seeds workspace 0, and `agents.workspace_id` is still a foreign key here, so
  // a row outside scope 0 needs its parent.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO workspaces (id, name) VALUES (1, 'ws1')"
  ).run();
  // `workspace_admins` holds a foreign key to each of them, so the user first.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO slack_users (slack_user_id, display_name) VALUES ('U_WS1_ADMIN', 'Retired Admin')"
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO workspace_admins (workspace_id, slack_user_id) VALUES (1, 'U_WS1_ADMIN')"
  ).run();

  await insertLegacyAgent("legacy-full", { workspaceId: 1 });
  // A second row carrying nulls everywhere the column list allows them, so the
  // copy is seen to preserve a null rather than coerce it.
  await insertLegacyAgent("legacy-sparse", {
    workspaceId: 0,
    displayName: null,
    iconUrl: null,
    jku: null
  });

  await env.DB.prepare(
    "INSERT INTO agent_channels (channel_id, agent_name, workspace_id, created_at) VALUES ('C_LEGACY', 'legacy-full', 1, 1700000002)"
  ).run();
  await env.DB.prepare(
    "INSERT INTO agent_channels (channel_id, agent_name, workspace_id) VALUES ('C_LEGACY', 'legacy-sparse', NULL)"
  ).run();

  await createAgentTask({
    token: "tok-legacy",
    taskId: "task-legacy",
    agentName: "legacy-full",
    channelId: "C_LEGACY",
    messageTs: "1700.1",
    replyThreadTs: null,
    eventId: "Ev_LEGACY",
    startedBy: "U1"
  });
  await createHitlForm({
    requestId: "req-legacy",
    token: "tok-legacy",
    taskId: "task-legacy",
    contextId: "C_LEGACY:1700.1",
    agentName: "legacy-full",
    channelId: "C_LEGACY",
    threadTs: "1700.1",
    request: choiceForm("req-legacy", "Approve?"),
    deadlineAt: 1700000600
  });

  // A prompt from before a prompt held a form, on the table 0025 empties.
  await env.DB.prepare(
    `INSERT INTO hitl_requests
       (request_id, token, context_id, agent_name, channel_id, request_kind,
        prompt_text, deadline_at)
     VALUES ('req-old', 'tok-legacy', 'C_LEGACY:1700.1', 'legacy-full',
             'C_LEGACY', 'approval', 'Approve?', 1700000600)`
  ).run();
});

/**
 * 0025 takes the schema off `workspace_id` without dropping anything: it relaxes
 * the column, drops its index and the three foreign keys to `workspaces`, gives
 * `workspace_configs` a key-only upsert target and empties `hitl_requests`. What
 * it has to get right is everything it copies — three tables rebuilt, four
 * children shuttled aside and back — and the one thing it must *not* get right
 * yet: the columns are all still there, because the Worker it is applied under
 * still names them.
 */
describe("0025 — unhook the workspace scope", () => {
  it("copies every agent row through the rebuild, values and nulls intact", async () => {
    await applyPendingMigrations();

    expect(await getAgent("legacy-full")).toMatchObject({
      name: "legacy-full",
      kind: "remote",
      displayName: "Legacy Agent",
      iconUrl: "https://gw.example.com/icon.jpg",
      a2aEndpoint: "https://example.com/legacy-full",
      tenantId: "main",
      cardSigningJku: "https://agent.example.com/jwks.json",
      cardSigningKid: "key-1",
      enabled: true,
      notifyOn: "mention",
      taskDeadlineSeconds: 900,
      createdAt: 1700000000,
      updatedAt: 1700000001
    });
    expect(await getAgent("legacy-sparse")).toMatchObject({
      displayName: null,
      iconUrl: null,
      cardSigningJku: null,
      cardSigningKid: null
    });
    // The column it no longer declares still holds what it held, which is what
    // makes the deployed Worker's reads of it keep answering.
    expect(await storedWorkspaceId("legacy-full")).toBe(1);
    expect(await storedWorkspaceId("legacy-sparse")).toBe(0);
  });

  it("restores the children it moved out of the way", async () => {
    await applyPendingMigrations();

    expect(await getAgentChannels("legacy-full")).toEqual(["C_LEGACY"]);
    expect(await getAgentChannels("legacy-sparse")).toEqual(["C_LEGACY"]);
    const channel = await env.DB.prepare(
      "SELECT workspace_id, created_at FROM agent_channels WHERE channel_id = 'C_LEGACY' AND agent_name = 'legacy-full'"
    ).first<{ workspace_id: unknown; created_at: number }>();
    expect(channel).toMatchObject({ workspace_id: 1, created_at: 1700000002 });

    expect(await getAgentTaskByToken("tok-legacy")).toMatchObject({
      taskId: "task-legacy",
      agentName: "legacy-full",
      replyThreadTs: null,
      startedBy: "U1",
      status: "pending"
    });
    // A prompt open across the migration still finds its row — and its task.
    expect(await getHitlForm("req-legacy")).toMatchObject({
      token: "tok-legacy",
      agentName: "legacy-full",
      status: "awaiting"
    });

    // And the cascade still reaches all three.
    await unregisterAgent("legacy-full");
    expect(await getAgent("legacy-full")).toBeNull();
    expect(await getAgentChannels("legacy-full")).toEqual([]);
    expect(await getAgentTaskByToken("tok-legacy")).toBeNull();
    expect(await getHitlForm("req-legacy")).toBeNull();
  });

  it("leaves agents.workspace_id nullable, unindexed and unreferenced", async () => {
    await applyPendingMigrations();

    // The three things that would each refuse `ALTER TABLE … DROP COLUMN` in
    // 0026: a NOT NULL to satisfy, an index naming the column, a foreign key
    // clause naming it.
    expect(await columnInfo("agents", "workspace_id")).toMatchObject({
      notnull: 0,
      dflt_value: null
    });
    expect(await indexNames("agents")).not.toContain("idx_agents_workspace_id");
    expect(await foreignKeys("agents")).toEqual([]);

    // Which is what lets this release's own insert leave it out.
    await registerAgent({
      name: "post-0025",
      kind: "remote",
      a2aEndpoint: "https://example.com/post",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(await storedWorkspaceId("post-0025")).toBeNull();
  });

  it("keeps the rebuilt agents table's key, checks and children's foreign key", async () => {
    await applyPendingMigrations();

    expect(await columnInfo("agents", "name")).toMatchObject({
      pk: 1,
      notnull: 1
    });
    await expect(
      env.DB.prepare(
        "INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds) VALUES ('legacy-full', 'remote', 1, 'mention', 'https://example.com/dup', 'main', 3600)"
      ).run()
    ).rejects.toThrow(/UNIQUE/i);
    // Both CHECKs survived the rebuild, and survived it unqualified.
    await expect(
      env.DB.prepare(
        "INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds) VALUES ('MixedCase', 'remote', 1, 'mention', 'https://example.com/mc', 'main', 3600)"
      ).run()
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        "INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds) VALUES ('empty-tenant', 'remote', 1, 'mention', 'https://example.com/et', '', 3600)"
      ).run()
    ).rejects.toThrow(/CHECK/i);
    // `task_deadline_seconds` is still required with nothing to fall back on.
    await expect(
      env.DB.prepare(
        "INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id) VALUES ('no-deadline', 'remote', 1, 'mention', 'https://example.com/nd', 'main')"
      ).run()
    ).rejects.toThrow(/NOT NULL/i);

    // The children still point at a real parent, declared and enforced.
    for (const table of ["agent_channels", "agent_tasks", "hitl_forms"]) {
      expect(await foreignKeys(table)).toEqual([
        { table: "agents", from: "agent_name", to: "name" }
      ]);
    }
    await expect(
      env.DB.prepare(
        "INSERT INTO agent_channels (channel_id, agent_name) VALUES ('C_ORPHAN', 'nosuchagent')"
      ).run()
    ).rejects.toThrow(/FOREIGN KEY/i);
  });

  it("keeps agent_channels' composite key and its agent index", async () => {
    await applyPendingMigrations();

    expect(await indexNames("agent_channels")).toContain(
      "idx_agent_channels_agent"
    );
    // Two agents share a channel; the same pair twice does not, which is what
    // makes `attachAgentChannel`'s onConflictDoNothing idempotent.
    await expect(
      env.DB.prepare(
        "INSERT INTO agent_channels (channel_id, agent_name) VALUES ('C_LEGACY', 'legacy-full')"
      ).run()
    ).rejects.toThrow(/UNIQUE/i);
  });

  it("gives workspace_configs a key-only upsert without changing its primary key", async () => {
    await applyPendingMigrations();

    // The primary key stays composite, because the deployed Worker's upsert
    // names exactly that conflict target.
    expect(await columnInfo("workspace_configs", "workspace_id")).toMatchObject({
      pk: 1,
      notnull: 1,
      dflt_value: "0"
    });
    expect(await columnInfo("workspace_configs", "key")).toMatchObject({
      pk: 2
    });
    // And the new unique index is what this release's `ON CONFLICT (key)` aims at.
    expect(await indexNames("workspace_configs")).toContain(
      "workspace_configs_key_unique"
    );

    await setConfig("some_key", "first");
    expect(await getConfig("some_key")).toBe("first");
    await setConfig("some_key", "second");
    expect(await getConfig("some_key")).toBe("second");
    // Written without naming the column, it lands in the one scope there is.
    const row = await env.DB.prepare(
      "SELECT workspace_id FROM workspace_configs WHERE key = 'some_key'"
    ).first<{ workspace_id: number }>();
    expect(row?.workspace_id).toBe(0);
    await unsetConfig("some_key");
    expect(await getConfig("some_key")).toBeNull();
    // The admin channel 0024 carried forward is still readable through it.
    await setConfig("admin_channel_id", "C_ADMIN");
    expect(await getConfig("admin_channel_id")).toBe("C_ADMIN");
  });

  it("refuses to run at all if a second config scope ever came back", async () => {
    // The one state in which this migration fails: two rows sharing a `key` in
    // different scopes, which the unique index on `key` alone cannot hold. 0024
    // deleted every row outside scope 0 and nothing writes another, so this is
    // unreachable — but it is the guard that makes the key-only upsert honest, so
    // it is worth knowing that it bites and that it stops the deploy rather than
    // quietly keeping one of the two values.
    await env.DB.prepare(
      "INSERT INTO workspace_configs (workspace_id, key, value) VALUES (0, 'public_url', 'https://zero')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO workspace_configs (workspace_id, key, value) VALUES (1, 'public_url', 'https://one')"
    ).run();

    await expect(applyPendingMigrations()).rejects.toThrow(/UNIQUE/i);
  });

  it("empties hitl_requests without dropping it, so a delete is not refused", async () => {
    await applyPendingMigrations();

    const count = await env.DB.prepare(
      "SELECT count(*) AS n FROM hitl_requests"
    ).first<{ n: number }>();
    expect(count?.n).toBe(0);
    // Still there — 0026 drops the table, for the same reason the columns wait.
    expect(await tableNames("hitl_requests")).toEqual(["hitl_requests"]);
    // The point of emptying it: `unregisterAgent` no longer clears this table,
    // and the foreign key it still declares would have refused the parent delete
    // while the seeded row was in it.
    await unregisterAgent("legacy-full");
    expect(await getAgent("legacy-full")).toBeNull();
  });

  it("leaves workspaces and workspace_admins for 0026", async () => {
    await applyPendingMigrations();

    expect(await tableNames("workspaces", "workspace_admins")).toEqual([
      "workspace_admins",
      "workspaces"
    ]);
    // Unreferenced now, which is what makes dropping them a `DROP TABLE` in
    // 0026 rather than a rebuild of everything that pointed at them.
    for (const table of ["agents", "agent_channels", "workspace_configs"]) {
      expect(await foreignKeys(table)).not.toContainEqual(
        expect.objectContaining({ table: "workspaces" })
      );
    }
  });

  it("still answers every statement the deployed Worker sends", async () => {
    await applyPendingMigrations();

    // This is the assertion the release boundary rests on. Migrations are applied
    // before the new version is published, so for the length of that gap #152's
    // code runs against this schema: it names `workspace_id` in both inserts, in
    // every whole-row read of `agents`, and on both sides of the config upsert,
    // and it clears `hitl_requests` when an agent is deleted. Each of those
    // statements, verbatim in shape, has to still work here.
    await env.DB.prepare(
      "INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id) VALUES ('old-code-agent', 'remote', 1, 'mention', 'https://example.com/old', 'main', 3600, 0)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO agent_channels (channel_id, agent_name, workspace_id) VALUES ('C_OLD', 'old-code-agent', 0)"
    ).run();
    const read = await env.DB.prepare(
      "SELECT name, kind, display_name, icon_url, a2a_endpoint, tenant_id, card_signing_jku, card_signing_kid, enabled, notify_on, task_deadline_seconds, workspace_id, created_at, updated_at FROM agents WHERE name = 'old-code-agent'"
    ).first<{ workspace_id: number }>();
    expect(read?.workspace_id).toBe(0);

    await env.DB.prepare(
      "INSERT INTO workspace_configs (workspace_id, key, value) VALUES (0, 'old_code_key', 'one') ON CONFLICT (workspace_id, key) DO UPDATE SET value = 'two', updated_at = (unixepoch())"
    ).run();
    await env.DB.prepare(
      "INSERT INTO workspace_configs (workspace_id, key, value) VALUES (0, 'old_code_key', 'one') ON CONFLICT (workspace_id, key) DO UPDATE SET value = 'two', updated_at = (unixepoch())"
    ).run();
    const config = await env.DB.prepare(
      "SELECT value FROM workspace_configs WHERE workspace_id = 0 AND key = 'old_code_key'"
    ).first<{ value: string }>();
    expect(config?.value).toBe("two");
    // Which this release reads back without naming the scope at all.
    expect(await getConfig("old_code_key")).toBe("two");

    await env.DB.prepare(
      "DELETE FROM hitl_requests WHERE agent_name = ?"
    )
      .bind("old-code-agent")
      .run();
  });
});
