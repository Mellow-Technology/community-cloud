import { describe, expect, test } from "bun:test";

import { organizationTab, organizationTabHref } from "./tabs";

describe("the organizations page's tabs", () => {
  test("reads which from ?show=, Organizations for anything else", () => {
    expect(organizationTab("plans")).toBe("plans");
    expect(organizationTab("organizations")).toBe("organizations");
    expect(organizationTab(undefined)).toBe("organizations");
    expect(organizationTab("users")).toBe("organizations");
  });

  test("knows where each is, Organizations being the page itself", () => {
    expect(organizationTabHref("organizations")).toBe("/organizations");
    expect(organizationTabHref("plans")).toBe("/organizations?show=plans");
  });
});
