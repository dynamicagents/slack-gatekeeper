import { describe, it, expect } from "vitest";
import {
  adminIdentity,
  callerKeyOf,
  isAdminKey,
  isBuiltinIdentity,
  onboardingChannelOf,
  onboardingIdentity
} from "@/agents/identity";

// The identity the gatekeeper mints for a built-in is what core names the
// tenant's objects by, and `isBuiltinIdentity` is what keeps a remote agent's
// token — valid, signed by this same gatekeeper — out of the built-in tenants.

describe("the built-in identities", () => {
  it("names the admin outright and onboarding by its DM channel", () => {
    expect(adminIdentity()).toEqual({
      key: "admin",
      name: "admin",
      kind: "local"
    });
    expect(onboardingIdentity("D123")).toEqual({
      key: "onboarding:D123",
      name: "onboarding",
      kind: "local"
    });
  });

  it("reads each key back, and nothing else", () => {
    expect(isAdminKey("admin")).toBe(true);
    expect(onboardingChannelOf("onboarding:D123")).toBe("D123");

    // By equality, not by shape: the per-workspace instances this replaced were
    // `admin:0` and `admin:1`, and the card verifier signs as
    // `admin:registration`. None of them is the admin.
    for (const key of [
      undefined,
      "",
      "admin:",
      "admin:0",
      "admin:1",
      "admin:7",
      "admin:registration",
      "admin:7:admin",
      "remote:admin",
      "onboarding:D123"
    ]) {
      expect(isAdminKey(key)).toBe(false);
    }
    for (const key of [
      undefined,
      "onboarding:",
      "onboarding:U123",
      "onboarding:D_1",
      "onboarding:d123",
      "admin"
    ]) {
      expect(onboardingChannelOf(key)).toBeNull();
    }
  });

  it("reads the key out of the scope core serves an object under", () => {
    expect(callerKeyOf("https://gw.example.com#admin")).toBe("admin");
    expect(callerKeyOf("https://gw.example.com#onboarding:D123")).toBe(
      "onboarding:D123"
    );

    // The first `#` is the boundary: an origin cannot hold one, so a key that
    // does still comes back whole.
    expect(callerKeyOf("https://gw.example.com#remote:a#b")).toBe("remote:a#b");

    // Composed and read back is the identity, which is what makes a name core
    // served an object under judgeable at all.
    expect(isAdminKey(callerKeyOf("https://gw.test#admin"))).toBe(true);

    // No separator: returned whole, so the shape checks stay the only judge.
    expect(callerKeyOf("admin")).toBe("admin");
    expect(callerKeyOf("")).toBe("");
  });
});

describe("isBuiltinIdentity", () => {
  it("accepts the identity minted for that tenant", () => {
    expect(isBuiltinIdentity("admin", adminIdentity())).toBe(true);
    expect(isBuiltinIdentity("onboarding", onboardingIdentity("D9"))).toBe(
      true
    );
  });

  it("refuses a remote agent's identity, even one keyed like a built-in", () => {
    // What a remote row registered against this origin with tenant `admin`
    // would carry: a real gatekeeper token, but `kind: "remote"`.
    expect(
      isBuiltinIdentity("admin", { ...adminIdentity(), kind: "remote" })
    ).toBe(false);
    expect(
      isBuiltinIdentity("admin", {
        key: "remote:evil",
        name: "evil",
        kind: "remote"
      })
    ).toBe(false);
  });

  it("refuses one tenant's identity on the other", () => {
    expect(isBuiltinIdentity("onboarding", adminIdentity())).toBe(false);
    expect(isBuiltinIdentity("admin", onboardingIdentity("D9"))).toBe(false);
  });

  it("refuses the key the card verifier signs with", () => {
    // `endpointVerifier` mints `admin:registration` to read a candidate agent's
    // card. It is deliberately not the admin's key, so even if such a token were
    // somehow aimed at this gatekeeper's own tenants it would stop here.
    expect(
      isBuiltinIdentity("admin", {
        key: "admin:registration",
        name: "admin",
        kind: "admin"
      })
    ).toBe(false);
    expect(
      isBuiltinIdentity("admin", {
        key: "admin:registration",
        name: "admin",
        kind: "local"
      })
    ).toBe(false);
  });

  it("refuses a missing or malformed key, and a missing kind", () => {
    expect(isBuiltinIdentity("admin", { kind: "local" })).toBe(false);
    expect(isBuiltinIdentity("admin", { kind: "local", key: "admin:" })).toBe(
      false
    );
    expect(isBuiltinIdentity("admin", { key: "admin" })).toBe(false);
    expect(isBuiltinIdentity("admin", {})).toBe(false);
  });
});
