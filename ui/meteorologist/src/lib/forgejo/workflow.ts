/**
 * @file
 * The build workflow Meteorologist commits to a repository on the
 * cluster's own Forgejo.
 *
 * It's two lines of work: run `cc-build` on the namespace's builder for
 * each push to the branch. The build itself lives on the builder, which
 * Cirrus keeps up to date (operators/cirrus/src/forge/builder/cc-build),
 * so a repository's workflow never needs changing when it does. The
 * image is pushed to `<registry>/<owner>/<repository>`, tagged with the
 * commit, which is where and how Cirrus looks for it.
 */

// Where it's kept in the repository
export const WORKFLOW_PATH = ".forgejo/workflows/cirrus-build.yaml";

// The label the builder's runner answers to, as builder.rs registers it
export const RUNS_ON = "cc-build";

/**
 * What a build workflow is triggered by: pushes to a branch, tags
 * matching a pattern, or both.
 */
export interface BuildTriggers {
  branch?: string;
  tags?: string;
}

/**
 * The workflow, for its triggers.
 *
 * @param triggers
 * @returns
 */
export function buildWorkflow({ branch, tags }: BuildTriggers): string {
  const what = [branch && `each push to ${branch}`, tags && `each tag matching ${tags}`].filter(Boolean).join(" and ");
  const push = [
    branch && `    branches: [${JSON.stringify(branch)}]`,
    tags && `    tags: [${JSON.stringify(tags)}]`,
  ].filter(Boolean);
  return `# Made by Meteorologist. Builds this repository's Dockerfile for ${what},
# and pushes the image to the namespace's registry on Forgejo, tagged
# with the commit (and a tag's name, for a tag), where Cirrus rolls it
# out.
#
# The build is cc-build, on the namespace's builder, which Cirrus keeps
# up to date. To build a Dockerfile elsewhere in the repository, set
# CC_CONTEXT (its directory) or CC_DOCKERFILE (its name) under env.
on:
  push:
${push.join("\n")}
jobs:
  image:
    runs-on: ${RUNS_ON}
    steps:
      - run: cc-build
`;
}
