import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import {
  getAgent,
  getAgentChannels,
  listAgents,
  unregisterAgent
} from "@/db/models/agents";
import { getAgentTaskByToken } from "@/db/models/agent-tasks";
import { getHitlForm } from "@/db/models/hitl-forms";
import { getConfig, setConfig } from "@/db/models/app-configs";
import { applyPendingMigrations, useStorageReset } from "../../helpers/storage";
import { choiceForm } from "../../helpers/hitl";

// The schema 0024 left: both workspace tables, `workspace_id` on `agents`,
// `agent_channels` and `workspace_configs`, and `hitl_requests`. Every test seeds
// onto that with raw SQL, since the models already describe the schema after
// 0025, then runs 0025 over the rows.
useStorageReset({ through: "0024_collapse_workspaces_to_one_scope" });

/** Run one statement against the pre-0025 schema. */
async function exec(query: string, ...binds: unknown[]): Promise<void> {
  await env.DB.prepare(query)
    .bind(...binds)
    .run();
}

/** The names of every table and index, with SQLite's and D1's own left out. */
async function schemaObjects(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT name FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** The column names of one table. */
async function columns(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `PRAGMA table_info("${table}")`
  ).all<{ name: string }>();
  return results.map((c) => c.name);
}

/** Whether 0025 is recorded as applied. */
async function applied(): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT count(*) AS n FROM d1_migrations WHERE name = '0025_drop_workspace_tables.sql'"
  ).first<{ n: number }>();
  return row?.n === 1;
}

beforeEach(async () => {
  // A second workspace and an agent registered in it, attached to a channel:
  // the row shape the retired workspace-1 admin left behind in production.
  await exec("INSERT INTO workspaces (id, name) VALUES (1, 'ws1')");
  await exec(
    `INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id, card_signing_jku, card_signing_kid)
     VALUES ('legacy-ws1-agent', 'remote', 1, 'mention', 'https://example.com/legacy', 'main', 900, 1, 'https://example.com/jwks.json', 'kid-1')`
  );
  await exec(
    "INSERT INTO agent_channels (channel_id, agent_name, workspace_id) VALUES ('C_LEGACY', 'legacy-ws1-agent', 1)"
  );
});

/**
 * 0025 drops the workspace tables, the `workspace_id` columns and
 * `hitl_requests`. Two of those columns are on tables with children, so what it
 * has to get right is everything it moves out of the way and back again, and it
 * must refuse, rather than discard, anything 0024 should have left it nothing of.
 */
describe("0025 — drop the workspace tables", () => {
  it("carries every agent over, the second workspace's included", async () => {
    await applyPendingMigrations();

    expect(await getAgent("legacy-ws1-agent")).toMatchObject({
      name: "legacy-ws1-agent",
      kind: "remote",
      enabled: true,
      notifyOn: "mention",
      a2aEndpoint: "https://example.com/legacy",
      tenantId: "main",
      taskDeadlineSeconds: 900,
      // The pinned signing key is what spares a remote agent re-registering.
      cardSigningJku: "https://example.com/jwks.json",
      cardSigningKid: "kid-1"
    });
    expect(await getAgentChannels("legacy-ws1-agent")).toEqual(["C_LEGACY"]);
    expect((await listAgents()).map((a) => a.name).sort()).toEqual([
      "admin",
      "legacy-ws1-agent",
      "onboarding"
    ]);
  });

  it("keeps the tasks and forms that hang off an agent, and their foreign keys", async () => {
    await exec(
      `INSERT INTO agent_tasks (token, task_id, agent_name, channel_id, message_ts, event_id, started_by, status)
       VALUES ('tok-1', 'task-1', 'legacy-ws1-agent', 'C_LEGACY', '1700.1', 'Ev1', 'U1', 'awaiting-input')`
    );
    await exec(
      `INSERT INTO hitl_forms (request_id, token, task_id, context_id, agent_name, channel_id, request_json, deadline_at)
       VALUES ('req-1', 'tok-1', 'task-1', 'ctx-1', 'legacy-ws1-agent', 'C_LEGACY', ?, 1700000600)`,
      JSON.stringify(choiceForm("req-1"))
    );
    await applyPendingMigrations();

    expect(await getAgentTaskByToken("tok-1")).toMatchObject({
      agentName: "legacy-ws1-agent",
      status: "awaiting-input",
      startedBy: "U1"
    });
    expect(await getHitlForm("req-1")).toMatchObject({
      token: "tok-1",
      requestJson: choiceForm("req-1")
    });

    // Every child still names `agents`, and every row still finds its parent.
    for (const child of ["agent_channels", "agent_tasks", "hitl_forms"]) {
      const { results } = await env.DB.prepare(
        `PRAGMA foreign_key_list("${child}")`
      ).all<{ table: string; from: string; to: string }>();
      expect(results).toMatchObject([
        { table: "agents", from: "agent_name", to: "name" }
      ]);
    }
    const { results: violations } = await env.DB.prepare(
      "PRAGMA foreign_key_check"
    ).all();
    expect(violations).toEqual([]);

    // And the delete that clears an agent's children first still works, with
    // one child fewer to clear.
    await unregisterAgent("legacy-ws1-agent");
    expect(await getAgent("legacy-ws1-agent")).toBeNull();
  });

  it("keeps the config, keyed by key alone", async () => {
    await exec(
      "INSERT INTO workspace_configs (workspace_id, key, value) VALUES (0, 'public_url', 'https://gatekeeper.test')"
    );
    await applyPendingMigrations();

    expect(await getConfig("public_url")).toBe("https://gatekeeper.test");
    expect(await columns("workspace_configs")).toEqual([
      "key",
      "value",
      "created_at",
      "updated_at"
    ]);
    // The upsert's conflict target is the new key, so a second write updates.
    await setConfig("public_url", "https://gatekeeper.example");
    expect(await getConfig("public_url")).toBe("https://gatekeeper.example");
  });

  it("leaves no workspace table, column or index, and no scratch table", async () => {
    await applyPendingMigrations();

    const objects = await schemaObjects();
    for (const gone of [
      "workspaces",
      "workspace_admins",
      "hitl_requests",
      "idx_agents_workspace_id",
      "idx_ws_admins_user",
      "idx_hitl_requests_token",
      "workspaces_admin_channel_id_unique"
    ]) {
      expect(objects).not.toContain(gone);
    }
    expect(objects.filter((o) => o.startsWith("__"))).toEqual([]);
    expect(objects).toContain("idx_agent_channels_agent");

    expect(await columns("agents")).not.toContain("workspace_id");
    expect(await columns("agent_channels")).toEqual([
      "channel_id",
      "agent_name",
      "created_at"
    ]);
  });

  it("refuses a config row outside scope 0, and changes nothing", async () => {
    await exec(
      "INSERT INTO workspace_configs (workspace_id, key, value) VALUES (1, 'admin_display_name', 'Second Admin')"
    );

    await expect(applyPendingMigrations()).rejects.toThrow(
      /workspace_configs_hold_only_scope_0/
    );
    expect(await applied()).toBe(false);
    expect(await schemaObjects()).toContain("workspaces");
    expect(await columns("agents")).toContain("workspace_id");
  });

  it("refuses to discard a bootstrap admin, and changes nothing", async () => {
    await exec("INSERT INTO slack_users (slack_user_id) VALUES ('U_BOOT')");
    await exec(
      "INSERT INTO workspace_admins (workspace_id, slack_user_id, source) VALUES (0, 'U_BOOT', 'bootstrap')"
    );

    await expect(applyPendingMigrations()).rejects.toThrow(
      /workspace_admins_hold_no_bootstrap_admin/
    );
    expect(await applied()).toBe(false);
    expect(await schemaObjects()).toContain("workspace_admins");
  });
});
