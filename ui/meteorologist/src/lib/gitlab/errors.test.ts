import { describe, expect, test } from "bun:test";

import { describeGitLabFailure } from "./errors";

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
});
