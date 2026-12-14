import { describe, expect, test } from "bun:test";

import { forgeTab, forgeTabHref, namespaceTab, namespaceTabHref } from "./tabs";

describe("namespace tabs", () => {
  test("reads the tab from ?tab=, General for anything else", () => {
    expect(namespaceTab("dns")).toBe("dns");
    expect(namespaceTab("forges")).toBe("forges");
    expect(namespaceTab(undefined)).toBe("general");
    expect(namespaceTab("nonsense")).toBe("general");
    // Applications has its own address, not a ?tab=
    expect(namespaceTab("applications")).toBe("general");
    expect(namespaceTab("storage")).toBe("general");
  });

  test("lands links to the old Integration tab on Forges", () => {
    expect(namespaceTab("integration")).toBe("forges");
  });

  test("knows where each tab is", () => {
    expect(namespaceTabHref("team a", "general")).toBe("/namespaces/team%20a");
    expect(namespaceTabHref("team", "applications")).toBe("/namespaces/team/applications");
    expect(namespaceTabHref("team", "storage")).toBe("/namespaces/team/storage");
    expect(namespaceTabHref("team", "forges")).toBe("/namespaces/team?tab=forges");
  });
});

describe("forge tabs", () => {
  test("reads the forge from ?forge=, Forgejo for anything else", () => {
    expect(forgeTab("gitlab")).toBe("gitlab");
    expect(forgeTab("forgejo")).toBe("forgejo");
    expect(forgeTab(undefined)).toBe("forgejo");
    expect(forgeTab("github")).toBe("github");
    expect(forgeTab("bitbucket")).toBe("forgejo");
  });

  test("knows where each forge is, Forgejo being the Forges tab itself", () => {
    expect(forgeTabHref("team a", "forgejo")).toBe("/namespaces/team%20a?tab=forges");
    expect(forgeTabHref("team", "gitlab")).toBe("/namespaces/team?tab=forges&forge=gitlab");
    expect(forgeTabHref("team", "github")).toBe("/namespaces/team?tab=forges&forge=github");
  });
});
