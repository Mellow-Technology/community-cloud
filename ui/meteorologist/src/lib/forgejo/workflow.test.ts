import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { RUNS_ON, buildWorkflow } from "./workflow";

describe("the build workflow", () => {
  test("runs cc-build on the namespace's builder for pushes to the branch", () => {
    const workflow = parse(buildWorkflow({ branch: "main" })) as {
      on: { push: { branches: string[] } };
      jobs: { image: { "runs-on": string; steps: Array<{ run: string }> } };
    };
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.jobs.image["runs-on"]).toBe(RUNS_ON);
    expect(workflow.jobs.image.steps).toEqual([{ run: "cc-build" }]);
  });

  test("quotes a branch with odd characters", () => {
    const workflow = parse(buildWorkflow({ branch: "release/2.0: final" })) as { on: { push: { branches: string[] } } };
    expect(workflow.on.push.branches).toEqual(["release/2.0: final"]);
  });

  test("builds tags matching a pattern, alone or with the branch", () => {
    const tagsOnly = parse(buildWorkflow({ tags: "v*" })) as { on: { push: Record<string, string[]> } };
    expect(tagsOnly.on.push).toEqual({ tags: ["v*"] });
    const both = parse(buildWorkflow({ branch: "main", tags: "v*" })) as { on: { push: Record<string, string[]> } };
    expect(both.on.push).toEqual({ branches: ["main"], tags: ["v*"] });
  });
});
