# slack-gatekeeper

> A Cloudflare Workers template for building Slack-anchored multi-agent systems — receive Slack messages, route them to the right AI agent, and loop responses back.

A production-ready starting point for teams who want to expose AI agents through Slack without managing infrastructure. Built on [Cloudflare Workers](https://developers.cloudflare.com/workers/) and the [Agents SDK](https://developers.cloudflare.com/agents/), with persistent state via Durable Objects and models reached through [AI Gateway](https://developers.cloudflare.com/ai-gateway/) over the Worker's `AI` binding (no provider API key in the Worker).

See [ARCHITECTURE.md](ARCHITECTURE.md) for a full breakdown of the agent design, routing rules, and the planned A2A communication layer.

---

## Getting started

### Prerequisites

- A [Cloudflare account](https://dash.cloudflare.com/sign-up) (free tier works) with
  [AI Gateway credits](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)
  loaded for the built-in agents' model
- Node.js >= 26
- A Slack workspace where you can install apps

> **The built-in agents' model is an AI Gateway catalog slug, not a Workers AI model.**
> `CHAT_MODEL` in [`src/config.ts`](src/config.ts) is `openai/gpt-6-luna`. With no OpenAI
> key stored on the gateway, AI Gateway serves it through
> [Unified Billing](https://developers.cloudflare.com/ai-gateway/features/unified-billing/)
> and deducts the account's prepaid credits; a paid Workers plan does nothing for it. So the
> `default` gateway must not have **Require provider credentials** switched on without a key
> stored for OpenAI, or every call is refused with `400` (error `2044`). **Authenticated
> Gateway** can stay on: calls through the `AI` binding are pre-authenticated within the
> account and need no gateway token.

### 1. Use this template

Click **Use this template** at the top of this repo on GitHub, then clone your new repo locally.

### 2. Install dependencies

```bash
npm install
```

### 3. Authenticate with Cloudflare

```bash
npx wrangler login
```

### 4. Create your Slack App

Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From scratch**.

Then configure:

- **Event Subscriptions** → Enable (you will set the URL after deploy)
- **Subscribe to bot events:** `app_mention`, `message.im`, `reaction_added`
- **OAuth & Permissions → Bot Token Scopes:** At least `chat:write`, `app_mentions:read`, `im:history`, `channels:history`, `reactions:read`, `reactions:write`
- **Install App** → install to your workspace → copy the **Bot User OAuth Token**
- **Basic Information** → copy the **Signing Secret**

### 5. Set secrets

```bash
npx wrangler secret put SLACK_BOT_TOKEN
npx wrangler secret put SLACK_SIGNING_SECRET
```

Or, once your local `.env` holds the real values, push the whole file in one go:

```bash
npx wrangler deploy --secrets-file .env
```

For local development with `wrangler dev`, copy the example env file and fill in your Slack values:

```bash
cp .env.example .env
```

`wrangler dev` loads variables from `.env` locally. Keep this file uncommitted.

### 6. Generate gatekeeper identity key

```bash
npm run keygen
```

This prints a private JWK and ready-to-paste commands for both routes.
Set the printed key as `GATEKEEPER_JWT_PRIVATE_KEY` in `.env` for local dev, and
deploy it with `wrangler deploy --secrets-file .env` or `wrangler secret put`.

The built-in agents (admin and onboarding) are
[`@dynamicagents/core`](https://github.com/dynamicagents/core) agents running in
this Worker, and they sign their own replies with a second key:

```bash
npx da-keys --kid builtin-1
```

Set the printed key as `A2A_SIGNING_KEY` the same way. Keep the two keys
separate: one signs the gatekeeper's tokens, the other the built-ins' callbacks.
`GATEKEEPER_ORIGINS` in `wrangler.jsonc` must name the Worker's public origin —
the origin of `routes` — or the built-ins refuse every dispatch.

### 7. Deploy

```bash
npx wrangler deploy
```

Your worker URL will be: `https://slack-gatekeeper.<your-subdomain>.workers.dev`

### 8. Finish Slack configuration

In your Slack App settings, go to **Event Subscriptions → Request URL** and paste:

```
https://slack-gatekeeper.<your-subdomain>.workers.dev/slack/events
```

Save the changes. Slack will verify the URL automatically.

Your gatekeeper is live. Mention the bot in a channel (`@your-bot`) or send it a DM.

---

## Run locally / Development

`npx wrangler dev` starts the local server on port 8787, but Slack cannot send events to `localhost`. You need a public tunnel.

Before starting, make sure your local env file exists and secrets of your Dev Slack App are added:

```bash
cp .env.example .env
```

### Option A — Built-in tunnel (quickest)

`wrangler dev` has a built-in tunnel: once the dev server is running, press **`t`** in the terminal. It starts a temporary `trycloudflare.com` URL and prints it.

```
[b] open a browser  [d] open devtools  [t] start tunnel  [c] clear console  [x] to exit

⬣ Sharing via Cloudflare Tunnel: https://video-spots-novels-supplemental.trycloudflare.com/
```

**Limitation:** the URL is random and changes every time you start a new tunnel session. Each time it changes you'll need to go back to your Slack app settings and update the **Event Subscriptions → Request URL**. Fine for occasional testing; annoying for active development.

### Option B — Named tunnel with a fixed URL (recommended for longer dev)

You first need a domain managed by Cloudflare. Once you have one, create a named tunnel and give it a stable subdomain (e.g. `some-random-string.yourdomain.com`). Set the Slack URL once and never touch it again.

**One-time setup:**

```bash
npx wrangler tunnel create slack-gatekeeper-dev
npx wrangler tunnel route dns slack-gatekeeper-dev some-random-string.yourdomain.com
```

**Daily dev** (single command — tunnel starts alongside the dev server):

```bash
npx wrangler dev --tunnel --tunnel-name slack-gatekeeper-dev
```

> **Prerequisite:** your domain must be added to your Cloudflare account (free).

Use `https://some-random-string.yourdomain.com/slack/events` as your Slack Request URL. It stays valid across restarts.

---

## Project structure

```
src/
  server.ts       # Gatekeeper: Slack webhook handling, AI handler, scheduling

wrangler.jsonc    # Worker name, Durable Object bindings, AI binding
package.json      # Dependencies and scripts
ARCHITECTURE.md   # Agent design, routing, and future A2A layer
```

## What's included

- **Slack webhook handler** — URL verification + event routing
- **Built-in agents** — an admin agent for the agent registry and an onboarding concierge per DM, running on [`@dynamicagents/core`](https://github.com/dynamicagents/core) and OpenAI `gpt-6-luna` through AI Gateway (no provider API key in the Worker)
- **Task scheduling** — One-time, delayed, and cron-based reminders posted back to Slack
- **Durable Object persistence** — SQLite-backed state via the Agents SDK
- **CI/CD** — GitHub Actions sanity check (format + lint + TypeScript) on every push, and automatic deploy to Cloudflare on every green merge to `main`

---

## Building an agent for this gatekeeper

Use **[dynamicagents/starter](https://github.com/dynamicagents/starter)** — a working, deployable agent on Cloudflare Workers.

It ships the whole zero-trust A2A edge (gatekeeper-JWT verification, AgentCard signing, JSON-RPC routing, the push-notification callback) via [`@dynamicagents/core`](https://github.com/dynamicagents/core), so what you write is your agent's identity, its capabilities, and its config. `npm run agent:new <tenant>` scaffolds one.

Register it with this gatekeeper using its **endpoint** and its **tenant id** — several agents share one endpoint and are told apart by the tenant claim in the token this gatekeeper mints. See [`test/auth/wire-contract.spec.ts`](test/auth/wire-contract.spec.ts) for the exact contract the two sides share.

---

## One Worker, one Slack workspace

A deployed instance of this gatekeeper is **permanently bound to a single Slack workspace** (team ID) — the only sense in which "workspace" means anything here, now that the gatekeeper has one agent registry and one admin channel rather than sub-workspaces of its own. On the first `reconcile()` run, the bot's workspace is pinned as a write-once anchor in D1. Every subsequent reconcile, and every inbound Slack event, asserts this anchor. A mismatch causes an immediate abort — no registry writes occur.

This is intentional. Every channel ID, user ID, primary-owner flag, and auth assumption stored in D1 is workspace-specific. Swapping the bot token to a different workspace while reusing the same Worker state would silently corrupt all of that data.

### Migrating to a new Slack workspace

There is no in-place migration path. The only safe approach is:

1. **Export your current config** — ask the admin agent to list every agent and its configuration (channels, endpoints, tenant ids, approved domains).
2. **Deploy a brand-new Worker** for the new workspace (`npx wrangler deploy` on a fresh clone, with new secrets).
3. **Re-create your configuration** on the new Worker — paste the exported config into the admin agent in the new Slack workspace and let it recreate the entries.
4. **Delete the old Worker** if no longer needed. Note that some bindings are independent global primitives and must be deleted separately: **D1 databases** and **KV namespaces**. Secrets and Durable Objects are deleted automatically with the Worker.

---

## Contributing

PRs are welcome. To contribute:

1. Fork this repo (or use it as a template: **Settings → Template repository**)
2. Create a branch: `git checkout -b my-feature`
3. Make your changes and run `npm run check` to verify
4. Open a pull request

---

## Feedback

Found a bug, have a question, or want to suggest a feature? [Open an issue](https://github.com/dynamicagents/slack-gatekeeper/issues) — all feedback is welcome.

---

## License

[Apache-2.0](LICENSE)

---

## Continuous deployment

Every merge to `main` deploys automatically:

1. The test workflow runs the full check suite.
2. On a green run, and only if that commit is still `main`'s tip, the deploy
   workflow applies pending D1 migrations (`npm run db:migrate`) and publishes
   the Worker (`npx wrangler deploy`) — the same two commands an operator
   would run by hand. An older commit whose run finished late stands aside
   rather than roll production back.
3. A smoke check polls `/.well-known/jwks.json` until the Worker answers 200.
   It shows the domain still serves; it cannot tell the new version from the
   old.

Required one-time configuration:

- A GitHub environment named `deployment` holding two secrets:
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The token needs Account ›
  Workers Scripts › Edit, Account › D1 › Edit for the migrations, and Zone ›
  Workers Routes › Edit on the custom domain's zone, which every deploy
  re-asserts. Bound resources such as Workers AI need no scope of
  their own to deploy against.
- The Worker runtime secrets (`SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`,
  `GATEKEEPER_JWT_PRIVATE_KEY`, `A2A_SIGNING_KEY`) are deliberately not stored in
  GitHub. Set them
  once with `npx wrangler secret put`; they persist on the Worker across
  deploys.

Note: configure the environment secrets before the deploy workflow first
reaches `main`. The merge that lands it is itself the first deploy, and fails
on missing credentials without them.
