import { describe, expect, test } from "bun:test";

import { RUNNER_SECRET, hasRunner, runnerProblem, runnerSecretData, verifyUrl } from "./runner";

describe("a namespace's GitLab runner", () => {
  test("is asked for by its Secret", () => {
    expect(hasRunner([{ name: "other", type: "Opaque" }])).toBe(false);
    expect(hasRunner([{ name: RUNNER_SECRET, type: "Opaque" }])).toBe(true);
  });

  test("needs an address and a runner authentication token", () => {
    expect(runnerProblem("https://gitlab.com", "glrt-abc")).toBeUndefined();
    expect(runnerProblem("", "glrt-abc")).toBeUndefined();
    expect(runnerProblem("https://gitlab.com/group", "glrt-abc")).toContain("without a path");
    expect(runnerProblem("https://gitlab.com", " ")).toContain("Paste");
    expect(runnerProblem("https://gitlab.com", "glrt-a b")).toContain("space");
    expect(runnerProblem("https://gitlab.com", "glpat-abc")).toContain("glrt-");
    // A self-managed GitLab's own prefix
    expect(runnerProblem("https://git.example.test", "acme-glrt-abc")).toBeUndefined();
  });

  test("is kept as Cirrus reads it", () => {
    expect(runnerSecretData(" https://git.example.test/ ", " glrt-abc\n")).toEqual({
      url: "https://git.example.test",
      token: "glrt-abc",
    });
    expect(runnerSecretData("", "glrt-abc").url).toBe("https://gitlab.com");
    expect(verifyUrl("https://git.example.test/")).toBe("https://git.example.test/api/v4/runners/verify");
  });
});
