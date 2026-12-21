import { describe, expect, test } from "bun:test";

import {
  forgeTab,
  forgeTabHref,
  generalTab,
  generalTabHref,
  namespaceStorageTab,
  namespaceStorageTabHref,
  namespaceTab,
  namespaceTabHref,
} from "./tabs";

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

describe("a namespace's general tabs", () => {
  test("reads which from ?show=, Overview for anything else", () => {
    expect(generalTab("settings")).toBe("settings");
    expect(generalTab("overview")).toBe("overview");
    expect(generalTab(undefined)).toBe("overview");
    expect(generalTab("users")).toBe("overview");
  });

  test("knows where each is, Overview being the namespace's page itself", () => {
    expect(generalTabHref("team a", "overview")).toBe("/namespaces/team%20a");
    expect(generalTabHref("team", "settings")).toBe("/namespaces/team?show=settings");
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

describe("a namespace's storage tabs", () => {
  test("reads which from ?show=, Buckets for anything else", () => {
    expect(namespaceStorageTab("users")).toBe("users");
    expect(namespaceStorageTab("buckets")).toBe("buckets");
    expect(namespaceStorageTab(undefined)).toBe("buckets");
    expect(namespaceStorageTab("keys")).toBe("buckets");
  });

  test("knows where each is, Buckets being the Storage tab itself", () => {
    expect(namespaceStorageTabHref("team a", "buckets")).toBe("/namespaces/team%20a/storage");
    expect(namespaceStorageTabHref("team", "users")).toBe("/namespaces/team/storage?show=users");
  });
});
