import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { CHECKOUT, WORKFLOW_PATH, buildWorkflow } from "./workflow";

interface Workflow {
  on: { push: Record<string, string[]> };
  permissions: Record<string, string>;
  env: Record<string, string>;
  jobs: { image: { "runs-on": string; steps: Array<{ uses?: string; run?: string; env?: Record<string, string> }> } };
}

describe("the build workflow", () => {
  test("builds on GitHub's runners for pushes to the branch, and pushes with the workflow's own token", () => {
    const workflow = parse(buildWorkflow({ branch: "main" }, "ghcr.io")) as Workflow;
    expect(workflow.on.push).toEqual({ branches: ["main"] });
    expect(workflow.jobs.image["runs-on"]).toBe("ubuntu-latest");
    // Enough to read the code and push the package, and no more
    expect(workflow.permissions).toEqual({ contents: "read", packages: "write" });
    expect(workflow.env.REGISTRY).toBe("ghcr.io");
    const [checkout, build] = workflow.jobs.image.steps;
    expect(checkout).toEqual({ uses: CHECKOUT });
    expect(build?.env).toEqual({ TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
  });

  test("tags the image as Cirrus looks for it: the commit, and a tag's name", () => {
    const script = (parse(buildWorkflow({ tags: "v*" }, "ghcr.io")) as Workflow).jobs.image.steps[1]?.run ?? "";
    // In lower case, which the registry insists on
    expect(script).toContain(`image="$REGISTRY/$(echo "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"`);
    expect(script).toContain('--tag "$image:$GITHUB_SHA"');
    // Cirrus reads a tag's "/" as "-" (render_tag in gitlab.rs)
    expect(script).toContain('--tag "$image:$(echo "$GITHUB_REF_NAME" | tr / -)"');
    // What links the package to the repository, so GitHub says when
    // one is published
    expect(script).toContain("org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY");
    expect(script).toContain('docker push --all-tags "$image"');
  });

  test("quotes a branch with odd characters, and builds tags alone or with the branch", () => {
    const odd = parse(buildWorkflow({ branch: "release/2.0: final" }, "ghcr.io")) as Workflow;
    expect(odd.on.push.branches).toEqual(["release/2.0: final"]);
    expect((parse(buildWorkflow({ tags: "v*" }, "ghcr.io")) as Workflow).on.push).toEqual({ tags: ["v*"] });
    const both = parse(buildWorkflow({ branch: "main", tags: "v*" }, "ghcr.io")) as Workflow;
    expect(both.on.push).toEqual({ branches: ["main"], tags: ["v*"] });
  });

  test("pushes to a GitHub Enterprise's own registry, and lives where GitHub looks", () => {
    const workflow = parse(buildWorkflow({ branch: "main" }, "containers.git.example.test")) as Workflow;
    expect(workflow.env.REGISTRY).toBe("containers.git.example.test");
    expect(WORKFLOW_PATH).toBe(".github/workflows/cirrus-build.yaml");
  });
});
