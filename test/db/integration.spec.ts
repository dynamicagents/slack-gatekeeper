import { describe, it, expect } from "vitest";
import {
  getAgent,
  getAgentChannels,
  listAgents,
  registerAgent,
  updateAgent,
  unregisterAgent,
  attachAgentChannel,
  detachAgentChannel
} from "@/db/models/agents";
import { createAgentTask, getAgentTaskByToken } from "@/db/models/agent-tasks";
import { createHitlForm, getHitlForm } from "@/db/models/hitl-forms";
import { useStorageReset } from "../helpers/storage";
import { choiceForm } from "../helpers/hitl";

useStorageReset();

describe("agents — registry CRUD", () => {
  it("registers, updates, and unregisters a custom agent", async () => {
    const row = await registerAgent({
      name: "crud-agent-1",
      kind: "remote",
      displayName: "Crud Agent 1",
      a2aEndpoint: "https://example.com/crud-1",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(row).toMatchObject({
      name: "crud-agent-1",
      kind: "remote"
    });
    expect(row.enabled).toBe(true);

    const updated = await updateAgent("crud-agent-1", {
      displayName: "Renamed",
      enabled: false,
      a2aEndpoint: "https://example.com/a2a",
      tenantId: "main"
    });
    expect(updated).toMatchObject({
      displayName: "Renamed",
      enabled: false,
      a2aEndpoint: "https://example.com/a2a",
      tenantId: "main"
    });

    await unregisterAgent("crud-agent-1");
    expect(await getAgent("crud-agent-1")).toBeNull();
  });

  it("lists every registered agent, built-ins included", async () => {
    // One registry, and the admin sees all of it — there is nothing left to
    // scope a listing by.
    await registerAgent({
      name: "crud-agent-listed",
      kind: "remote",
      a2aEndpoint: "https://example.com/crud-listed",
      tenantId: "main",
      notifyOn: "mention"
    });
    const names = (await listAgents()).map((a) => a.name);
    expect(names).toContain("crud-agent-listed");
    expect(names).toContain("admin");
    expect(names).toContain("onboarding");
  });

  it("attach/detach channels and cascade on unregister", async () => {
    await registerAgent({
      name: "crud-agent-ch",
      kind: "remote",
      a2aEndpoint: "https://example.com/crud-ch",
      tenantId: "main",
      notifyOn: "mention"
    });
    await attachAgentChannel({
      agentName: "crud-agent-ch",
      channelId: "C_CRUD"
    });
    // idempotent
    await attachAgentChannel({
      agentName: "crud-agent-ch",
      channelId: "C_CRUD"
    });
    expect(await getAgentChannels("crud-agent-ch")).toEqual(["C_CRUD"]);

    await detachAgentChannel("crud-agent-ch", "C_CRUD");
    expect(await getAgentChannels("crud-agent-ch")).toEqual([]);

    // re-attach, then unregister should remove channel rows too
    await attachAgentChannel({
      agentName: "crud-agent-ch",
      channelId: "C_CRUD2"
    });
    await unregisterAgent("crud-agent-ch");
    expect(await getAgentChannels("crud-agent-ch")).toEqual([]);
  });

  it("unregister cascades past dispatch history and open prompts", async () => {
    // An agent that has actually been used owns rows in every table keyed on
    // its name. Those FKs are enforced, so a cascade that stops at
    // agent_channels cannot delete the agent at all — it strips the channels,
    // then the parent delete is rejected and the agent lives on, unreachable.
    await registerAgent({
      name: "crud-agent-used",
      kind: "remote",
      a2aEndpoint: "https://example.com/crud-used",
      tenantId: "main",
      notifyOn: "mention"
    });
    await attachAgentChannel({
      agentName: "crud-agent-used",
      channelId: "C_USED"
    });
    await createAgentTask({
      token: "tok-cascade",
      taskId: "task-cascade",
      agentName: "crud-agent-used",
      channelId: "C_USED",
      messageTs: "1700.1",
      replyThreadTs: null,
      eventId: "Ev_CASCADE",
      startedBy: "U1"
    });
    await createHitlForm({
      requestId: "req-cascade",
      token: "tok-cascade",
      taskId: "task-cascade",
      contextId: "C_USED:1700.1",
      agentName: "crud-agent-used",
      channelId: "C_USED",
      threadTs: null,
      request: choiceForm("req-cascade", "Approve?"),
      deadlineAt: Math.floor(Date.now() / 1000) + 3600
    });

    await unregisterAgent("crud-agent-used");

    expect(await getAgent("crud-agent-used")).toBeNull();
    expect(await getAgentChannels("crud-agent-used")).toEqual([]);
    expect(await getAgentTaskByToken("tok-cascade")).toBeNull();
    expect(await getHitlForm("req-cascade")).toBeNull();
  });
});
