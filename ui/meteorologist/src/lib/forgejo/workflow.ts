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
 * The workflow, for a branch.
 *
 * @param branch
 * @returns
 */
export function buildWorkflow(branch: string): string {
  return `# Made by Meteorologist. Each push to ${branch} builds this repository's
# Dockerfile and pushes the image, tagged with the commit, to the
# namespace's registry on Forgejo, where Cirrus rolls it out.
#
# The build is cc-build, on the namespace's builder, which Cirrus keeps
# up to date. To build a Dockerfile elsewhere in the repository, set
# CC_CONTEXT (its directory) or CC_DOCKERFILE (its name) under env.
on:
  push:
    branches: [${JSON.stringify(branch)}]
jobs:
  image:
    runs-on: ${RUNS_ON}
    steps:
      - run: cc-build
`;
}
