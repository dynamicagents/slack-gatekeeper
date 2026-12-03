import type { Reconcile } from "@dynamicagents/core/workflow";

/**
 * Name of the one Slack channel whose members administer the agents.
 *
 * Reconcile resolves it to a channel id and stores that
 * (`SystemConfigKeys.ADMIN_CHANNEL_ID`); everything downstream compares against
 * the id, so a Slack rename — which keeps a channel's id — does not move the
 * admin. What moves it is this name matching a *different* channel: change it
 * only together with the channel it is meant to name.
 */
export const ADMIN_CHANNEL_NAME = "da-agents-admin";

/**
 * The one chat model every in-repo agent runs on, and the reasoning budget that
 * belongs to that model. Must support function calling.
 *
 * The id is an AI Gateway catalog slug, not a Workers AI model: core's
 * `catalogModel` sends it over the same `AI` binding, and the gateway pays for
 * it from the account's credit balance or a key stored on the gateway, so no
 * provider key lives in this Worker. It replaced `@cf/zai-org/glm-5.3-flash`,
 * which Workers AI retired on 2026-11-20 and which failed every built-in turn
 * from then on.
 *
 * `reasoningEffort` is paired with its `id` rather than standing alone because it
 * is a property of that model, not a global preference. It does not travel with
 * the model: `catalogModel` takes no effort, so each built-in's `beforeTurn` puts
 * it on the turn as `providerOptions.openai` (`withChatReasoning` in
 * `src/agents/model.ts`), which the Responses API receives as `reasoning.effort`.
 * That key is OpenAI's, which is why `satisfies` holds the id to an `openai/*`
 * slug: another provider's slug would silently run at its default depth. Left to
 * the default depth, the built-ins have answered registry questions from the
 * conversation instead of calling the tool that would have checked — so this is
 * the deepest effort the model offers.
 *
 * Compaction runs on the same model but not at this effort: core summarizes
 * with `reasoning: "none"`, and outside `beforeTurn`.
 */
export const CHAT_MODEL = {
  // openai/gpt-6-luna — reasoning effort: none | low | medium | high | xhigh | max
  id: "openai/gpt-6-luna",
  reasoningEffort: "max"
} as const satisfies {
  id: `openai/${string}`;
  reasoningEffort: string;
};

/**
 * Workers AI text-to-image model for admin avatar generation. FLUX.2 [klein] 9B —
 * a first-party `@cf/` catalog model that returns a base64-encoded JPEG in `{ image }`,
 * which we decode to bytes before storing.
 */
export const AVATAR_IMAGE_MODEL_ID = "@cf/black-forest-labs/flux-2-klein-9b";

/** Cloudflare AI Gateway slug — "default" auto-provisions a gateway on first request. */
export const AI_GATEWAY_ID = "default";

/**
 * History token estimate past which a built-in agent compacts, and the recent
 * tail compaction keeps verbatim — core's `compactAfterTokens` and
 * `keepRecentTokens`. One policy for every built-in.
 *
 * **The two constants move together.** Compaction summarizes what lies before
 * the tail, so a threshold not comfortably above the tail leaves nothing to
 * summarize and every later turn pays for a wasted summarizer call. A tail of
 * roughly a third of the threshold keeps the middle worth compressing.
 *
 * The whole history is re-sent on every tool step, so this ceiling — not the
 * model's context window, which is far larger — is what per-turn latency and
 * cost scale with.
 */
export const COMPACT_AFTER_TOKENS = 12_000;
export const COMPACT_TAIL_TOKENS = 4_000;

/**
 * How a built-in's step bounds each wait for its next event — core's
 * `reconcile`, which ships no numbers because the cost of a late wake is the
 * consumer's to weigh. One policy for every built-in.
 *
 * A wait gives up after `afterMs` and pulls both writers over RPC; one that
 * finds nothing owed doubles the next, up to `maxMs`, and anything arriving
 * resets it to `afterMs`.
 *
 * **This is what an undelivered event now costs.** Workflows can accept a
 * `sendEvent` that never wakes the instance, and before core 0.17 the wait it
 * should have ended ran to a 365-day ceiling — so one lost event cost the task,
 * which is how a task went silent for good on 23 October. The cost is now a
 * delay of at most `maxMs`. The numbers match `dynamicagents/starter`'s, taken
 * in the same train: long enough that a healthy task does not pay for pulls it
 * does not need, short enough that nobody waits out a working day on one.
 */
export const TASK_RECONCILE: Reconcile = {
  afterMs: 5 * 60_000,
  maxMs: 30 * 60_000
};

/**
 * How long a human-in-the-loop prompt (an `input-required` task parked on a
 * Slack approval/question) stays open before the maintenance sweep expires it,
 * updates the Slack message, and signals a timeout back onto the A2A task so the
 * agent can finalize. 7 days: long enough that a genuine escalation is never
 * dropped over a weekend, bounded so parked rows don't linger indefinitely.
 */
export const HITL_REQUEST_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * How long an agent has to finish **one processing leg** — from the moment it is
 * handed the turn to the moment it delivers — before the gatekeeper cancels the task
 * itself and tells the user. The 🛑 stop reaction lives for exactly this long, so
 * the human keeps a working stop control for the whole run.
 *
 * **The default only, and the only place the number is written.** The budget is
 * per agent: every `agents` row carries its own `task_deadline_seconds`
 * (required, and with no database default), and this is the value
 * `registerAgent` writes when a caller registers an agent without naming one.
 * Changing it here is the whole change — the schema holds no default, so there
 * is nothing to update in the database, and the only `3600` in SQL is
 * migration 0021's one-time backfill of the rows that predate the column.
 *
 * A *leg*, not a task lifetime. The clock runs only while a task is `pending`;
 * parking on a human-in-the-loop prompt stops it (that stretch is human time,
 * bounded by {@link HITL_REQUEST_TTL_SECONDS} instead), and a human answer starts
 * a fresh leg of that agent's budget. Charging a slow human to the agent's budget
 * would kill approvals left over a weekend, which is the case that TTL exists for.
 *
 * Built-ins are held to it like any other agent, and are unmodifiable through
 * the admin tools, so they keep this value for good.
 */
export const DEFAULT_TASK_DEADLINE_SECONDS = 60 * 60;

/**
 * How long a completed `agent_tasks` correlation row is kept in D1 before the
 * maintenance sweep removes it. The built-ins' own A2A tasks are core's, which
 * keeps them on a retention policy of its own.
 *
 * Must stay comfortably longer than {@link HITL_REQUEST_TTL_SECONDS}: a prompt
 * parked for the full 7 days must still find its row.
 */
export const TASK_RETENTION_SECONDS = 30 * 24 * 60 * 60;
