import { describe, expect, test } from "bun:test";

import { signedInAs } from "./viewer";

describe("who the settings drawer says requests are made as", () => {
  test("someone signed in is themselves, with their groups in order, and can sign out", () => {
    const who = signedInAs({ mode: "user", username: "authentik:sam", groups: ["team-shop", "admins"] });

    expect(who.heading).toBe("Signed in as");
    expect(who.name).toBe("authentik:sam");
    expect(who.groups).toEqual(["admins", "team-shop"]);
    expect(who.note).toContain("these groups");
    expect(who.canSignOut).toBe(true);
  });

  test("someone in no groups isn't told about groups", () => {
    const who = signedInAs({ mode: "user", username: "authentik:sam", groups: [] });

    expect(who.note).not.toContain("groups");
    expect(who.groups).toEqual([]);
  });

  test("the development modes have no one to sign out", () => {
    for (const mode of ["fixtures", "kubeconfig"] as const) {
      const who = signedInAs({ mode, username: mode, groups: [] });

      expect(who.heading).toBe("Acting as");
      expect(who.canSignOut).toBe(false);
    }
    expect(signedInAs({ mode: "kubeconfig", username: "kubeconfig", groups: [] }).note).toContain(
      "METEOROLOGIST_KUBECONFIG",
    );
  });
});
