import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import {
  agentsRead,
  agentsCreate,
  agentsUpdate,
  agentsAllowChannel,
  agentsRevokeChannel,
  agentsRegenerateAvatar,
  agentsDelete,
  agentsRepin,
  agentsDomainsList,
  agentsDomainsAdd,
  agentsDomainsRemove,
  selfSetAvatar,
  selfSetDisplayName,
  buildAdminTools,
  type AdminToolDeps
} from "@/agents/admin/tools";
import { getAgent } from "@/db/models/agents";
import { DEFAULT_TASK_DEADLINE_SECONDS } from "@/config";
import {
  setAdminChannelId,
  setPublicUrl,
  getAdminIconUrl,
  getAdminDisplayName
} from "@/db/models/app-configs";
import { useStorageReset } from "../../helpers/storage";

useStorageReset();

function deps(): AdminToolDeps {
  return {
    // Offline stub: pretend every endpoint serves a validly-signed card.
    verifyEndpoint: async (url) => ({
      pin: {
        cardSigningJku: `${new URL(url).origin}/.well-known/jwks.json`,
        cardSigningKid: "test-kid"
      },
      displayName: "Stubbed Agent",
      endpoint: url
    })
  };
}

describe("admin tools — agents_create / agents_read", () => {
  it("registers a custom agent and reads it back", async () => {
    const d = deps();
    const reg = await agentsCreate(d, {
      name: "tool-agent-a",
      displayName: "Tool Agent A",
      a2aEndpoint: "https://example.com/tool-agent-a",
      tenantId: "unregister_agent",
      notifyOn: "mention"
    });
    expect(reg).toMatchObject({ ok: true });

    type ReadResult = {
      agents: Array<{
        name: string;
        kind: string;
        tenantId: string;
      }>;
    };
    const read = (await agentsRead({ name: "tool-agent-a" })) as ReadResult;
    expect(read.agents).toHaveLength(1);
    expect(read.agents[0]).toMatchObject({
      name: "tool-agent-a",
      kind: "remote",
      tenantId: "unregister_agent"
    });

    // The list path shapes rows separately from the by-name lookup, so it needs
    // its own assertion that tenantId — which addresses the agent at its
    // endpoint — is surfaced too. It lists the whole registry, built-ins
    // included: one admin, one registry, nothing to scope a listing by.
    const listed = (await agentsRead({})) as ReadResult;
    expect(listed.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "tool-agent-a",
          tenantId: "unregister_agent"
        })
      ])
    );
    expect(listed.agents.map((a) => a.name).sort()).toEqual([
      "admin",
      "onboarding",
      "tool-agent-a"
    ]);
  });

  it("refuses reserved/built-in names and duplicates", async () => {
    const d = deps();
    expect(
      await agentsCreate(d, {
        name: "admin",
        a2aEndpoint: "https://example.com/admin",
        tenantId: "main",
        notifyOn: "mention"
      })
    ).toHaveProperty("error");
    // built-in admin row cannot be modified
    expect(await agentsDelete({ name: "admin" })).toHaveProperty("error");
    const d2 = deps();
    await agentsCreate(d2, {
      name: "dup-agent",
      a2aEndpoint: "https://example.com/dup-agent",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(
      await agentsCreate(d2, {
        name: "dup-agent",
        a2aEndpoint: "https://example.com/dup-agent",
        tenantId: "main",
        notifyOn: "mention"
      })
    ).toHaveProperty("error");
  });

  it("adds and removes channels one at a time", async () => {
    const d = deps();
    await agentsCreate(d, {
      name: "chan-agent",
      a2aEndpoint: "https://example.com/chan-agent",
      tenantId: "main",
      notifyOn: "mention"
    });
    await agentsUpdate(d, {
      name: "chan-agent",
      displayName: "Channeled"
    });
    await agentsAllowChannel({
      name: "chan-agent",
      channelId: "C_A"
    });
    await agentsAllowChannel({
      name: "chan-agent",
      channelId: "C_B"
    });
    const afterAttach = (await agentsRead({ name: "chan-agent" })) as {
      agents: Array<{ displayName: string; channels: string[] }>;
    };
    expect(afterAttach.agents[0].displayName).toBe("Channeled");
    expect(afterAttach.agents[0].channels.sort()).toEqual(["C_A", "C_B"]);

    await agentsRevokeChannel({
      name: "chan-agent",
      channelId: "C_A"
    });
    const afterDetach = (await agentsRead({ name: "chan-agent" })) as {
      agents: Array<{ channels: string[] }>;
    };
    expect(afterDetach.agents[0].channels).toEqual(["C_B"]);
  });

  it("rejects channel ops on a built-in, and on an agent that does not exist", async () => {
    expect(
      await agentsAllowChannel({ name: "admin", channelId: "C_X" })
    ).toHaveProperty("error");
    expect(
      await agentsRevokeChannel({ name: "admin", channelId: "C_X" })
    ).toHaveProperty("error");
    expect(
      await agentsAllowChannel({ name: "no-such-agent", channelId: "C_X" })
    ).toHaveProperty("error");
  });

  it("rejects agents_allow_channel for DM (onboarding) channels", async () => {
    const d = deps();
    await agentsCreate(d, {
      name: "dm-guard-agent",
      a2aEndpoint: "https://example.com/dm-guard-agent",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(
      await agentsAllowChannel({
        name: "dm-guard-agent",
        channelId: "DABC123"
      })
    ).toHaveProperty("error");
  });

  it("rejects agents_allow_channel for admin channels", async () => {
    const d = deps();
    await agentsCreate(d, {
      name: "admin-guard-agent",
      a2aEndpoint: "https://example.com/admin-guard-agent",
      tenantId: "main",
      notifyOn: "mention"
    });
    await setAdminChannelId("C_ADMIN_CH");
    expect(
      await agentsAllowChannel({
        name: "admin-guard-agent",
        channelId: "C_ADMIN_CH"
      })
    ).toHaveProperty("error");
  });

  it("reads and writes every registered agent, whatever registered it", async () => {
    // The point of the collapse: an agent row the admin could not previously
    // see — one a second workspace's admin instance had registered — is now
    // readable and writable like any other. Seeded straight into the registry,
    // as that instance would have left it: workspace row and all, since D1
    // enforces the foreign key this release still carries.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO workspaces (id, name) VALUES (1, 'ws1')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id) VALUES ('legacy-ws1-agent', 'remote', 1, 'mention', 'https://example.com/legacy', 'main', 3600, 1)"
    ).run();

    const read = (await agentsRead({ name: "legacy-ws1-agent" })) as {
      agents: Array<{ name: string }>;
    };
    expect(read.agents.map((a) => a.name)).toEqual(["legacy-ws1-agent"]);

    const listed = (await agentsRead({})) as {
      agents: Array<{ name: string }>;
    };
    expect(listed.agents.map((a) => a.name)).toContain("legacy-ws1-agent");

    expect(
      await agentsUpdate(deps(), {
        name: "legacy-ws1-agent",
        notifyOn: "channel_messages"
      })
    ).toHaveProperty("ok", true);
    expect(await agentsDelete({ name: "legacy-ws1-agent" })).toHaveProperty(
      "ok",
      true
    );
  });
});

describe("admin tools — per-agent task deadline", () => {
  /** The `taskDeadlineSeconds` an `agents_read`/`agents_update` result reports. */
  function readDeadline(result: unknown): unknown {
    return (result as { agents: Array<{ taskDeadlineSeconds: unknown }> })
      .agents[0].taskDeadlineSeconds;
  }

  it("defaults to the gatekeeper's hour and surfaces it on read", async () => {
    const d = deps();
    await agentsCreate(d, {
      name: "dl-default-agent",
      a2aEndpoint: "https://example.com/dl-default-agent",
      tenantId: "main",
      notifyOn: "mention"
    });

    expect((await getAgent("dl-default-agent"))?.taskDeadlineSeconds).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );
    // A number the model can read, never null — there is no "no limit".
    expect(readDeadline(await agentsRead({ name: "dl-default-agent" }))).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );
  });

  it("stores a chosen deadline, changes it, and resets it to the default", async () => {
    const d = deps();
    const created = (await agentsCreate(d, {
      name: "dl-set-agent",
      a2aEndpoint: "https://example.com/dl-set-agent",
      tenantId: "main",
      notifyOn: "mention",
      taskDeadlineSeconds: 7200
    })) as { agent: { taskDeadlineSeconds: number } };
    expect(created.agent.taskDeadlineSeconds).toBe(7200);

    const updated = (await agentsUpdate(d, {
      name: "dl-set-agent",
      taskDeadlineSeconds: 1800
    })) as { agent: { taskDeadlineSeconds: number } };
    expect(updated.agent.taskDeadlineSeconds).toBe(1800);
    expect((await getAgent("dl-set-agent"))?.taskDeadlineSeconds).toBe(1800);

    // An unrelated patch leaves it alone — the same semantics as every field.
    await agentsUpdate(d, { name: "dl-set-agent", enabled: false });
    expect((await getAgent("dl-set-agent"))?.taskDeadlineSeconds).toBe(1800);

    // There is no "clear"; back to the default means naming the default.
    await agentsUpdate(d, {
      name: "dl-set-agent",
      taskDeadlineSeconds: DEFAULT_TASK_DEADLINE_SECONDS
    });
    expect((await getAgent("dl-set-agent"))?.taskDeadlineSeconds).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );
  });

  it("refuses a value that is not a deadline, and has no upper bound", async () => {
    const d = deps();
    await agentsCreate(d, {
      name: "dl-guard-agent",
      a2aEndpoint: "https://example.com/dl-guard-agent",
      tenantId: "main",
      notifyOn: "mention",
      taskDeadlineSeconds: 1800
    });

    // Refused, never clamped — and the stored value is untouched.
    for (const bad of [0, -60, 1800.5]) {
      const res = (await agentsUpdate(d, {
        name: "dl-guard-agent",
        taskDeadlineSeconds: bad
      })) as { error?: string };
      expect(res.error).toContain("taskDeadlineSeconds");
      expect((await getAgent("dl-guard-agent"))?.taskDeadlineSeconds).toBe(
        1800
      );
    }

    // The same guard runs on create, before anything is written.
    const rejected = (await agentsCreate(d, {
      name: "dl-guard-never",
      a2aEndpoint: "https://example.com/dl-guard-never",
      tenantId: "main",
      notifyOn: "mention",
      taskDeadlineSeconds: -1
    })) as { error?: string };
    expect(rejected.error).toContain("taskDeadlineSeconds");
    expect(await getAgent("dl-guard-never")).toBeNull();

    // A week is as legitimate as a minute: how long an agent may take is the
    // operator's business, so there is no ceiling.
    await agentsUpdate(d, {
      name: "dl-guard-agent",
      taskDeadlineSeconds: 604800
    });
    expect((await getAgent("dl-guard-agent"))?.taskDeadlineSeconds).toBe(
      604800
    );
  });

  it("refuses a built-in agent, and an agent that is not registered", async () => {
    const d = deps();
    // Built-ins keep the backfilled hour for good — `requireWritableAgent` is
    // what makes a changed deadline a remote-agent-only affair.
    expect(
      await agentsUpdate(d, { name: "admin", taskDeadlineSeconds: 60 })
    ).toHaveProperty("error");
    expect((await getAgent("admin"))?.taskDeadlineSeconds).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );

    expect(
      await agentsUpdate(d, {
        name: "no-such-agent",
        taskDeadlineSeconds: 60
      })
    ).toHaveProperty("error");
  });
});

describe("admin tools — agents_delete and agents_repin", () => {
  /** deps whose verifier reports whatever `kid` the card is meant to name. */
  function depsWithKid(kid: string): AdminToolDeps {
    return {
      ...deps(),
      verifyEndpoint: async (url: string) => ({
        pin: {
          cardSigningJku: `${new URL(url).origin}/.well-known/jwks.json`,
          cardSigningKid: kid
        },
        displayName: "Stubbed Agent",
        endpoint: url
      })
    };
  }

  /** A custom agent, pinned to the default verifier's "test-kid". */
  async function registerCustom(d: AdminToolDeps, name: string): Promise<void> {
    await agentsCreate(d, {
      name,
      a2aEndpoint: `https://example.com/${name}`,
      tenantId: "main",
      notifyOn: "mention"
    });
  }

  it("agents_delete removes the agent", async () => {
    const d = deps();
    await registerCustom(d, "del-ok");

    expect(await agentsDelete({ name: "del-ok" })).toMatchObject({
      ok: true,
      deleted: "del-ok"
    });
    expect(await getAgent("del-ok")).toBeNull();
  });

  it("agents_delete refuses a built-in agent", async () => {
    expect(await agentsDelete({ name: "admin" })).toHaveProperty("error");
  });

  it("agents_repin pins the key the card now advertises", async () => {
    await registerCustom(deps(), "repin-new");
    const d = depsWithKid("rotated-kid");

    const res = await agentsRepin(d, { name: "repin-new" });

    expect(res).toMatchObject({
      ok: true,
      changed: true,
      previous: { kid: "test-kid" },
      pinned: { kid: "rotated-kid" }
    });
    const row = await getAgent("repin-new");
    expect(row?.cardSigningKid).toBe("rotated-kid");
    // Nothing but the pin moves.
    expect(row?.a2aEndpoint).toBe("https://example.com/repin-new");
  });

  it("agents_repin says there is nothing to change when the key still matches", async () => {
    const d = depsWithKid("test-kid");
    await registerCustom(d, "repin-same");

    const res = await agentsRepin(d, { name: "repin-same" });

    expect(res).toMatchObject({ ok: true, changed: false });
    expect(String(res.note)).toContain("already pinned");
  });

  it("agents_repin reports a card it cannot read", async () => {
    await registerCustom(deps(), "repin-down");
    const d: AdminToolDeps = {
      ...deps(),
      verifyEndpoint: async () => {
        throw new Error("card fetch failed");
      }
    };

    const res = await agentsRepin(d, { name: "repin-down" });
    expect(String(res.error)).toContain("card fetch failed");
  });

  it("agents_repin refuses a built-in agent and an unknown one", async () => {
    expect(
      await agentsRepin(depsWithKid("k"), {
        name: "admin"
      })
    ).toHaveProperty("error");
    expect(
      await agentsRepin(depsWithKid("k"), { name: "anything" })
    ).toHaveProperty("error");
  });
});

describe("admin tools — card-signing verification + pin (TOFU)", () => {
  /** deps with an explicit endpoint verifier (signed-card check seam). */
  function depsWith(
    verifyEndpoint: AdminToolDeps["verifyEndpoint"]
  ): AdminToolDeps {
    return { verifyEndpoint };
  }

  it("persists the verified signing pin on register", async () => {
    const d = depsWith(async (url) => ({
      pin: {
        cardSigningJku: "https://signed.example.com/.well-known/jwks.json",
        cardSigningKid: "pin-kid-1"
      },
      displayName: "Pinned Agent",
      endpoint: url
    }));
    const reg = await agentsCreate(d, {
      name: "pinned-agent",
      a2aEndpoint: "https://signed.example.com/a2a",
      tenantId: "unregister_agent",
      notifyOn: "mention"
    });
    expect(reg).toMatchObject({ ok: true });

    const row = await getAgent("pinned-agent");
    expect(row?.cardSigningJku).toBe(
      "https://signed.example.com/.well-known/jwks.json"
    );
    expect(row?.cardSigningKid).toBe("pin-kid-1");
  });

  it("rejects registration when card verification fails (unsigned/forged)", async () => {
    const d = depsWith(async () => {
      throw new Error("AgentCard is not signed");
    });
    const res = await agentsCreate(d, {
      name: "unsigned-agent",
      a2aEndpoint: "https://unsigned.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(res).toHaveProperty("error");
    expect((res as { error: string }).error).toContain("verification failed");
    expect(await getAgent("unsigned-agent")).toBeNull();
  });

  it("rejects re-pointing to an endpoint signed by a different key (TOFU)", async () => {
    const original = depsWith(async (url) => ({
      pin: {
        cardSigningJku: "https://a.example.com/.well-known/jwks.json",
        cardSigningKid: "key-A"
      },
      displayName: "Agent A",
      endpoint: url
    }));
    await agentsCreate(original, {
      name: "tofu-agent",
      a2aEndpoint: "https://a.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });

    // A new endpoint that verifies — but with a DIFFERENT pinned identity.
    const repointed = depsWith(async (url) => ({
      pin: {
        cardSigningJku: "https://b.example.com/.well-known/jwks.json",
        cardSigningKid: "key-B"
      },
      displayName: "Agent B",
      endpoint: url
    }));
    const res = await agentsUpdate(repointed, {
      name: "tofu-agent",
      a2aEndpoint: "https://b.example.com/a2a",
      tenantId: "main"
    });
    expect(res).toHaveProperty("error");
    expect((res as { error: string }).error).toContain("different key");

    // The original pin and endpoint are unchanged.
    const row = await getAgent("tofu-agent");
    expect(row?.cardSigningKid).toBe("key-A");
    expect(row?.a2aEndpoint).toBe("https://a.example.com/a2a");
  });

  it("allows re-pointing to a new endpoint with the SAME pinned key", async () => {
    const pin = {
      cardSigningJku: "https://same.example.com/.well-known/jwks.json",
      cardSigningKid: "key-same"
    };
    const d = depsWith(async (url) => ({
      pin,
      displayName: "Same Agent",
      endpoint: url
    }));
    await agentsCreate(d, {
      name: "tofu-ok-agent",
      a2aEndpoint: "https://same.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    const res = await agentsUpdate(d, {
      name: "tofu-ok-agent",
      a2aEndpoint: "https://same.example.com/v2",
      tenantId: "main"
    });
    expect(res).toMatchObject({ ok: true });
    const row = await getAgent("tofu-ok-agent");
    expect(row?.a2aEndpoint).toBe("https://same.example.com/v2");
  });
});

describe("admin tools — derive displayName from card (iconUrl is never card-sourced)", () => {
  function depsWith(
    verifyEndpoint: AdminToolDeps["verifyEndpoint"]
  ): AdminToolDeps {
    return { verifyEndpoint };
  }

  it("uses card name as displayName and leaves iconUrl unset at register", async () => {
    const d = depsWith(async (url) => ({
      pin: {
        cardSigningJku: "https://derive.example.com/.well-known/jwks.json",
        cardSigningKid: "k1"
      },
      displayName: "From Card",
      endpoint: url
    }));
    await agentsCreate(d, {
      name: "derive-agent",
      a2aEndpoint: "https://derive.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    const row = await getAgent("derive-agent");
    expect(row?.displayName).toBe("From Card");
    // A custom agent has no avatar until the admin generates one.
    expect(row?.iconUrl).toBeNull();
  });

  it("explicit displayName at register overrides the card name", async () => {
    const d = depsWith(async (url) => ({
      pin: {
        cardSigningJku: "https://derive2.example.com/.well-known/jwks.json",
        cardSigningKid: "k2"
      },
      displayName: "From Card",
      endpoint: url
    }));
    await agentsCreate(d, {
      name: "derive-override-agent",
      displayName: "My Override",
      a2aEndpoint: "https://derive2.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    const row = await getAgent("derive-override-agent");
    expect(row?.displayName).toBe("My Override");
  });

  it("rejects an admin-supplied displayName with a channel-wide mention", async () => {
    const d = depsWith(async (url) => ({
      pin: {
        cardSigningJku: "https://bcast.example.com/.well-known/jwks.json",
        cardSigningKid: "kb"
      },
      displayName: "From Card",
      endpoint: url
    }));
    const created = (await agentsCreate(d, {
      name: "broadcast-name-agent",
      displayName: "<!here> Helper",
      a2aEndpoint: "https://bcast.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    })) as { error?: string };
    expect(created.error).toContain("channel-wide mention");
    expect(await getAgent("broadcast-name-agent")).toBeNull();

    await agentsCreate(d, {
      name: "broadcast-name-agent",
      a2aEndpoint: "https://bcast.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    const updated = (await agentsUpdate(d, {
      name: "broadcast-name-agent",
      displayName: "@channel"
    })) as { error?: string };
    expect(updated.error).toContain("channel-wide mention");
    expect((await getAgent("broadcast-name-agent"))?.displayName).toBe(
      "From Card"
    );
  });

  it("endpoint update re-derives displayName but never touches iconUrl", async () => {
    const pin = {
      cardSigningJku: "https://rederive.example.com/.well-known/jwks.json",
      cardSigningKid: "k3"
    };
    const d = depsWith(async (url) => ({
      pin,
      displayName: "New Card Name",
      endpoint: url
    }));
    await agentsCreate(d, {
      name: "rederive-agent",
      a2aEndpoint: "https://rederive.example.com/v1",
      tenantId: "main",
      notifyOn: "mention"
    });
    // Give the agent a gatekeeper-hosted avatar, then re-point the endpoint.
    const withSeams: AdminToolDeps = {
      ...d,
      generateImage: async () => ({
        data: new Uint8Array([9, 9, 9]),
        contentType: "image/jpeg"
      }),
      storeIcon: async () => ({
        key: "deadbeefdeadbeef",
        contentType: "image/jpeg"
      })
    };
    await setPublicUrl("https://gw.example.com");
    await agentsRegenerateAvatar(withSeams, {
      name: "rederive-agent"
    });
    const generated = (await getAgent("rederive-agent"))?.iconUrl;
    expect(generated).toBe(
      "https://gw.example.com/icons/rederive-agent/deadbeefdeadbeef.jpg"
    );

    await agentsUpdate(d, {
      name: "rederive-agent",
      a2aEndpoint: "https://rederive.example.com/v2",
      tenantId: "main"
    });
    const row = await getAgent("rederive-agent");
    expect(row?.a2aEndpoint).toBe("https://rederive.example.com/v2");
    expect(row?.displayName).toBe("New Card Name");
    // The admin-generated avatar survives the endpoint change.
    expect(row?.iconUrl).toBe(generated);
  });

  it("explicit displayName on endpoint update overrides re-derived card name", async () => {
    const pin = {
      cardSigningJku: "https://override2.example.com/.well-known/jwks.json",
      cardSigningKid: "k4"
    };
    const d = depsWith(async (url) => ({
      pin,
      displayName: "Card Name",
      endpoint: url
    }));
    await agentsCreate(d, {
      name: "override2-agent",
      a2aEndpoint: "https://override2.example.com/v1",
      tenantId: "main",
      notifyOn: "mention"
    });
    await agentsUpdate(d, {
      name: "override2-agent",
      a2aEndpoint: "https://override2.example.com/v2",
      tenantId: "main",
      displayName: "Manual Override"
    });
    const row = await getAgent("override2-agent");
    expect(row?.displayName).toBe("Manual Override");
  });
});

describe("admin tools — buildAdminTools availability", () => {
  it("builds one set, with every tool on it", () => {
    // There is one admin instance, so there is nothing to withhold from a
    // second one: the domain allowlist and the registry CRUD are on the same
    // set, and `workspace_*` is gone with the concept.
    const tools = Object.keys(buildAdminTools(deps()));
    expect(tools.sort()).toEqual([
      "agents_allow_channel",
      "agents_create",
      "agents_delete",
      "agents_domains_add",
      "agents_domains_list",
      "agents_domains_remove",
      "agents_read",
      "agents_regenerate_avatar",
      "agents_repin",
      "agents_revoke_channel",
      "agents_update",
      "self_set_avatar",
      "self_set_display_name"
    ]);
  });

  it("declares every tool with a handler, and leaves ask_user to core", () => {
    // Nothing here pauses for an approval: being in the admin channel is the
    // permission. `ask_user` is core's, added by the step agent.
    const tools = buildAdminTools(deps());
    expect(tools.agents_delete.execute).toBeDefined();
    expect(tools.agents_repin.execute).toBeDefined();
    expect(tools).not.toHaveProperty("ask_user");
    expect(tools).not.toHaveProperty("agents_repin_apply");
  });
});

describe("admin tools — agents_domains", () => {
  it("lists empty approved domains initially", async () => {
    const res = (await agentsDomainsList()) as {
      approvedDomains: string[];
    };
    expect(Array.isArray(res.approvedDomains)).toBe(true);
  });

  it("adds a domain and reads it back via list", async () => {
    await agentsDomainsAdd({
      domain: "agents.example-radt.com"
    });
    const res = (await agentsDomainsList()) as {
      approvedDomains: string[];
    };
    expect(res.approvedDomains).toContain("agents.example-radt.com");
  });

  it("is idempotent when adding the same domain twice", async () => {
    await agentsDomainsAdd({
      domain: "idempotent.example-radt.com"
    });
    await agentsDomainsAdd({
      domain: "idempotent.example-radt.com"
    });
    const res = (await agentsDomainsList()) as {
      approvedDomains: string[];
    };
    const count = res.approvedDomains.filter(
      (d) => d === "idempotent.example-radt.com"
    ).length;
    expect(count).toBe(1);
  });

  it("removes a domain", async () => {
    await agentsDomainsAdd({
      domain: "remove-me.example-radt.com"
    });
    await agentsDomainsRemove({
      domain: "remove-me.example-radt.com"
    });
    const res = (await agentsDomainsList()) as {
      approvedDomains: string[];
    };
    expect(res.approvedDomains).not.toContain("remove-me.example-radt.com");
  });

  it("remove is a no-op when domain is not in the list", async () => {
    const res = await agentsDomainsRemove({
      domain: "never-added.example-radt.com"
    });
    expect(res).toMatchObject({ ok: true });
  });

  it("rejects adding a bare shared-infra root domain", async () => {
    for (const root of ["workers.dev", "pages.dev", "vercel.app"]) {
      const res = (await agentsDomainsAdd({
        domain: root
      })) as { error: string };
      expect(res).toHaveProperty("error");
      expect(res.error).toContain("shared infrastructure root domain");
    }
  });

  it("allows adding an account-level subdomain of a shared-infra root", async () => {
    const res = await agentsDomainsAdd({
      domain: "myorg.workers.dev"
    });
    expect(res).toMatchObject({ ok: true });
  });

  it("rejects a bare single-label domain", async () => {
    const res = await agentsDomainsAdd({
      domain: "localhost"
    });
    expect(res).toHaveProperty("error");
  });
});

const okImage = {
  data: new Uint8Array([1, 2, 3]),
  contentType: "image/jpeg"
};

/** Tool deps with the image/store seams wired to in-memory fakes. */
function avatarDeps(overrides: Partial<AdminToolDeps> = {}): AdminToolDeps {
  return {
    ...deps(),
    generateImage: async () => okImage,
    storeIcon: async () => ({
      key: "abc123def4567890",
      contentType: "image/jpeg"
    }),
    ...overrides
  };
}

describe("admin tools — self_set_avatar", () => {
  it("generates, stores under the 'admin' name, and records the avatar URL", async () => {
    await setPublicUrl("https://gw.example.com");
    const prompts: string[] = [];
    const names: string[] = [];
    const d = avatarDeps({
      generateImage: async (p) => {
        prompts.push(p);
        return okImage;
      },
      storeIcon: async (_img, name) => {
        names.push(name);
        return { key: "abc123def4567890", contentType: "image/jpeg" };
      }
    });

    const res = (await selfSetAvatar(d, {
      instructions: "blue robot"
    })) as { ok?: boolean; iconUrl?: string };
    expect(res.ok).toBe(true);
    expect(res.iconUrl).toBe(
      "https://gw.example.com/icons/admin/abc123def4567890.jpg"
    );
    expect(prompts[0]).toContain("admin assistant");
    expect(prompts[0]).toContain("blue robot");
    expect(names).toEqual(["admin"]);
    expect(await getAdminIconUrl()).toBe(res.iconUrl);
  });

  it("errors when the gatekeeper public URL isn't known yet", async () => {
    const d = avatarDeps();
    expect(await selfSetAvatar(d, {})).toHaveProperty("error");
  });

  it("errors when the image seams are absent", async () => {
    await setPublicUrl("https://gw.example.com");
    const d = deps(); // no generateImage/storeIcon
    const res = (await selfSetAvatar(d, {})) as {
      error?: string;
    };
    expect(res.error).toContain("not available");
  });

  it("surfaces a friendly error when generation throws", async () => {
    await setPublicUrl("https://gw.example.com");
    const d = avatarDeps({
      generateImage: async () => {
        throw new Error("model overloaded");
      }
    });
    const res = (await selfSetAvatar(d, {})) as {
      error?: string;
    };
    expect(res.error).toContain("Avatar generation failed");
  });
});

describe("admin tools — self_set_display_name", () => {
  it("records the admin display name", async () => {
    const res = (await selfSetDisplayName({
      displayName: "  Ops Bot  "
    })) as { ok?: boolean; displayName?: string };
    expect(res.ok).toBe(true);
    expect(res.displayName).toBe("Ops Bot");
    expect(await getAdminDisplayName()).toBe("Ops Bot");
  });

  it("rejects an empty display name", async () => {
    expect(await selfSetDisplayName({ displayName: "   " })).toHaveProperty(
      "error"
    );
  });

  it("rejects a display name carrying a channel-wide mention, either spelling", async () => {
    for (const displayName of ["Ops <!channel> Bot", "Ops @here Bot"]) {
      const res = (await selfSetDisplayName({ displayName })) as {
        error?: string;
      };
      expect(res.error).toContain("channel-wide mention");
      expect(await getAdminDisplayName()).toBeNull();
    }
  });
});

describe("admin tools — self_* tools are always registered", () => {
  it("registers self_set_avatar and self_set_display_name with and without the image seams", () => {
    const without = buildAdminTools(deps());
    expect(Object.keys(without)).toEqual(
      expect.arrayContaining(["self_set_avatar", "self_set_display_name"])
    );

    const withSeams = buildAdminTools(avatarDeps());
    expect(Object.keys(withSeams)).toEqual(
      expect.arrayContaining(["self_set_avatar", "self_set_display_name"])
    );
  });
});

describe("admin tools — agents_regenerate_avatar", () => {
  async function registerAgentFor(
    name: string,
    d: AdminToolDeps
  ): Promise<void> {
    await agentsCreate(d, {
      name,
      a2aEndpoint: `https://${name}.example.com/a2a`,
      tenantId: "main",
      notifyOn: "mention"
    });
  }

  it("generates an avatar and sets the custom agent's iconUrl", async () => {
    await setPublicUrl("https://gw.example.com");
    const prompts: string[] = [];
    const names: string[] = [];
    const d = avatarDeps({
      generateImage: async (p) => {
        prompts.push(p);
        return okImage;
      },
      storeIcon: async (_img, name) => {
        names.push(name);
        return { key: "abc123def4567890", contentType: "image/jpeg" };
      }
    });
    await registerAgentFor("paint-agent", d);

    const res = (await agentsRegenerateAvatar(d, {
      name: "paint-agent",
      instructions: "teal owl"
    })) as { ok?: boolean; agent?: { iconUrl?: string } };
    expect(res.ok).toBe(true);
    const expected =
      "https://gw.example.com/icons/paint-agent/abc123def4567890.jpg";
    expect(res.agent?.iconUrl).toBe(expected);
    expect((await getAgent("paint-agent"))?.iconUrl).toBe(expected);
    // Prompt anchors on the agent's display name, not the "admin assistant";
    // stored under the agent's own name.
    expect(prompts[0]).toContain("Stubbed Agent"); // the registered displayName
    expect(prompts[0]).not.toContain("admin assistant");
    expect(prompts[0]).toContain("teal owl");
    expect(names).toEqual(["paint-agent"]);
  });

  it("rejects a built-in / reserved agent", async () => {
    await setPublicUrl("https://gw.example.com");
    const d = avatarDeps();
    expect(await agentsRegenerateAvatar(d, { name: "admin" })).toHaveProperty(
      "error"
    );
  });

  it("rejects an agent that is not registered", async () => {
    await setPublicUrl("https://gw.example.com");
    const d = avatarDeps();
    expect(
      await agentsRegenerateAvatar(d, {
        name: "nonexistent-agent"
      })
    ).toHaveProperty("error");
  });

  it("errors when the image seams are absent", async () => {
    await setPublicUrl("https://gw.example.com");
    const d = deps();
    await registerAgentFor("noseam-agent", d);
    const res = (await agentsRegenerateAvatar(d, {
      name: "noseam-agent"
    })) as { error?: string };
    expect(res.error).toContain("not available");
  });

  it("errors when the gatekeeper public URL isn't known yet", async () => {
    const d = avatarDeps();
    await registerAgentFor("nourl-agent", d);
    expect(
      await agentsRegenerateAvatar(d, {
        name: "nourl-agent"
      })
    ).toHaveProperty("error");
  });
});
