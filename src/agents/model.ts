import type { ChatErrorClassification, TurnConfig } from "@cloudflare/think";
import { isPlatformTransientError } from "agents";
import type { LanguageModel } from "ai";
import {
  catalogModel,
  gatewayLogFields,
  type GatewayCorrelation
} from "@dynamicagents/core/model";
import { AI_GATEWAY_ID, CHAT_MODEL } from "@/config";

/**
 * The one model a built-in agent runs, as its `getModel()` returns it.
 *
 * One function for every call site, because what a call tells AI Gateway about
 * itself has to be spelled the same way everywhere or a log filter on it
 * silently misses the calls that spelled it differently.
 *
 * `sessionAffinity` is the Durable Object's name: every call an object makes
 * re-sends one history, so the prefix cache wants that grain and no finer. An
 * `openai/*` slug sends it as OpenAI's prompt-cache key.
 *
 * Return this, never the bare slug: Think would resolve a string through its
 * own provider, which writes Chat Completions and skips the defaults
 * `catalogModel` puts on a Responses call.
 */
export function agentModel(
  env: Env,
  name: string,
  correlation: GatewayCorrelation
): LanguageModel {
  return catalogModel(env, {
    slug: CHAT_MODEL.id,
    gatewayId: AI_GATEWAY_ID,
    sessionAffinity: name,
    ...gatewayLogFields(correlation)
  });
}

/**
 * The turn core configured, at {@link CHAT_MODEL}'s reasoning effort.
 *
 * `catalogModel` takes no effort, so it goes on the turn: Think hands a turn's
 * `providerOptions` to the model call, and the `openai` key is what the
 * Responses API reads as `reasoning.effort`. Core's own `beforeTurn` sets no
 * `providerOptions`, so replacing the `openai` key loses nothing of its.
 */
export function withChatReasoning(base: TurnConfig | void): TurnConfig {
  return {
    ...base,
    providerOptions: {
      ...base?.providerOptions,
      openai: { reasoningEffort: CHAT_MODEL.reasoningEffort }
    }
  };
}

/**
 * A turn the platform cut, as Think's error classification spells it, or
 * `undefined` for an error this deployment has nothing to add about.
 *
 * Each built-in answers `classifyChatError` with
 * `transientChatError(error) ?? super.classifyChatError(error)`.
 *
 * Core answers with the bundled context-overflow classifier alone, deliberately:
 * the errors a dropped connection arrives as belong to the provider a deployment
 * chose. This is that deployment, and the choice matters for it: an `openai/*`
 * slug goes down AI Gateway's provider-native path, which carries no run id, so
 * nothing replays a stream that dies mid-answer. Without this, that turn ends,
 * its step job fails, and the work resumes only through the workflow's retry of
 * the whole step, at the cost of the partial answer.
 *
 * There is no OpenAI-specific string to match: a disconnect is a transport
 * failure, and `isPlatformTransientError` is the predicate `agents` maintains for
 * exactly that family — connection lost, a superseded isolate, a storage reset,
 * and anything carrying the runtime's retryable flag — over an `Error`, a string
 * or a `cause` chain.
 *
 * The cost, accepted: a permanent error that looks like a disconnect is retried
 * through Think's bounded `chatRecovery` budget before the step fails.
 */
export function transientChatError(
  error: unknown
): ChatErrorClassification | undefined {
  return isPlatformTransientError(error) ? "transient" : undefined;
}
