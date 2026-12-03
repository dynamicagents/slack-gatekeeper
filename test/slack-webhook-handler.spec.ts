import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import {
  handleSlackEvent,
  _resetAnchorCacheForTest,
  _resetPublicUrlCacheForTest
} from "../src/slack-webhook-handler";
import type { MessageWorkflowParams } from "../src/slack-webhook-handler";
import { slackHeaders } from "./helpers/slack";
import {
  getConfig,
  setConfig,
  SystemConfigKeys
} from "@/db/models/app-configs";
import { MAX_WOKEN_AGENTS, STOP_REACTION } from "@/workflows/reaction";
import { completeAgentTask, createAgentTask } from "@/db/models/agent-tasks";
import { _resetBotInfoCacheForTest } from "@/wrappers/slack";
import { stubSlack } from "./wrappers/slack-stub";
import { useStorageReset } from "./helpers/storage";

useStorageReset();

// The handler adds the 🛑 reaction inline via a real Slack API call, so every
// test needs global fetch stubbed. Tests that assert on the reaction re-stub
// with a capturing handler; this default keeps the rest benign.
beforeEach(() => stubSlack(() => ({ ok: true })));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Spy on a workflow binding's `create`, resolving to a throwaway instance.
// Returns the spy so tests can assert on it. Because the handler now reads the
// workflow bindings off the global `env`, the spy replaces the real create.
function spyWorkflow(
  binding:
    | "MESSAGE_WORKFLOW"
    | "REACTION_WORKFLOW"
    | "LIFECYCLE_WORKFLOW"
    | "CANCEL_WORKFLOW"
) {
  return vi
    .spyOn(env[binding], "create")
    .mockResolvedValue({} as WorkflowInstance);
}

// Like `spyWorkflow`, but emulating the platform's dedupe: the first create() for
// an instance id resolves, and a second with the same id rejects the way Workflows
// does. That rejection is the only thing telling a Slack redelivery of an
// `event_id` apart from its first delivery, so a test that posts the same event
// twice has to see it — a plain `mockResolvedValue` makes every retry look like a
// first delivery and hides whatever the handler does once per created instance.
// Returns the spy alongside the ids actually created, so a test can tell "called
// twice" from "created once".
function spyDedupingWorkflow(binding: Parameters<typeof spyWorkflow>[0]) {
  const instances: string[] = [];
  const create = spyWorkflow(binding);
  create.mockImplementation(async (options?: { id?: string }) => {
    const id = options?.id ?? "";
    if (instances.includes(id)) {
      throw new Error(`instance with id ${id} already exists`);
    }
    instances.push(id);
    return {} as WorkflowInstance;
  });
  return { create, instances };
}

// A channel_messages agent on C1 so the handler's target gate resolves ≥1 agent
// and still fires the message/reaction workflows (app_mention, edits, plain msgs).
beforeEach(async () => {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id) VALUES ('wf-c1', 'remote', 1, 'channel_messages', 'https://example.com/wf-c1', 'main', 3600, 0)"
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C1', 'wf-c1')"
  ).run();
});

async function post(body: string, headers?: Record<string, string>) {
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    },
    passThroughOnException: () => {}
  } as unknown as ExecutionContext;
  const res = await handleSlackEvent(
    new Request("https://example.com/slack/events", {
      method: "POST",
      headers: headers ?? (await slackHeaders(body)),
      body
    }),
    ctx
  );
  await Promise.allSettled(waitUntilPromises);
  return res;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

describe("verification", () => {
  it("rejects a missing / wrong signature with 401", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const bad = await slackHeaders(body, "wrong-secret");
    const res = await post(body, bad);
    expect(res.status).toBe(401);
  });

  it("rejects missing signature headers with 401", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const res = await post(body, {
      "Content-Type": "application/json"
    });
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// url_verification challenge
// ---------------------------------------------------------------------------

describe("url_verification", () => {
  it("echoes the challenge", async () => {
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "abc123"
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    const json: { challenge: string } = await res.json();
    expect(json.challenge).toBe("abc123");
  });
});

// ---------------------------------------------------------------------------
// Message Workflow — app_mention and DM
// ---------------------------------------------------------------------------

describe("message events", () => {
  it("triggers the Message Workflow for an app_mention, keyed by event_id", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvMention",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({
      id: "EvMention",
      params: expect.objectContaining({
        eventId: "EvMention",
        eventType: "app_mention",
        channelId: "C1",
        userId: "U1"
      })
    });
  });

  it("triggers the Message Workflow for a direct message", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvDm",
      event: {
        type: "message",
        channel_type: "im",
        user: "U2",
        text: "hey",
        ts: "1700000000.000200",
        channel: "D1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ id: "EvDm" })
    );
  });

  it("ignores a bot's own DM (no workflow triggered)", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBot",
      event: {
        type: "message",
        channel_type: "im",
        bot_id: "B1",
        text: "I am a bot",
        ts: "1700000000.000300",
        channel: "D1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Fan-out limit — at most MAX_WOKEN_AGENTS agents per message
// ---------------------------------------------------------------------------

describe("fan-out limit", () => {
  // One more channel_messages agent on a channel than a message may wake.
  const seeded = Array.from(
    { length: MAX_WOKEN_AGENTS + 1 },
    (_, i) => `fan-${String(i).padStart(3, "0")}`
  );

  // Seeded in reverse name order, so row order and name order disagree: a clamp
  // that kept whatever `resolveTargets` happened to read first would keep a
  // different set than the one asserted below.
  beforeEach(async () => {
    const reversed = [...seeded].reverse();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id) VALUES ${reversed
        .map(
          (name) =>
            `('${name}','remote',1,'channel_messages','https://example.com/${name}','main',3600,0)`
        )
        .join(",")}`
    ).run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ${reversed
        .map((name) => `('C_WIDE','${name}')`)
        .join(",")}`
    ).run();
  });

  const wideMessage = (eventId: string) =>
    JSON.stringify({
      type: "event_callback",
      event_id: eventId,
      team_id: "T1",
      event: {
        type: "message",
        channel_type: "channel",
        user: "U1",
        text: "everyone take a look at this",
        channel: "C_WIDE",
        ts: "1700000000.000700"
      }
    });

  const wokenBy = (
    create: ReturnType<typeof spyWorkflow>,
    nth: number
  ): string[] => {
    const call = create.mock.calls[nth]?.[0] as
      { params: MessageWorkflowParams } | undefined;
    return (call?.params.targets ?? []).map((t) => t.agent.name);
  };

  it("wakes at most MAX_WOKEN_AGENTS agents, says so, and skips the rest", async () => {
    // Deduping spies: the second delivery below is a Slack retry of the same
    // `event_id`, and only the platform's duplicate-instance error tells it apart
    // from a first delivery.
    const message = spyDedupingWorkflow("MESSAGE_WORKFLOW");
    const reaction = spyDedupingWorkflow("REACTION_WORKFLOW");
    const create = message.create;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const posts: string[] = [];
    stubSlack((method, body) => {
      if (method === "chat.postMessage") posts.push(body.get("text") ?? "");
      return { ok: true, ts: "1700000000.000701" };
    });

    const res = await post(wideMessage("EvWide"));
    expect(res.status).toBe(200);

    // Exactly one fan-out, 99 agents wide — the whole resolved set less the one
    // that didn't fit. Nothing is dispatched for the extra: it never reaches the
    // workflow that would dispatch it.
    expect(create).toHaveBeenCalledOnce();
    const woken = wokenBy(create, 0);
    expect(woken).toHaveLength(MAX_WOKEN_AGENTS);
    expect([...woken].sort()).toEqual(seeded.slice(0, MAX_WOKEN_AGENTS));
    expect(woken).not.toContain(seeded[seeded.length - 1]);

    // Never silent in either direction: a log line for the operator...
    expect(
      err.mock.calls.some(([msg]) =>
        String(msg).includes("fan-out over the woken-agent limit")
      )
    ).toBe(true);
    // ...and one line in the thread for the humans, naming the limit and that
    // the rest were skipped.
    const noticesOf = (texts: string[]) =>
      texts.filter((t) => t.includes("gatekeeper's limit"));
    const notice = noticesOf(posts)[0];
    expect(notice).toContain(`${seeded.length} agents`);
    expect(notice).toContain(`limit of ${MAX_WOKEN_AGENTS} per message`);
    expect(notice).toContain("the other 1 was skipped");

    // A Slack retry of the same delivery must wake the same 99: the dedupe
    // anchors derived from `event_id` would otherwise cover a different fan-out
    // than the first delivery's.
    await post(wideMessage("EvWide"));
    expect(wokenBy(create, 1)).toEqual(woken);

    // Both deliveries reached `create`, and both workflows were created exactly
    // once — the retry's create is the duplicate the platform rejects.
    expect(create).toHaveBeenCalledTimes(2);
    expect(message.instances).toEqual(["EvWide"]);
    expect(reaction.instances).toEqual(["react-EvWide"]);
    // So the warning is in the thread once. It is user-visible, and the fan-out it
    // warns about happened once: posting it per delivery rather than per created
    // instance repeated it for every Slack retry.
    expect(noticesOf(posts)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Parallel Reaction Workflow — 🛑 on the trigger message
// ---------------------------------------------------------------------------

interface ReactionAddCall {
  channel: string;
  timestamp: string;
  name: string;
}

/**
 * Capture reactions.add calls. By default all Slack calls resolve ok; pass a
 * `respond` to simulate failures (e.g. missing_scope).
 */
function captureAddReactions(
  respond: () => unknown = () => ({ ok: true })
): ReactionAddCall[] {
  const calls: ReactionAddCall[] = [];
  stubSlack((method, body) => {
    if (method === "reactions.add") {
      calls.push({
        channel: body.get("channel") ?? "",
        timestamp: body.get("timestamp") ?? "",
        name: body.get("name") ?? ""
      });
    }
    return respond();
  });
  return calls;
}

describe("reaction workflow", () => {
  it("adds the 🛑 reaction inline and starts the removal workflow", async () => {
    const reactionCreate = spyWorkflow("REACTION_WORKFLOW");
    // The message workflow is stubbed although nothing here asserts on it: left
    // real it dispatches to `wf-c1` for real, finds no approved domain, and
    // posts an "unreachable" notice into the thread after this test has ended —
    // which another test's Slack capture then sees as a post of its own.
    spyWorkflow("MESSAGE_WORKFLOW");
    const adds = captureAddReactions();
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvReact",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);

    // The 🛑 reaction is added inline on the trigger message (not by the workflow).
    expect(adds).toEqual([
      {
        channel: "C1",
        timestamp: "1700000000.000100",
        name: STOP_REACTION
      }
    ]);

    // The removal workflow is started, keyed by the trigger message.
    expect(reactionCreate).toHaveBeenCalledOnce();
    expect(reactionCreate).toHaveBeenCalledWith({
      id: "react-EvReact",
      params: {
        eventId: "EvReact",
        channelId: "C1",
        ts: "1700000000.000100"
      }
    });
  });

  it("still acks 200 when adding the reaction fails (best-effort)", async () => {
    const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
    captureAddReactions(() => ({ ok: false, error: "missing_scope" }));
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvReactAddFail",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    // The message workflow is authoritative and still runs.
    expect(messageCreate).toHaveBeenCalledOnce();
  });

  it("still acks 200 when starting the removal workflow fails (best-effort)", async () => {
    const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
    const reactionCreate = vi
      .spyOn(env.REACTION_WORKFLOW, "create")
      .mockImplementation(() => {
        throw new Error("reaction boom");
      });
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvReactFail",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@UBOT> hi",
        ts: "1700000000.000100",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    // The message workflow is authoritative and still runs.
    expect(messageCreate).toHaveBeenCalledOnce();
    expect(reactionCreate).toHaveBeenCalledOnce();
  });

  describe("in a thread whose agent has a task open", () => {
    const THREAD = "1700000000.000100";

    function threadReply(eventId: string): string {
      return JSON.stringify({
        type: "event_callback",
        event_id: eventId,
        team_id: "T1",
        event: {
          type: "message",
          channel_type: "channel",
          user: "U1",
          text: "one more thing",
          ts: "1700000000.000200",
          thread_ts: THREAD,
          channel: "C1"
        }
      });
    }

    beforeEach(() =>
      createAgentTask({
        token: "tok-open",
        taskId: "task-open",
        agentName: "wf-c1",
        channelId: "C1",
        messageTs: THREAD,
        replyThreadTs: THREAD,
        eventId: "EvOpen",
        startedBy: "U1"
      })
    );

    it("gives the message no 🛑 and no removal workflow: it joins the task", async () => {
      const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
      const reactionCreate = spyWorkflow("REACTION_WORKFLOW");
      const adds = captureAddReactions();

      expect((await post(threadReply("EvJoin"))).status).toBe(200);

      // The opening message's 🛑 is the task's; this one has nothing to stop.
      expect(adds).toEqual([]);
      expect(reactionCreate).not.toHaveBeenCalled();
      expect(messageCreate).toHaveBeenCalledWith({
        id: "EvJoin",
        params: expect.objectContaining({ stopped: false })
      });
    });

    it("gives it both when the lookup fails, rather than dropping it", async () => {
      const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
      const reactionCreate = spyWorkflow("REACTION_WORKFLOW");
      const adds = captureAddReactions();
      // The open-task lookup throws; the workflow decides for good.
      await env.DB.prepare(
        "ALTER TABLE agent_tasks RENAME TO agent_tasks_away"
      ).run();
      try {
        expect((await post(threadReply("EvLookup"))).status).toBe(200);
      } finally {
        await env.DB.prepare(
          "ALTER TABLE agent_tasks_away RENAME TO agent_tasks"
        ).run();
      }

      expect(adds).toHaveLength(1);
      expect(reactionCreate).toHaveBeenCalledOnce();
      expect(messageCreate).toHaveBeenCalledWith({
        id: "EvLookup",
        params: expect.objectContaining({ stopped: true })
      });
    });

    it("gives it both once that task has ended, since it starts one", async () => {
      await completeAgentTask("tok-open");
      const messageCreate = spyWorkflow("MESSAGE_WORKFLOW");
      const reactionCreate = spyWorkflow("REACTION_WORKFLOW");
      const adds = captureAddReactions();

      await post(threadReply("EvAfter"));

      expect(adds).toEqual([
        { channel: "C1", timestamp: "1700000000.000200", name: STOP_REACTION }
      ]);
      expect(reactionCreate).toHaveBeenCalledOnce();
      expect(messageCreate).toHaveBeenCalledWith({
        id: "EvAfter",
        params: expect.objectContaining({ stopped: true })
      });
    });
  });

  it("does not react or start a removal workflow for lifecycle events", async () => {
    const reactionCreate = spyWorkflow("REACTION_WORKFLOW");
    const adds = captureAddReactions();
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvJoinNoReact",
      team_id: "T1",
      event: { type: "member_joined_channel", user: "U2", channel: "C1" }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(adds).toEqual([]);
    expect(reactionCreate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Stop reaction → Cancel Workflow
// ---------------------------------------------------------------------------

describe("stop reaction (cancel)", () => {
  beforeEach(() => _resetBotInfoCacheForTest());

  function reactionBody(
    over: {
      eventId?: string;
      type?: string;
      user?: string;
      reaction?: string;
    } = {}
  ) {
    return JSON.stringify({
      type: "event_callback",
      event_id: over.eventId ?? "EvStop",
      team_id: "T1",
      event: {
        type: over.type ?? "reaction_added",
        user: over.user ?? "U2",
        reaction: over.reaction ?? STOP_REACTION,
        item: { type: "message", channel: "C1", ts: "1700.1" }
      }
    });
  }

  it("triggers the CancelWorkflow for a human 🛑 on a message", async () => {
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const res = await post(reactionBody());
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({
      id: "EvStop",
      params: expect.objectContaining({
        channelId: "C1",
        ts: "1700.1",
        userId: "U2"
      })
    });
  });

  it("ignores a non-stop emoji reaction", async () => {
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const res = await post(
      reactionBody({ eventId: "EvOther", reaction: "thumbsup" })
    );
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("ignores reaction_removed", async () => {
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const res = await post(
      reactionBody({ eventId: "EvRem", type: "reaction_removed" })
    );
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("does not cancel on the gatekeeper's own 🛑 (self-reaction filter)", async () => {
    // auth.test resolves the bot user id; a reaction by that same user is ours.
    stubSlack((method) =>
      method === "auth.test"
        ? { ok: true, user_id: "UBOT", team_id: "T1" }
        : { ok: true }
    );
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const res = await post(reactionBody({ eventId: "EvSelf", user: "UBOT" }));
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Lifecycle Workflow
// ---------------------------------------------------------------------------

describe("lifecycle events", () => {
  it("triggers the Lifecycle Workflow for member_joined_channel", async () => {
    const create = spyWorkflow("LIFECYCLE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvJoin",
      team_id: "T1",
      event: { type: "member_joined_channel", user: "U2", channel: "C1" }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith({
      id: "EvJoin",
      params: expect.objectContaining({ type: "member_joined_channel" })
    });
  });

  it("triggers the Lifecycle Workflow for member_left_channel", async () => {
    const create = spyWorkflow("LIFECYCLE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvLeft",
      event: { type: "member_left_channel", user: "U2", channel: "C1" }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledOnce();
  });

  it("triggers the Lifecycle Workflow for team_join", async () => {
    const create = spyWorkflow("LIFECYCLE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvTeam",
      team_id: "T1",
      event: { type: "team_join", user: { id: "U9", name: "newbie" } }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          type: "team_join",
          userId: "U9",
          displayName: "newbie"
        })
      })
    );
  });

  it("routes message_changed edits to the Message Workflow", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvEdit",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        channel_type: "channel",
        message: { ts: "1700000000.1", user: "U1", text: "new" },
        previous_message: { ts: "1700000000.1", user: "U1", text: "old" }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ editKind: "edited", text: "new" })
      })
    );
  });

  it("ignores a message_changed whose text is unchanged (metadata-only, e.g. link unfurl)", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvEditNoOp",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        channel_type: "channel",
        message: { ts: "1700000000.1", user: "U1", text: "see github.com/x" },
        previous_message: {
          ts: "1700000000.1",
          user: "U1",
          text: "see github.com/x"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("ignores a message_changed that differs only in whitespace", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvEditWs",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        channel_type: "channel",
        message: { ts: "1700000000.1", user: "U1", text: "hello  world " },
        previous_message: {
          ts: "1700000000.1",
          user: "U1",
          text: "hello world"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("ignores a channel message_changed authored by the bot (its own HITL-prompt edit)", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBotEdit",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        channel_type: "channel",
        // The bot flipping its approval prompt to the answered state. `bot_id`
        // lives on the nested message, so the top-level bot filter never sees it.
        message: {
          ts: "1700000000.1",
          bot_id: "B_SELF",
          text: "Answered: Approve"
        },
        previous_message: {
          ts: "1700000000.1",
          bot_id: "B_SELF",
          text: "Delete agent *temp-test-1*?"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("ignores a DM message_changed authored by the bot (its own ask_user edit)", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBotDmEdit",
      event: {
        type: "message",
        channel_type: "im",
        subtype: "message_changed",
        channel: "D1",
        message: {
          ts: "1700000000.1",
          bot_id: "B_SELF",
          text: "Answered: Paris"
        },
        previous_message: {
          ts: "1700000000.1",
          bot_id: "B_SELF",
          text: "Which city?"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("extracts userId from message.edited.user when message.user is absent (channel message_changed)", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvEditedUser",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        channel_type: "channel",
        message: {
          ts: "1700000000.1",
          edited: { user: "U_EDITOR" },
          text: "new"
        },
        previous_message: { ts: "1700000000.1", text: "old" }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          userId: "U_EDITOR",
          editKind: "edited"
        })
      })
    );
  });

  it("ignores a channel message_deleted when no user id is available", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvDelNoUser",
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C1",
        channel_type: "channel",
        deleted_ts: "1700000000.1",
        previous_message: { ts: "1700000000.1", text: "gone" }
        // no user on previous_message
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("ignores a DM message_changed when no user id is available", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvDmEditNoUser",
      event: {
        type: "message",
        channel_type: "im",
        subtype: "message_changed",
        channel: "D1",
        message: { ts: "1700000000.1", text: "new" },
        previous_message: { ts: "1700000000.1", text: "old" }
        // no user anywhere
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("ignores a DM message_deleted when no user id is available", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvDmDelNoUser",
      event: {
        type: "message",
        channel_type: "im",
        subtype: "message_deleted",
        channel: "D1",
        deleted_ts: "1700000000.1",
        previous_message: { ts: "1700000000.1", text: "gone" }
        // no user on previous_message
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });

  it("routes a DM message_deleted to the Message Workflow when user id is present", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvDmDel",
      event: {
        type: "message",
        channel_type: "im",
        subtype: "message_deleted",
        channel: "D1",
        deleted_ts: "1700000000.1",
        previous_message: { ts: "1700000000.1", user: "U3", text: "gone" }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ userId: "U3", editKind: "deleted" })
      })
    );
  });

  it("wakes a mention-only agent when its name appears in prevText of a message_deleted", async () => {
    // Register a mention-only agent named "del-agent" on channel C1.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id) VALUES ('del-agent', 'remote', 1, 'mention', 'https://example.com/del-agent', 'main', 3600, 0)"
    ).run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C1', 'del-agent')"
    ).run();

    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvChDel",
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C1",
        channel_type: "channel",
        deleted_ts: "1700000000.1",
        previous_message: {
          ts: "1700000000.1",
          user: "U4",
          text: "hey @del-agent please check this"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    // The mention-only agent must be woken even though base.text is empty.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ editKind: "deleted" })
      })
    );
  });

  it("does not wake a mention-only agent when its name appears in neither text nor prevText of a message_deleted", async () => {
    // Register a mention-only agent named "quiet-agent" on channel C1.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, workspace_id) VALUES ('quiet-agent', 'remote', 1, 'mention', 'https://example.com/quiet-agent', 'main', 3600, 0)"
    ).run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C1', 'quiet-agent')"
    ).run();

    // Use a separate channel with only the mention-only agent (no channel_messages
    // agent) so the no-targets path is exercised cleanly.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C_QUIET', 'quiet-agent')"
    ).run();

    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvChDelNoMention",
      event: {
        type: "message",
        subtype: "message_deleted",
        channel: "C_QUIET",
        channel_type: "channel",
        deleted_ts: "1700000000.2",
        previous_message: {
          ts: "1700000000.2",
          user: "U4",
          text: "nothing relevant here"
        }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Ignored events
// ---------------------------------------------------------------------------

describe("ignored events", () => {
  it("routes a bare channel message to the Message Workflow", async () => {
    const message = spyWorkflow("MESSAGE_WORKFLOW");
    const lifecycle = spyWorkflow("LIFECYCLE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvCh",
      event: {
        type: "message",
        channel_type: "channel",
        user: "U1",
        text: "hello",
        channel: "C1",
        ts: "1700000000.1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(message).toHaveBeenCalledOnce();
    expect(lifecycle).not.toHaveBeenCalled();
  });

  it("acks 200 for a slash command", async () => {
    const body = "command=%2Ffoo&channel_id=C1&user_id=U1&team_id=T1&text=bar";
    const res = await post(body, {
      ...(await slackHeaders(body)),
      "Content-Type": "application/x-www-form-urlencoded"
    });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Missing event_id — the idempotency gate
// ---------------------------------------------------------------------------

describe("malformed envelopes", () => {
  // `event_id` anchors every dedupe point (workflow instance ids, the
  // agent_tasks token PK). Without it a Slack retry would double-dispatch, so
  // the delivery is rejected rather than handled with a substituted id.
  it("rejects an app_mention with no event_id", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event: {
        type: "app_mention",
        user: "U1",
        text: "<@B1> hi",
        channel: "C1",
        ts: "1700000000.1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a channel message with no event_id", async () => {
    const create = spyWorkflow("MESSAGE_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event: {
        type: "message",
        channel_type: "channel",
        user: "U1",
        text: "hello",
        channel: "C1",
        ts: "1700000000.1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a 🛑 reaction with no event_id", async () => {
    const create = spyWorkflow("CANCEL_WORKFLOW");
    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event: {
        type: "reaction_added",
        user: "U2",
        reaction: STOP_REACTION,
        item: { type: "message", channel: "C1", ts: "1700.1" }
      }
    });
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  // The gate keys off `type === "event_callback"`, not off the payload kind, so
  // that everything below still acks 200. These are the regression guards that
  // keep it from over-reaching onto traffic that never carries an event_id.
  it("acks 200 for a non-event_callback envelope (app_rate_limited)", async () => {
    const body = JSON.stringify({
      type: "app_rate_limited",
      team_id: "T1",
      minute_rate_limited: 1700000000
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  it("acks 200 for an arbitrary non-Slack-shaped POST", async () => {
    const body = JSON.stringify({ type: "some_unknown_thing" });
    const res = await post(body);
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Retry dedupe and error handling
// ---------------------------------------------------------------------------

describe("error handling", () => {
  it("acks 200 when the workflow instance already exists (Slack retry)", async () => {
    vi.spyOn(env.MESSAGE_WORKFLOW, "create").mockRejectedValue(
      new Error("instance with id EvMention already exists")
    );
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvMention",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  /** Every Slack call, by method, with what a notice would carry. */
  function captureSlackCalls(): { method: string; text?: string }[] {
    const calls: { method: string; text?: string }[] = [];
    stubSlack((method, body) => {
      calls.push({ method, text: body.get("text") ?? undefined });
      return { ok: true, ts: "1.2" };
    });
    return calls;
  }

  const mention = (eventId: string) =>
    JSON.stringify({
      type: "event_callback",
      event_id: eventId,
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });

  it("retries a create that fails, then says so in the thread and takes the 🛑 off", async () => {
    // Slack is acked before the create runs, so it never redelivers: a message
    // whose workflow never starts is lost unless the thread is told.
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockRejectedValue(new Error("internal error"));
    spyWorkflow("REACTION_WORKFLOW");
    const calls = captureSlackCalls();

    const res = await post(mention("EvBoom"));

    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(3);
    const posts = calls.filter((c) => c.method === "chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("didn't reach its agents");
    expect(calls.map((c) => c.method)).toEqual(
      expect.arrayContaining(["reactions.add", "reactions.remove"])
    );
  }, 15_000);

  it("counts a create that takes on a retry as this delivery's own", async () => {
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockRejectedValueOnce(new Error("internal error"))
      // The first attempt did start the instance; only its answer was lost.
      .mockRejectedValueOnce(
        new Error("instance with id EvLate already exists")
      );
    spyWorkflow("REACTION_WORKFLOW");
    const calls = captureSlackCalls();

    await post(mention("EvLate"));

    expect(create).toHaveBeenCalledTimes(2);
    expect(calls.filter((c) => c.method === "chat.postMessage")).toEqual([]);
    expect(calls.map((c) => c.method)).not.toContain("reactions.remove");
  });
});

// ---------------------------------------------------------------------------
// Team-id guard
// ---------------------------------------------------------------------------

describe("team guard", () => {
  // These assert the guard, not what the event goes on to do, so the message
  // workflow is stubbed: a real one would dispatch and post after the test.
  beforeEach(() => spyWorkflow("MESSAGE_WORKFLOW"));

  afterEach(() => {
    // D1 is reset before each test (`useStorageReset()` above); only the
    // isolate-level memo needs manual clearing.
    _resetAnchorCacheForTest();
  });

  it("passes through when no anchor is stored (bootstrap grace window)", async () => {
    // No anchor set — first event ever should be allowed.
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvGrace",
      team_id: "T_ANY",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  it("passes through when event team_id matches the pinned anchor", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_MATCH");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvMatch",
      team_id: "T_MATCH",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  it("returns 403 when event team_id mismatches the pinned anchor", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBad",
      team_id: "T_WRONG",
      event: {
        type: "app_mention",
        user: "U1",
        text: "hi",
        ts: "1.1",
        channel: "C1"
      }
    });
    const res = await post(body);
    expect(res.status).toBe(403);
  });

  it("blocks lifecycle events with mismatching team_id", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvBadLifecycle",
      team_id: "T_WRONG",
      event: { type: "member_joined_channel", user: "U2", channel: "C1" }
    });
    const res = await post(body);
    expect(res.status).toBe(403);
  });

  it("passes through when the event carries no team_id (skip-check path)", async () => {
    // Anchor is pinned but event has no team_id — should still pass (Q6).
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvNoTeam",
      // no team_id field at the envelope level
      event: { type: "member_left_channel", user: "U2", channel: "C1" }
    });
    const res = await post(body);
    expect(res.status).toBe(200);
  });

  it("url_verification challenge is never blocked by the team guard", async () => {
    await setConfig(SystemConfigKeys.SLACK_TEAM_ID, "T_RIGHT");
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "abc_guard"
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    const json: { challenge: string } = await res.json();
    expect(json.challenge).toBe("abc_guard");
  });
});

// ---------------------------------------------------------------------------
// Public-URL discovery — the JWT issuer/jku anchor is recorded only AFTER the
// Slack signature is verified, so an unauthenticated caller can't poison it.
// ---------------------------------------------------------------------------

describe("public url discovery", () => {
  afterEach(() => {
    _resetPublicUrlCacheForTest();
  });

  it("persists the gatekeeper public origin after a verified request", async () => {
    _resetPublicUrlCacheForTest();
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await getConfig(SystemConfigKeys.PUBLIC_URL)).toBe(
      "https://example.com"
    );
  });

  it("does NOT persist the origin when the signature is invalid", async () => {
    _resetPublicUrlCacheForTest();
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    const bad = await slackHeaders(body, "wrong-secret");
    const res = await post(body, bad);
    expect(res.status).toBe(401);
    expect(await getConfig(SystemConfigKeys.PUBLIC_URL)).toBeNull();
  });
});
