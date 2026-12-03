import { beforeEach, describe, it, expect } from "vitest";
import {
  handleTeamJoin,
  handleMemberJoined,
  handleMemberLeft
} from "@/workflows/lifecycle";
import { getSlackUser } from "@/db/models/users";
import { setAdminChannelId } from "@/db/models/app-configs";
import type { LifecycleWorkflowParams } from "@/slack/types";
import { useStorageReset } from "../helpers/storage";

useStorageReset();

const BOT = "UBOT";
const ADMIN_CHANNEL = "C_ADMIN";

beforeEach(async () => {
  await setAdminChannelId(ADMIN_CHANNEL);
});

function params(
  overrides: Partial<LifecycleWorkflowParams> & { type: string }
): LifecycleWorkflowParams {
  return { eventId: "ev", raw: {}, ...overrides };
}

/** Whether this user administers the agents, as the registry records it. */
async function administers(userId: string): Promise<boolean | null> {
  const user = await getSlackUser(userId);
  return user ? user.isOrgAdmin : null;
}

describe("handleTeamJoin", () => {
  it("registers the new user with a display name from the envelope", async () => {
    await handleTeamJoin(
      params({
        type: "team_join",
        userId: "U_new",
        displayName: "New Bie"
      })
    );
    const u = await getSlackUser("U_new");
    expect(u?.displayName).toBe("New Bie");
    expect(u?.isPrimaryOwner).toBe(false);
    expect(u?.isOrgAdmin).toBe(false);
  });

  it("ignores a team_join with no user id", async () => {
    await expect(
      handleTeamJoin(params({ type: "team_join" }))
    ).resolves.toBeUndefined();
  });
});

describe("handleMemberJoined", () => {
  it("makes a member of the admin channel an admin at once", async () => {
    // Not at the next reconcile: the flag is the permission, so the join grants
    // it immediately.
    await handleMemberJoined(
      params({
        type: "member_joined_channel",
        userId: "U_join",
        channelId: ADMIN_CHANNEL
      }),
      BOT
    );
    expect(await administers("U_join")).toBe(true);
  });

  it("ignores joins to any other channel", async () => {
    await handleMemberJoined(
      params({
        type: "member_joined_channel",
        userId: "U_reg",
        channelId: "C_REGULAR"
      }),
      BOT
    );
    expect(await getSlackUser("U_reg")).toBeNull();
  });

  it("ignores the bot's own join to the admin channel", async () => {
    await handleMemberJoined(
      params({
        type: "member_joined_channel",
        userId: BOT,
        channelId: ADMIN_CHANNEL
      }),
      BOT
    );
    expect(await getSlackUser(BOT)).toBeNull();
  });

  it("is idempotent on replay", async () => {
    const p = params({
      type: "member_joined_channel",
      userId: "U_rep",
      channelId: ADMIN_CHANNEL
    });
    await handleMemberJoined(p, BOT);
    await handleMemberJoined(p, BOT);
    expect(await administers("U_rep")).toBe(true);
  });

  it("does nothing while no admin channel is configured", async () => {
    await setAdminChannelId("C_SOMETHING_ELSE");
    await handleMemberJoined(
      params({
        type: "member_joined_channel",
        userId: "U_nope",
        channelId: ADMIN_CHANNEL
      }),
      BOT
    );
    expect(await getSlackUser("U_nope")).toBeNull();
  });
});

describe("handleMemberLeft", () => {
  it("revokes admin standing when they leave the admin channel", async () => {
    const join = params({
      type: "member_joined_channel",
      userId: "U_gone",
      channelId: ADMIN_CHANNEL
    });
    await handleMemberJoined(join, BOT);
    await handleMemberLeft(
      params({
        type: "member_left_channel",
        userId: "U_gone",
        channelId: ADMIN_CHANNEL
      }),
      BOT
    );
    expect(await administers("U_gone")).toBe(false);
  });

  it("keeps the rest of the user's row when it revokes", async () => {
    await handleTeamJoin(
      params({ type: "team_join", userId: "U_named", displayName: "Named" })
    );
    await handleMemberJoined(
      params({
        type: "member_joined_channel",
        userId: "U_named",
        channelId: ADMIN_CHANNEL
      }),
      BOT
    );
    await handleMemberLeft(
      params({
        type: "member_left_channel",
        userId: "U_named",
        channelId: ADMIN_CHANNEL
      }),
      BOT
    );
    const u = await getSlackUser("U_named");
    expect(u?.isOrgAdmin).toBe(false);
    expect(u?.displayName).toBe("Named");
  });

  it("leaving any other channel is a no-op", async () => {
    await expect(
      handleMemberLeft(
        params({
          type: "member_left_channel",
          userId: "U_any",
          channelId: "C_REG2"
        }),
        BOT
      )
    ).resolves.toBeUndefined();
    expect(await getSlackUser("U_any")).toBeNull();
  });
});
