import { SignJWT, importJWK, type JWK } from "jose";
import { env } from "cloudflare:workers";
import {
  A2A_JWS_ALG,
  gatekeeperTokenClaims,
  jwksUrl,
  type RemoteIdentity
} from "@dynamicagents/g2a-protocol";

/**
 * Gatekeeper outbound identity for remote (custom) A2A agents.
 *
 * Zero-trust, no shared secrets: the gatekeeper holds an Ed25519 private key and
 * publishes only the matching *public* JWKS (see `getPublicJwks` +
 * `/.well-known/jwks.json`). When dispatching to a remote agent it mints a
 * short-lived signed JWT; the remote verifies it against the public JWKS. This
 * proves "this request really came from the gatekeeper" (the remote authenticates
 * the caller, A2A spec §7.4) and carries the calling gatekeeper-agent instance in
 * tamper-proof claims — so endpoint sharing never aliases two logical agents.
 *
 * Algorithm is **EdDSA (Ed25519)**. The private key is a JWK stored in the
 * `GATEKEEPER_JWT_PRIVATE_KEY` secret; its `kid` identifies the key for rotation.
 */

/**
 * The claim names and the algorithm, re-exported from the protocol package — the
 * one artifact both sides can share, because **the gatekeeper must never import
 * `@dynamicagents/core`**. Owning them in one place is also what makes a namespace
 * move a single deliberate edit rather than two copies kept in step by a comment.
 */
export { IDENTITY_CLAIM, TENANT_CLAIM } from "@dynamicagents/g2a-protocol";

/** Token lifetime — short, since each dispatch mints a fresh one. */
const TOKEN_TTL_SECONDS = 120;

/**
 * Stable identity of the logical gatekeeper-agent instance making a remote call.
 * Derived from the registered agent row, not from the endpoint URL, so two
 * distinct agents can safely share one remote service.
 *
 * The **minted** half of the protocol package's pair — every field required,
 * because an issuer knows all of them, while the remote parses the same claim
 * with every field optional. That asymmetry is asserted at the type level there.
 */
export type { RemoteIdentity };

/**
 * What a caller hands this module: the minted identity, minus the one field this
 * gatekeeper has no value for.
 *
 * `RemoteIdentity.workspaceId` says which of the issuer's partitions the caller
 * belongs to, and this gatekeeper stopped having partitions. It leaves the wire
 * in `@dynamicagents/g2a-protocol@0.7.0`, which cannot be taken here until
 * `@dynamicagents/core` does — it pins `^0.6.0` and would otherwise be served a
 * second nested copy of the contract. So until then the field is filled once, in
 * {@link signGatekeeperToken}, with {@link GATEKEEPER_WORKSPACE_ID}, and nowhere
 * in the gatekeeper composes it.
 *
 * Taking 0.7.0 makes that one spread a compile error — `Omit` of a key that no
 * longer exists is not — so the uptake is a failing build and three deleted
 * lines rather than something to remember.
 */
export type GatekeeperAgentIdentity = Omit<RemoteIdentity, "workspaceId">;

/**
 * The partition id every token still carries, and the only workspace number
 * left in this Worker. See {@link GatekeeperAgentIdentity}: it is written to
 * satisfy a published type, read by nothing, and deleted with the protocol bump.
 */
const GATEKEEPER_WORKSPACE_ID = 0;

interface SignGatekeeperTokenArgs {
  /**
   * Intended recipient — the remote agent's **exact endpoint**, not its origin.
   * See `audienceFor` in {@link file://../a2a/endpoint.ts}.
   */
  audience: string;
  /**
   * This gatekeeper's public origin — stored in D1 by the fetch isolate on first
   * request and passed in here so Workflow context (no `Request`) can sign correctly.
   */
  issuer: string;
  /** Stable gatekeeper-agent identity embedded under {@link IDENTITY_CLAIM}. */
  identity: GatekeeperAgentIdentity;
  /**
   * Which agent at `audience` this token authorizes, under {@link TENANT_CLAIM}.
   *
   * Load-bearing rather than informational. A host serves several agents over
   * one endpoint, so they share an `aud` and the audience cannot tell them
   * apart — this claim is the only thing that can. The remote compares it
   * against the tenant the request body addressed and refuses a mismatch, which
   * is what stops a token minted for one agent being replayed against a sibling
   * by editing a field in the body.
   */
  tenant: string;
}

/** Parse + validate the configured private JWK (throws if misconfigured). */
function privateJwk(): JWK & { kid: string } {
  const raw = env.GATEKEEPER_JWT_PRIVATE_KEY;
  if (!raw) {
    throw new Error("GATEKEEPER_JWT_PRIVATE_KEY is not configured");
  }
  let jwk: JWK;
  try {
    jwk = JSON.parse(raw) as JWK;
  } catch {
    throw new Error("GATEKEEPER_JWT_PRIVATE_KEY is not valid JSON");
  }
  if (!jwk.kid) {
    throw new Error("GATEKEEPER_JWT_PRIVATE_KEY must include a `kid`");
  }
  if (!jwk.d) {
    throw new Error(
      "GATEKEEPER_JWT_PRIVATE_KEY must be a private key (missing `d`)"
    );
  }
  return jwk as JWK & { kid: string };
}

/**
 * Mint a short-lived gatekeeper identity JWT for one remote dispatch. Signed with
 * EdDSA; carries `iss`/`aud`/`sub`/`iat`/`exp`/`jti` plus the gatekeeper-agent
 * identity and tenant claims. The remote agent verifies it against the
 * gatekeeper's public JWKS.
 */
export async function signGatekeeperToken(
  args: SignGatekeeperTokenArgs
): Promise<string> {
  const jwk = privateJwk();
  const { issuer } = args;
  const key = await importJWK(jwk, A2A_JWS_ALG);

  // A tokenless tenant would be verified by the remote as "authorizes no
  // tenant" and refused on every request, so fail here where the cause is
  // visible instead of at the far end of an HTTP hop.
  if (!args.tenant) {
    throw new Error(
      `refusing to sign a gatekeeper token with no tenant for '${args.audience}'`
    );
  }

  return (
    // The claim keys are spelled by the package that owns them rather than
    // here, so the shape the remote parses and the shape this builds cannot
    // drift apart field by field.
    new SignJWT(
      gatekeeperTokenClaims(
        // The one place a workspace id is still written — see
        // `GatekeeperAgentIdentity`. Delete the spread with the 0.7.0 bump.
        { ...args.identity, workspaceId: GATEKEEPER_WORKSPACE_ID },
        args.tenant
      )
    )
      // jku (RFC 7515 §4.1.2): the URL of our public JWKS, embedded in the token so
      // remote agents can locate the verification key without separate configuration.
      .setProtectedHeader({
        alg: A2A_JWS_ALG,
        kid: jwk.kid,
        typ: "JWT",
        jku: jwksUrl(issuer)
      })
      .setIssuer(issuer)
      .setSubject(args.identity.key)
      .setAudience(args.audience)
      .setIssuedAt()
      .setExpirationTime(`${TOKEN_TTL_SECONDS}s`)
      .setJti(crypto.randomUUID())
      .sign(key)
  );
}

/**
 * The gatekeeper's public JWKS — the only key material ever exposed. Derived from
 * the configured private JWK by dropping the private component (`d`). Served at
 * `/.well-known/jwks.json` for remote agents to fetch and cache.
 */
export function getPublicJwks(): { keys: JWK[] } {
  const jwk = privateJwk();
  // Strip the private scalar; publish only the public point.
  const { d: _d, ...pub } = jwk;
  void _d;
  return { keys: [{ ...pub, use: "sig", alg: A2A_JWS_ALG }] };
}
