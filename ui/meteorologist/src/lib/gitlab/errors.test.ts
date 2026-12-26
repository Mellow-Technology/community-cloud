import { describe, expect, test } from "bun:test";

import { describeGitLabFailure, gitLabLimit } from "./errors";

const GRANULAR =
  '{"error":"insufficient_granular_scope","error_description":"Access denied: This operation requires a fine-grained personal access token with the following project permissions: [Project: Read]."}';

describe("describeGitLabFailure", () => {
  test("a token GitLab doesn't know", () => {
    expect(describeGitLabFailure(401, '{"message":"401 Unauthorized"}', "listing projects")).toContain(
      "expired or been revoked",
    );
  });

  test("a fine-grained token that can't list projects is sent to User", () => {
    const said = describeGitLabFailure(403, GRANULAR, "listing projects");
    expect(said).toContain("Add Project: Read under User");
    expect(said).toContain("doesn't cover listing");
    expect(said).not.toContain("Maintainer");
  });

  test("a fine-grained token missing a project permission names it", () => {
    const said = describeGitLabFailure(
      403,
      GRANULAR.replace("[Project: Read]", "[Container Repository: Read]"),
      "reading a project",
    );
    expect(said).toContain("missing Container Repository: Read, under Group and project");
    expect(said).not.toContain("under User");
  });

  test("a classic token without the scope", () => {
    const said = describeGitLabFailure(
      403,
      '{"error":"insufficient_scope","error_description":"The request requires higher privileges than provided by the access token.","scope":"api read_api"}',
      "listing projects",
    );
    expect(said).toContain("Give it the api scope");
    expect(said).not.toContain("Maintainer");
  });

  test("a refusal that isn't about scope is about the user", () => {
    const said = describeGitLabFailure(403, '{"message":"403 Forbidden"}', "reading a project");
    expect(said).toContain("its user isn't allowed");
    expect(said).toContain("GitLab said: 403 Forbidden");
  });

  test("anything else says what GitLab said", () => {
    expect(describeGitLabFailure(500, "<html>oops</html>", "reading a project")).toBe(
      "GitLab answered 500: <html>oops</html>",
    );
    expect(describeGitLabFailure(404, '{"message":"404 Project Not Found"}', "reading a project")).toBe(
      "GitLab answered 404: 404 Project Not Found",
    );
  });

  test("a rate limit says when to try again", () => {
    const now = Date.parse("2026-12-26T01:50:10Z");
    const limit = { resetsAt: now + 600_000, name: "throttle_authenticated_api" };
    expect(describeGitLabFailure(429, "Rate limit exceeded", "reading a project", limit, now)).toBe(
      "GitLab is limiting requests made with this token (throttle_authenticated_api) until 02:01 UTC, about 10 minutes from now. Try again then.",
    );
    // Tomorrow's reset names the day
    expect(describeGitLabFailure(429, "", "listing projects", { resetsAt: now + 23 * 3_600_000 }, now)).toContain(
      "until 2026-12-27 00:51 UTC",
    );
  });

  test("a rate limit GitLab gave no time for says so", () => {
    const now = Date.parse("2026-12-26T01:50:10Z");
    expect(describeGitLabFailure(429, "Rate limit exceeded", "listing projects", {}, now)).toBe(
      "GitLab is limiting requests made with this token and didn't say until when. Try again in a few minutes.",
    );
    // A reset already past is no better than none
    expect(describeGitLabFailure(429, "", "listing projects", { resetsAt: now - 1 }, now)).toContain(
      "didn't say until when",
    );
  });
});

describe("gitLabLimit", () => {
  const now = Date.parse("2026-12-26T01:50:10Z");

  test("Retry-After, in seconds, comes first", () => {
    const headers = new Headers({
      "Retry-After": "30",
      "RateLimit-Reset": "1798250070",
      "RateLimit-Name": "throttle_authenticated_api",
    });
    expect(gitLabLimit(headers, now)).toEqual({ resetsAt: now + 30_000, name: "throttle_authenticated_api" });
  });

  test("the reset time, a Unix time, otherwise", () => {
    expect(gitLabLimit(new Headers({ "RateLimit-Reset": "1798250070" }), now)).toEqual({
      resetsAt: 1_798_250_070_000,
      name: undefined,
    });
  });

  test("nothing when GitLab sends nothing, or something else", () => {
    expect(gitLabLimit(new Headers(), now)).toEqual({ resetsAt: undefined, name: undefined });
    expect(gitLabLimit(new Headers({ "Retry-After": "Sat, 26 Dec 2026 02:00:00 GMT" }), now).resetsAt).toBeUndefined();
  });
});
