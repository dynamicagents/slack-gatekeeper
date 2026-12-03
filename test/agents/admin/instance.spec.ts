import { describe, it, expect } from "vitest";
import { assertAdminInstance } from "@/agents/admin/agent";
import { adminIdentity } from "@/agents/identity";

/**
 * The admin step agent serves one object, and refuses the rest.
 *
 * Dispatch mints one key, so this only matters for objects that already exist:
 * a task accepted as `admin:0` or `admin:1` keeps running after the deploy
 * inside the object it was accepted in — core resolves it from the `callerKey`
 * persisted with the task, not back through the edge that checked it — and the
 * tool set it would reach is no longer scoped to a workspace.
 */

const ORIGIN = "https://slack.example.com";

/** The scope core serves an object under, as `callerKeyOf` receives it. */
const scope = (key: string) => `${ORIGIN}#${key}`;

describe("assertAdminInstance", () => {
  it("accepts the one key dispatch mints", () => {
    expect(() => assertAdminInstance(scope(adminIdentity().key))).not.toThrow();
    // No separator: a name that is already a bare key reads the same way.
    expect(() => assertAdminInstance("admin")).not.toThrow();
  });

  it("refuses the per-workspace instances it replaced", () => {
    for (const key of ["admin:0", "admin:1", "admin:7"]) {
      expect(() => assertAdminInstance(scope(key))).toThrow(
        /not the admin instance/
      );
    }
  });

  it("refuses anything else that merely starts like the admin", () => {
    // `admin:registration` is the key the card verifier signs with, and the
    // onboarding tenant is served by its own class — neither may hand out the
    // admin's tools, and nor may an empty or absent name.
    for (const name of [
      scope("admin:registration"),
      scope("admin:"),
      scope("onboarding:D123"),
      scope("remote:analytics"),
      scope(""),
      ""
    ]) {
      expect(() => assertAdminInstance(name)).toThrow(/not the admin instance/);
    }
  });

  it("names the object it refused, so a log says which one turned up", () => {
    expect(() => assertAdminInstance(scope("admin:1"))).toThrow(
      `${ORIGIN}#admin:1`
    );
  });
});
