import { describe, it, expect } from "vitest";
import { decodeJwt, decodeProtectedHeader } from "jose";
import {
  A2A_JWS_ALG,
  endpointUrl,
  jwksUrl,
  readIdentityClaim,
  readTenantClaim
} from "@dynamicagents/g2a-protocol";
import protocolPkg from "@dynamicagents/g2a-protocol/package.json";
import { signGatekeeperToken } from "@/auth/agent-outbound";
import { audienceFor } from "@/a2a/endpoint";

/**
 * The wire contract with an agent — a **conformance test**.
 *
 * Both sides derive the contract from `@dynamicagents/g2a-protocol`, so the
 * strings themselves are pinned once, at the source, by the package's own specs.
 * What is left here is the part that is genuinely two-sided: **that the
 * gatekeeper actually uses the shared package everywhere it mints.** A token can
 * be built with a hand-written claim key, a hardcoded `jku`, or a hand-rolled
 * audience and still look perfectly correct in isolation. So every assertion
 * below reads the minted artifact and checks it against the package, rather
 * than against a copy of what the package says.
 *
 * The gatekeeper hosts its built-in agents on `@dynamicagents/core`, and still
 * reaches them through core's A2A edge with these same tokens — so the protocol
 * package stays the only coupling on the wire, built-in or remote.
 */

const AGENT_ORIGIN = "https://agent.example.com";
const ENDPOINT = endpointUrl(AGENT_ORIGIN);
const ISSUER = "https://gw.example.com";

const IDENTITY = {
  key: "remote:analytics",
  name: "Analytics",
  kind: "remote"
};

/**
 * The one field the gatekeeper fills that it has no value for.
 *
 * `RemoteIdentity.workspaceId` names which of an issuer's partitions a caller
 * belongs to, and this gatekeeper stopped having partitions. It leaves the wire
 * in `@dynamicagents/g2a-protocol@0.7.0`, which cannot be installed here until
 * `@dynamicagents/core` takes it — so until then `signGatekeeperToken` writes a
 * zero, and this is what a remote actually receives.
 *
 * On the bump: delete this, and the spread below with it. The signer's own
 * spread becomes a compile error at the same moment, which is what makes the two
 * halves impossible to leave half-done.
 */
const LEGACY_WORKSPACE_CLAIM = { workspaceId: 0 };

async function mint(
  overrides: Partial<Parameters<typeof signGatekeeperToken>[0]> = {}
) {
  return signGatekeeperToken({
    audience: audienceFor(ENDPOINT),
    issuer: ISSUER,
    identity: IDENTITY,
    tenant: "generic",
    ...overrides
  });
}

describe("a minted token, read back through the protocol package", () => {
  it("carries both claims where the package says to look for them", async () => {
    // Read with the package's own readers — the same ones `@dynamicagents/core`
    // verifies with. If the gatekeeper ever spelled a claim key by hand and got it
    // wrong, these come back empty, which is exactly what the remote would see.
    const payload = decodeJwt(await mint()) as Record<string, unknown>;

    expect(readTenantClaim(payload)).toBe("generic");
    expect(readIdentityClaim(payload)).toEqual({
      ...IDENTITY,
      ...LEGACY_WORKSPACE_CLAIM
    });
  });

  it("signs with the one algorithm every verifier pins", async () => {
    const header = decodeProtectedHeader(await mint());
    expect(header.alg).toBe(A2A_JWS_ALG);
  });

  it("advertises its keys where the package says they live", async () => {
    // RFC 7515 §4.1.2. The remote validates this origin against its allowlist
    // *before* fetching, so a `jku` composed by hand here is a key-resolution
    // failure at the far end of an HTTP hop.
    const header = decodeProtectedHeader(await mint());
    expect(header.jku).toBe(jwksUrl(ISSUER));
    expect(header.kid).toBeTruthy();
  });

  it("addresses the endpoint, not the origin", async () => {
    // Every tenant of a deployment shares one endpoint and therefore one
    // audience; the tenant claim above is what separates them. Minting
    // `aud: origin` against an agent that advertises `origin + /a2a` is a 401
    // on every request, and the message names the audience rather than the
    // mistake.
    const payload = decodeJwt(await mint());
    expect(payload.aud).toBe(ENDPOINT);
    expect(payload.aud).not.toBe(AGENT_ORIGIN);
    expect(payload.iss).toBe(ISSUER);
  });

  it("refuses to sign without a tenant, rather than minting an unusable token", async () => {
    // A tenant-less token is read by the remote as "authorizes no tenant" and
    // refused on every request. Failing here puts the error where the cause is
    // visible.
    await expect(mint({ tenant: "" })).rejects.toThrow(/tenant/);
  });
});

describe("the audience rule, on both sides of it", () => {
  it("is a fixed point over the URL an agent's card advertises", async () => {
    // The load-bearing relationship. A remote composes its card's interface URL
    // with `endpointUrl` and verifies incoming tokens against that same string;
    // the gatekeeper reads that URL off the card and mints `aud` from it with
    // `audienceFor`. The two agree only if this holds for every path.
    for (const path of ["/a2a", "/api/v2/agent", "/", "/deep/nested/rpc"]) {
      const advertised = endpointUrl(AGENT_ORIGIN, path);
      expect(audienceFor(advertised)).toBe(advertised);
    }
  });

  it("survives the decoration a stored endpoint picks up", async () => {
    // The two sides store the endpoint in different systems. Rebuilding from
    // `origin + pathname` is what makes them produce one string anyway.
    const payload = decodeJwt(
      await mint({ audience: audienceFor(`${ENDPOINT}?x=1#frag`) })
    );
    expect(payload.aud).toBe(ENDPOINT);
  });
});

describe("the protocol package", () => {
  /** The manifest fields that reach a *consumer's* tree. */
  const INSTALLED_FIELDS = [
    "dependencies",
    "peerDependencies",
    "optionalDependencies"
  ] as const;

  const namesIn = (pkg: object, fields: readonly string[]) =>
    fields.flatMap((f) =>
      Object.keys(
        ((pkg as Record<string, unknown>)[f] as Record<string, string>) ?? {}
      )
    );

  it("shares only a package that installs nothing", () => {
    // Sharing the contract is acceptable *because* what is shared costs
    // nothing. If the protocol package ever grows a dependency it stops being a
    // leaf and becomes a channel the runtime could arrive through.
    //
    // Note this passes at the type level too: `protocolPkg` is imported as
    // JSON, so TypeScript infers the manifest's exact shape, and it has no
    // `dependencies` key at all for `namesIn` to read.
    expect(namesIn(protocolPkg, INSTALLED_FIELDS)).toEqual([]);
  });
});
