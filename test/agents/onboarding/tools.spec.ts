import { describe, it, expect, afterEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { UserAuthContext } from "@/auth";
import {
  directoryAgents,
  directoryHealth,
  buildOnboardingTools,
  type OnboardingToolDeps
} from "@/agents/onboarding/tools";
import { setAdminChannelId } from "@/db/models/app-configs";
import { registerAgent, updateAgent } from "@/db/models/agents";
import { upsertSlackUser } from "@/db/models/users";
import { makeAuthCtx } from "../../helpers/auth";
import { useStorageReset } from "../../helpers/storage";

useStorageReset();

afterEach(() => vi.restoreAllMocks());

const ctx = makeAuthCtx;

function deps(c: UserAuthContext | null): OnboardingToolDeps {
  return {
    ctx: c
  };
}

type AgentList = { agents: Array<{ name: string; kind: string }> };

describe("onboarding tools — directory_read agents", () => {
  it("shows every enabled agent to any caller", async () => {
    await registerAgent({
      name: "onb-mine-agent",
      kind: "remote",
      a2aEndpoint: "https://example.com/onb-mine",
      tenantId: "main",
      notifyOn: "mention"
    });
    await registerAgent({
      name: "onb-other-agent",
      kind: "remote",
      a2aEndpoint: "https://example.com/onb-other",
      tenantId: "main",
      notifyOn: "mention"
    });

    // A plain member (admins nothing) still sees the whole directory.
    const res = (await directoryAgents()) as AgentList;
    const names = res.agents.map((a) => a.name);

    // Built-in concierge/admin are always reachable.
    expect(names).toContain("admin");
    expect(names).toContain("onboarding");
    // Custom agent names are routing info, not secrets.
    expect(names).toContain("onb-mine-agent");
    expect(names).toContain("onb-other-agent");
  });

  it("hides disabled agents", async () => {
    await registerAgent({
      name: "onb-disabled-agent",
      kind: "remote",
      a2aEndpoint: "https://example.com/onb-disabled",
      tenantId: "main",
      notifyOn: "mention"
    });
    await updateAgent("onb-disabled-agent", { enabled: false });

    const res = (await directoryAgents()) as AgentList;
    expect(res.agents.map((a) => a.name)).not.toContain("onb-disabled-agent");
  });
});

describe("onboarding tools — directory_read health", () => {
  type Health = {
    registered: boolean;
    enabledAgentCount: number;
    administersAgents: boolean;
    adminChannelConfigured: boolean;
    note?: string;
  };

  it("reports a registered admin and that the admin channel is known", async () => {
    await setAdminChannelId("C_HEALTH");
    await upsertSlackUser({
      slackUserId: "U_health",
      displayName: "Healthy"
    });

    const res = (await directoryHealth(
      deps(ctx({ slackUserId: "U_health", isOrgAdmin: true }))
    )) as Health;

    expect(res.registered).toBe(true);
    expect(res.enabledAgentCount).toBeGreaterThanOrEqual(2);
    expect(res.administersAgents).toBe(true);
    expect(res.adminChannelConfigured).toBe(true);
  });

  it("reports a member who administers nothing, and an unresolved channel", async () => {
    await upsertSlackUser({ slackUserId: "U_plain" });
    const res = (await directoryHealth(
      deps(ctx({ slackUserId: "U_plain" }))
    )) as Health;
    expect(res.registered).toBe(true);
    expect(res.administersAgents).toBe(false);
    expect(res.adminChannelConfigured).toBe(false);
  });

  it("reports an unregistered user with a reconcile note", async () => {
    const res = (await directoryHealth(
      deps(ctx({ slackUserId: "U_never_seen" }))
    )) as { registered: boolean; note?: string };
    expect(res.registered).toBe(false);
    expect(res.note).toMatch(/sync|reconcile/i);
  });
});

describe("onboarding tools — buildOnboardingTools", () => {
  /** The wiring takes its caller lazily, resolved at the call. */
  const caller = (c: ReturnType<typeof ctx>) => ({ caller: async () => c });

  it("exposes directory_read and trigger_reconcile tools", () => {
    const tools = buildOnboardingTools(caller(ctx()));
    expect(Object.keys(tools)).toEqual(["directory_read", "trigger_reconcile"]);
  });

  it("directory_read reads the caller it resolves at the call", async () => {
    const tools = buildOnboardingTools(caller(null as never));
    const result = await (
      tools.directory_read as unknown as {
        execute: (args: { operation: string }) => Promise<unknown>;
      }
    ).execute({ operation: "health" });
    expect(result).toMatchObject({ registered: false });
  });

  it("trigger_reconcile starts the workflow for anyone who can DM the concierge", async () => {
    vi.spyOn(env.RECONCILE_WORKFLOW, "create").mockResolvedValue({
      id: "wf-real"
    } as WorkflowInstance);
    const tools = buildOnboardingTools(caller(ctx()));
    const result = await (
      tools.trigger_reconcile as unknown as { execute: () => Promise<unknown> }
    ).execute();
    expect(result).toMatchObject({ triggered: true, instanceId: "wf-real" });
  });
});
