import type { ThinkModel, TurnConfig, TurnContext } from "@cloudflare/think";
import { StepAgent } from "@dynamicagents/core/agent";
import type { ContextConfig } from "agents/context";
import type { LanguageModel, ToolSet } from "ai";
import { verifyRemoteAgentEndpoint } from "@/a2a/card-verify";
import { InvalidEndpointError, originOf } from "@/a2a/endpoint";
import { signGatekeeperToken } from "@/auth/agent-outbound";
import {
  getAllowedRemoteAgentDomains,
  getPublicUrl
} from "@/db/models/app-configs";
import { COMPACT_AFTER_TOKENS, COMPACT_TAIL_TOKENS } from "@/config";
import { avatarStoreFor } from "../avatar-store";
import { agentModel, transientChatError, withChatReasoning } from "../model";
import { generateAvatar } from "./avatar";
import { ADMIN_MEMORY, ADMIN_SOUL } from "./soul";
import { buildAdminTools, type EndpointVerifier } from "./tools";

/**
 * The admin agent (`{origin}#admin`), managing the agent registry from the admin
 * channel. One instance: dispatch mints that one key, and the mounted tenant
 * accepts no other.
 *
 * The job, the turn and the A2A task are core's. What is actually this agent is
 * the members below: its soul, its memory, and the registry tools.
 */
export class AdminStepAgent extends StepAgent<Env> {
  protected readonly compactAfterTokens = COMPACT_AFTER_TOKENS;
  protected readonly keepRecentTokens = COMPACT_TAIL_TOKENS;

  override getModel(): ThinkModel {
    return agentModel(this.env, this.name, {
      agent: "admin",
      taskId: this.turnTaskId(),
      phase: "turn"
    });
  }

  /** Compaction runs over a history every task shares, so it has no task. */
  protected override compactionModel(): LanguageModel {
    return agentModel(this.env, this.name, {
      agent: "admin",
      phase: "compaction"
    });
  }

  /** The turn core configures, at the chat model's reasoning effort. */
  override async beforeTurn(ctx: TurnContext): Promise<TurnConfig | void> {
    return withChatReasoning(await super.beforeTurn(ctx));
  }

  /** A turn the platform cut is continued rather than failed. */
  override classifyChatError(error: unknown) {
    return transientChatError(error) ?? super.classifyChatError(error);
  }

  override configureContext(): ContextConfig[] {
    return [
      { label: "soul", provider: { get: async () => ADMIN_SOUL } },
      { label: "memory", description: ADMIN_MEMORY, maxTokens: 1200 },
      ...super.configureContext()
    ];
  }

  override getTools(): ToolSet {
    return {
      ...super.getTools(),
      ...buildAdminTools({
        verifyEndpoint: endpointVerifier(),
        generateImage: (prompt) => generateAvatar(prompt),
        storeIcon: (img, name) =>
          avatarStoreFor(this.env).putIcon(img.data, img.contentType, name)
      })
    };
  }
}

/**
 * The card verifier, bound to this gatekeeper's signing identity: reading a
 * tenant's card is an authenticated call, so it signs as the admin doing the
 * registering.
 *
 * It refuses an endpoint on this gatekeeper's own origin. The built-in tenants
 * live there, and an agent registered against them would be a way to put the
 * admin's tools in a channel that is not the admin channel.
 */
function endpointVerifier(): EndpointVerifier {
  return async (url, tenantId) => {
    const allowedDomains = await getAllowedRemoteAgentDomains();
    // The admin only runs in response to a Slack event, and the fetch isolate
    // records the public URL on the first one, so this is set by now.
    const issuer = await getPublicUrl();
    if (!issuer) {
      throw new Error(
        "Gatekeeper public URL has not been discovered yet. " +
          "Ensure the worker has received at least one Slack event " +
          "before registering remote agents."
      );
    }
    if (URL.canParse(url) && originOf(url) === originOf(issuer)) {
      throw new InvalidEndpointError(
        "that is this gatekeeper's own address — its built-in agents cannot be registered as custom agents"
      );
    }
    return verifyRemoteAgentEndpoint({
      url,
      tenantId,
      allowedDomains,
      authToken: (audience, tenant) =>
        signGatekeeperToken({
          audience,
          issuer,
          tenant,
          // Registration has no agent row yet, so the caller is the admin
          // doing the registering — under a key of its own, deliberately not
          // the admin's (`isAdminKey` rejects this one). The verifier already
          // refuses this gatekeeper's own origin, so a card-fetch token cannot
          // be aimed at our tenants; this is the second reason it cannot.
          identity: {
            key: "admin:registration",
            name: "admin",
            kind: "admin"
          }
        })
    });
  };
}
