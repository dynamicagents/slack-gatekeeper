import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { stubSlack } from "../wrappers/slack-stub";
import {
  anchorTeamId,
  syncChannels,
  resolveAdminChannel,
  syncUsers
} from "@/workflows/reconcile";
import { getSlackUser, upsertSlackUser } from "@/db/models/users";
import { getSlackChannelName, upsertSlackChannel } from "@/db/models/channels";
import {
  getAdminChannelId,
  getConfig,
  setAdminChannelId,
  setConfig,
  SystemConfigKeys
} from "@/db/models/app-configs";
import { _resetBotInfoCacheForTest } from "@/wrappers/slack";
import { useStorageReset } from "../helpers/storage";

useStorageReset();

afterEach(() => vi.unstubAllGlobals());

// ---------------------------------------------------------------------------
// anchorTeamId
// ---------------------------------------------------------------------------

describe("anchorTeamId", () => {
  beforeEach(() => {
    // D1 is reset before each test (`useStorageReset()` above); only the
    // isolate-level bot-info cache needs manual clearing.
    _resetBotInfoCacheForTest();
  });

  const baseStub = (method: string) => {
    if (method === "users.list") return { ok: true, members: [] };
    if (method === "conversations.list") return { ok: true, channels: [] };
    return { ok: true };
  };

  it("pins the team_id on the first run", async () => {
    stubSlack((method) => {
      if (method === "auth.test")
        return { ok: true, user_id: "UBOT", team_id: "T_FIRST" };
      return baseStub(method);
    });
    const r = await anchorTeamId();
    expect(r.teamIdBootstrapped).toBe(true);
    expect(r.drifted).toBe(false);
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBe("T_FIRST");
  });

  it("is a no-op on a subsequent call with the same team_id", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_STABLE");
    stubSlack((method) => {
      if (method === "auth.test")
        return { ok: true, user_id: "UBOT", team_id: "T_STABLE" };
      return baseStub(method);
    });
    const r = await anchorTeamId();
    expect(r.teamIdBootstrapped).toBe(false);
    expect(r.drifted).toBe(false);
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBe("T_STABLE");
  });

  it("reports drift and does NOT overwrite the anchor on mismatch", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_ORIGINAL");
    const calledMethods: string[] = [];
    stubSlack((method) => {
      calledMethods.push(method);
      if (method === "auth.test")
        return { ok: true, user_id: "UBOT", team_id: "T_DRIFTED" };
      return { ok: true, members: [], channels: [] };
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await anchorTeamId();
    expect(r.drifted).toBe(true);
    expect(r.teamIdBootstrapped).toBe(false);
    // Anchor is preserved — never overwritten
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBe("T_ORIGINAL");
    // anchorTeamId only calls auth.test — no further Slack calls
    expect(calledMethods.filter((m) => m !== "auth.test")).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("drifted to a different Slack workspace"),
      expect.objectContaining({ pinned: "T_ORIGINAL", liveTeamId: "T_DRIFTED" })
    );
    errorSpy.mockRestore();
  });

  it("skips pinning when auth.test returns no team_id", async () => {
    stubSlack((method) => {
      if (method === "auth.test") return { ok: true, user_id: "UBOT" };
      return baseStub(method);
    });
    const r = await anchorTeamId();
    expect(r.teamIdBootstrapped).toBe(false);
    expect(r.drifted).toBe(false);
    expect(await getConfig(SystemConfigKeys.SLACK_TEAM_ID)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// syncChannels
// ---------------------------------------------------------------------------

describe("syncChannels", () => {
  it("upserts every named channel from conversations.list", async () => {
    stubSlack((method, body) => {
      if (method !== "conversations.list") return { ok: true };
      return body.get("cursor")
        ? { ok: true, channels: [{ id: "C2", name: "random" }] }
        : {
            ok: true,
            channels: [{ id: "C1", name: "general" }],
            response_metadata: { next_cursor: "c2" }
          };
    });
    const r = await syncChannels();
    expect(r.channelsUpserted).toBe(2);
    expect(await getSlackChannelName("C1")).toBe("general");
    expect(await getSlackChannelName("C2")).toBe("random");
  });

  it("refreshes the name on a rename", async () => {
    await upsertSlackChannel({ channelId: "C_re", name: "old" });
    stubSlack((method) =>
      method === "conversations.list"
        ? { ok: true, channels: [{ id: "C_re", name: "new" }] }
        : { ok: true }
    );
    await syncChannels();
    expect(await getSlackChannelName("C_re")).toBe("new");
  });
});

// ---------------------------------------------------------------------------
// resolveAdminChannel (reads from the D1 channel registry)
// ---------------------------------------------------------------------------

describe("resolveAdminChannel", () => {
  it("returns null when the admin channel is neither named nor stored", async () => {
    const result = await resolveAdminChannel();
    expect(result.channelId).toBeNull();
    expect(await getAdminChannelId()).toBeNull();
  });

  it("resolves the channel by name and stores its id", async () => {
    await upsertSlackChannel({ channelId: "CADM", name: "da-agents-admin" });
    const result = await resolveAdminChannel();
    expect(result.channelId).toBe("CADM");
    expect(await getAdminChannelId()).toBe("CADM");
  });

  it("falls back to the stored id while no channel carries the name", async () => {
    // The rename gap: the channel keeps its id through a Slack rename, so the
    // stored pointer is still right while the name resolves to nothing.
    // Returning null here would hand syncUsers an empty membership and revoke
    // every admin until the names agreed again.
    await setAdminChannelId("C_CARRIED_FORWARD");
    const result = await resolveAdminChannel();
    expect(result.channelId).toBe("C_CARRIED_FORWARD");
    expect(await getAdminChannelId()).toBe("C_CARRIED_FORWARD");
  });

  it("moves the pointer once a channel does carry the name", async () => {
    await setAdminChannelId("C_OLD");
    await upsertSlackChannel({ channelId: "C_NEW", name: "da-agents-admin" });
    const result = await resolveAdminChannel();
    expect(result.channelId).toBe("C_NEW");
    expect(await getAdminChannelId()).toBe("C_NEW");
  });
});

// ---------------------------------------------------------------------------
// syncUsers
// ---------------------------------------------------------------------------

describe("syncUsers", () => {
  // The bot id is memoized for the isolate's lifetime, and this suite's stubs
  // are what should decide it — not whichever test ran before.
  beforeEach(() => _resetBotInfoCacheForTest());

  it("syncs display names and isPrimaryOwner from users.list", async () => {
    stubSlack((method) => {
      if (method === "users.list")
        return {
          ok: true,
          members: [
            {
              id: "U1",
              profile: { real_name: "One" },
              is_primary_owner: true
            },
            { id: "U2", name: "two" }
          ]
        };
      return { ok: true };
    });
    const r = await syncUsers(null);
    expect((await getSlackUser("U1"))?.isPrimaryOwner).toBe(true);
    expect((await getSlackUser("U1"))?.displayName).toBe("One");
    expect((await getSlackUser("U2"))?.isPrimaryOwner).toBe(false);
    expect(r.usersUpserted).toBe(2);
  });

  it("sets isOrgAdmin from the admin channel's membership, not Slack's own flags", async () => {
    stubSlack((method, body) => {
      if (method === "auth.test") return { ok: true, user_id: "UBOT" };
      if (method === "users.list")
        return {
          ok: true,
          members: [
            // U1: a Slack workspace admin, but NOT in the admin channel
            { id: "U1", is_admin: true },
            // U2: no Slack admin flags, but IS in the admin channel
            { id: "U2" },
            // The bot is in the channel too; being there is not administering.
            { id: "UBOT" }
          ]
        };
      if (method === "conversations.members")
        return body.get("channel") === "CADM"
          ? { ok: true, members: ["U2", "UBOT"] }
          : { ok: true, members: [] };
      return { ok: true };
    });
    await syncUsers("CADM");
    expect((await getSlackUser("U1"))?.isOrgAdmin).toBe(false);
    expect((await getSlackUser("U2"))?.isOrgAdmin).toBe(true);
    expect((await getSlackUser("UBOT"))?.isOrgAdmin).toBe(false);
  });

  it("revokes standing from a user who has left the admin channel", async () => {
    // The convergence half: one pass both grants and revokes, so a membership
    // event the lifecycle workflow never saw is repaired here.
    await upsertSlackUser({ slackUserId: "U_was", isOrgAdmin: true });
    stubSlack((method, body) => {
      if (method === "auth.test") return { ok: true, user_id: "UBOT" };
      if (method === "users.list")
        return { ok: true, members: [{ id: "U_was" }] };
      if (method === "conversations.members")
        return body.get("channel") === "CADM"
          ? { ok: true, members: [] }
          : { ok: true, members: [] };
      return { ok: true };
    });
    await syncUsers("CADM");
    expect((await getSlackUser("U_was"))?.isOrgAdmin).toBe(false);
  });

  it("marks a registry user absent from users.list as deleted", async () => {
    await upsertSlackUser({ slackUserId: "U_gone_recon" });
    stubSlack((method) => {
      if (method === "users.list")
        return { ok: true, members: [{ id: "U_present" }] };
      return { ok: true };
    });
    const r = await syncUsers(null);
    expect((await getSlackUser("U_gone_recon"))?.deleted).toBe(true);
    expect(r.usersDeactivated).toBeGreaterThanOrEqual(1);
  });

  it("is idempotent on a second run", async () => {
    stubSlack((method, body) => {
      if (method === "auth.test") return { ok: true, user_id: "UBOT" };
      if (method === "users.list") return { ok: true, members: [{ id: "U1" }] };
      if (method === "conversations.members")
        return body.get("channel") === "CADM"
          ? { ok: true, members: ["U1"] }
          : { ok: true, members: [] };
      return { ok: true };
    });
    await syncUsers("CADM");
    const r2 = await syncUsers("CADM");
    expect(r2.usersDeactivated).toBe(0);
    expect(r2.usersUpserted).toBe(1);
  });
});
