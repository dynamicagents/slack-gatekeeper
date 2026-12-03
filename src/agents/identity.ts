import type { GatekeeperIdentity } from "@dynamicagents/g2a-protocol";
import type { GatekeeperAgentIdentity } from "@/auth/agent-outbound";

/**
 * The identity the gatekeeper mints for a built-in tenant, and the one place its
 * format is written.
 *
 * Core names every object a task touches — the task host, the step agent — by
 * the caller's *scope*, which composes the verified `iss` origin with this key
 * (`https://slack.loopingai.org#admin`). The key is still the grain of a
 * built-in's memory, since one gatekeeper signs for all of them: there is one
 * admin, and onboarding keeps one instance per direct-message channel, named by
 * the channel because a cancel or an answered question knows the channel and
 * nothing about the person. Changing a shape below re-keys that tenant and its
 * history starts empty — as did taking core 0.17, which put the origin in front
 * of every name, and as did dropping the workspace this key used to carry.
 *
 * `kind: "local"` is what separates a built-in's token from a remote agent's.
 * The mounted tenants accept nothing else (see `./worker.ts`), so a remote row
 * pointed at this gatekeeper's own endpoint cannot reach the admin's tools.
 */
export const BUILTIN_KIND = "local";

/** The tenants this Worker hosts. */
export type BuiltinTenant = "admin" | "onboarding";

/**
 * The admin's instance key. A constant, because there is one admin: it used to
 * name a workspace (`admin:0`), and the only thing that may be minted or
 * accepted for the admin now is this exact string — see {@link isAdminKey}.
 */
const ADMIN_KEY = "admin";

export function adminIdentity(): GatekeeperAgentIdentity {
  return {
    key: ADMIN_KEY,
    name: "admin",
    kind: BUILTIN_KIND
  };
}

export function onboardingIdentity(
  dmChannelId: string
): GatekeeperAgentIdentity {
  return {
    key: `onboarding:${dmChannelId}`,
    name: "onboarding",
    kind: BUILTIN_KIND
  };
}

const ONBOARDING_KEY = /^onboarding:(D[A-Z0-9]+)$/;

/** What core joins a scope's two halves on, and the only copy of it here. */
const SCOPE_SEPARATOR = "#";

/**
 * The key half of the scope core serves an object under, so an object can read
 * back what it was minted for from the one thing it is sure of — its own name.
 *
 * Core composes that name as `{issuer}#{key}` and splits it at the **first**
 * `#`: an origin cannot contain one, so the first occurrence is the boundary
 * whatever the key holds. Core states that rule in `src/a2a/caller-scope.ts` and
 * exports no splitter for it, so it is spelled here — the one `#` this repo
 * knows about, in the file that already owns this format. It does not belong in
 * `@dynamicagents/g2a-protocol`: the scope is core's composition, not anything
 * the wire carries, and the gatekeeper is the only other side that reads it.
 *
 * A name with no separator is returned whole, leaving the shape checks below as
 * the single place a name is judged.
 */
export function callerKeyOf(scope: string): string {
  const at = scope.indexOf(SCOPE_SEPARATOR);
  return at === -1 ? scope : scope.slice(at + SCOPE_SEPARATOR.length);
}

/**
 * Whether a key is the admin's — by equality, not by shape.
 *
 * There is one admin instance, so there is one key that names it, and anything
 * else is somebody else. `admin:0` and `admin:1` are what the per-workspace
 * instances were called and are rejected here like any other string; so is the
 * `admin:registration` identity the card verifier signs with, which is the point
 * of giving that one a key of its own.
 */
export function isAdminKey(key: string | undefined): boolean {
  return key === ADMIN_KEY;
}

/** The direct-message channel an onboarding key names, or null for anything else. */
export function onboardingChannelOf(key: string | undefined): string | null {
  const m = key ? ONBOARDING_KEY.exec(key) : null;
  return m ? m[1] : null;
}

/** Whether a verified identity is one the gatekeeper minted for `tenant`. */
export function isBuiltinIdentity(
  tenant: BuiltinTenant,
  identity: GatekeeperIdentity
): boolean {
  if (identity.kind !== BUILTIN_KIND) return false;
  return tenant === "admin"
    ? isAdminKey(identity.key)
    : onboardingChannelOf(identity.key) !== null;
}
