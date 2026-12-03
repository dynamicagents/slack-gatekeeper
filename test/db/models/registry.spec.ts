import { describe, it, expect } from "vitest";
import {
  upsertSlackChannel,
  getSlackChannelName,
  getSlackChannelIdByName
} from "@/db/models/channels";
import {
  upsertSlackUser,
  getSlackUser,
  markUserDeleted
} from "@/db/models/users";
import {
  getAdminChannelId,
  getConfig,
  isAdminChannel,
  setAdminChannelId,
  setConfig,
  unsetConfig,
  getAdminIconUrl,
  setAdminIconUrl,
  getAdminDisplayName,
  setAdminDisplayName,
  SystemConfigKeys
} from "@/db/models/app-configs";
import { useStorageReset } from "../../helpers/storage";

useStorageReset();

// The small per-table registry suites, in one file: each pays a full D1 reset and
// migration replay per test, and a separate file for four assertions costs more in
// worker startup than the assertions cost to run. One `describe` per table, so a
// failure still names the table it came from.

describe("slack_channels", () => {
  it("inserts then updates the name by id (rename)", async () => {
    await upsertSlackChannel({ channelId: "C_up", name: "old-name" });
    await upsertSlackChannel({ channelId: "C_up", name: "new-name" });
    expect(await getSlackChannelName("C_up")).toBe("new-name");
  });

  it("resolves a channel id by name", async () => {
    await upsertSlackChannel({ channelId: "C_byname", name: "general" });
    expect(await getSlackChannelIdByName("general")).toBe("C_byname");
  });

  it("returns null for an unknown channel id", async () => {
    expect(await getSlackChannelName("C_nope")).toBeNull();
  });

  it("returns null for an unknown name", async () => {
    expect(await getSlackChannelIdByName("no-such-channel")).toBeNull();
  });
});

describe("slack_users", () => {
  it("inserts then updates by id (upsert)", async () => {
    await upsertSlackUser({ slackUserId: "U_up", displayName: "First" });
    await upsertSlackUser({ slackUserId: "U_up", displayName: "Second" });
    const u = await getSlackUser("U_up");
    expect(u?.displayName).toBe("Second");
  });

  it("does NOT clobber owner/admin flags on a membership-only upsert", async () => {
    await upsertSlackUser({
      slackUserId: "U_flags",
      isPrimaryOwner: true,
      isOrgAdmin: true
    });
    await upsertSlackUser({ slackUserId: "U_flags" });
    const u = await getSlackUser("U_flags");
    expect(u?.isPrimaryOwner).toBe(true);
    expect(u?.isOrgAdmin).toBe(true);
  });

  it("does NOT clobber a known display name with a null", async () => {
    await upsertSlackUser({ slackUserId: "U_name", displayName: "Known" });
    await upsertSlackUser({ slackUserId: "U_name", displayName: null });
    const u = await getSlackUser("U_name");
    expect(u?.displayName).toBe("Known");
  });

  it("marks a user deleted", async () => {
    await upsertSlackUser({ slackUserId: "U_del" });
    await markUserDeleted("U_del", true);
    expect((await getSlackUser("U_del"))?.deleted).toBe(true);
  });

  it("returns null for an unknown user", async () => {
    expect(await getSlackUser("U_nope")).toBeNull();
  });
});

describe("the config store", () => {
  it("returns null for an absent key", async () => {
    expect(await getConfig("missing_key")).toBeNull();
  });

  it("sets a value and reads it back", async () => {
    await setConfig("my_key", "my_value");
    expect(await getConfig("my_key")).toBe("my_value");
  });

  it("upserts (overwrites) an existing value", async () => {
    await setConfig("over_key", "v1");
    await setConfig("over_key", "v2");
    expect(await getConfig("over_key")).toBe("v2");
  });

  it("unsets a key (row deleted, get returns null)", async () => {
    await setConfig("del_key", "delete_me");
    await unsetConfig("del_key");
    expect(await getConfig("del_key")).toBeNull();
  });

  it("unset is a no-op when the key is absent", async () => {
    await expect(unsetConfig("never_set")).resolves.toBeUndefined();
  });

  it("SystemConfigKeys.SLACK_TEAM_ID is the reserved system key", () => {
    expect(SystemConfigKeys.SLACK_TEAM_ID).toBe("slack_team_id");
  });

  it("round-trips the admin channel, and answers isAdminChannel from it", async () => {
    expect(await getAdminChannelId()).toBeNull();
    // Unset means no channel is the admin channel — not that any is.
    expect(await isAdminChannel("C_ANY")).toBe(false);

    await setAdminChannelId("C_ADMIN");
    expect(await getAdminChannelId()).toBe("C_ADMIN");
    expect(await isAdminChannel("C_ADMIN")).toBe(true);
    expect(await isAdminChannel("C_OTHER")).toBe(false);
    expect(await isAdminChannel("")).toBe(false);
  });

  it("round-trips the admin's avatar URL (null when unset)", async () => {
    expect(await getAdminIconUrl()).toBeNull();
    await setAdminIconUrl("https://gw.example.com/icons/admin/a.jpg");
    expect(await getAdminIconUrl()).toBe(
      "https://gw.example.com/icons/admin/a.jpg"
    );
    await setAdminIconUrl("https://gw.example.com/icons/admin/b.jpg");
    expect(await getAdminIconUrl()).toBe(
      "https://gw.example.com/icons/admin/b.jpg"
    );
  });

  it("round-trips the admin's display name (null when unset)", async () => {
    expect(await getAdminDisplayName()).toBeNull();
    await setAdminDisplayName("Ops Bot");
    expect(await getAdminDisplayName()).toBe("Ops Bot");
    await setAdminDisplayName("Support Bot");
    expect(await getAdminDisplayName()).toBe("Support Bot");
  });
});
