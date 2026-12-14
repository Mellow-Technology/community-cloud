/**
 * @file
 * The build workflow Meteorologist commits to a repository on GitHub.
 *
 * It builds the repository's Dockerfile on GitHub's own runners and
 * pushes the image to GitHub's container registry, tagged with the
 * commit, which is where and how Cirrus looks for it. Unlike the
 * cluster's Forgejo or a GitLab with a runner here, nothing is built on
 * the cluster: a GitHub runner on the cluster isn't something Cirrus
 * keeps yet.
 *
 * The steps are plain `docker` commands rather than Docker's actions.
 * GitHub's runners come with Docker, so the only action is the
 * checkout, and there's nothing else whose versions have to be kept up
 * in every repository this is committed to.
 *
 * The image is pushed with the workflow's own token, so no secret is
 * added to the repository, and GitHub links the package to the
 * repository, which is what has it tell Cirrus when one is published.
 */

// Where it's kept in the repository
export const WORKFLOW_PATH = ".github/workflows/cirrus-build.yaml";

// The checkout action's version, which is all this depends on
export const CHECKOUT = "actions/checkout@v7";

/**
 * What a build workflow is triggered by: pushes to a branch, tags
 * matching a pattern, or both.
 */
export interface BuildTriggers {
  branch?: string;
  tags?: string;
}

/**
 * The workflow, for its triggers and the registry it pushes to.
 *
 * @param triggers
 * @param registry the container registry's host: ghcr.io, or a GitHub
 *   Enterprise's own
 * @returns
 */
export function buildWorkflow({ branch, tags }: BuildTriggers, registry: string): string {
  const what = [branch && `each push to ${branch}`, tags && `each tag matching ${tags}`].filter(Boolean).join(" and ");
  const push = [
    branch && `    branches: [${JSON.stringify(branch)}]`,
    tags && `    tags: [${JSON.stringify(tags)}]`,
  ].filter(Boolean);
  return `# Made by Meteorologist. Builds this repository's Dockerfile for ${what},
# and pushes the image to ${registry}, named after the repository and
# tagged with the commit (and a tag's name, for a tag), where Cirrus
# rolls it out.
#
# To build a Dockerfile elsewhere in the repository, set CONTEXT (its
# directory) or DOCKERFILE (its path) under env.
name: Build the image
on:
  push:
${push.join("\n")}
permissions:
  contents: read
  packages: write
env:
  REGISTRY: ${registry}
  CONTEXT: .
  DOCKERFILE: ""
jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: ${CHECKOUT}
      - name: Build and push
        env:
          TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          # A registry wants lower case, which a repository's name needn't be
          image="$REGISTRY/$(echo "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
          echo "$TOKEN" | docker login "$REGISTRY" --username "$GITHUB_ACTOR" --password-stdin
          set -- --tag "$image:$GITHUB_SHA"
          if [ "$GITHUB_REF_TYPE" = tag ]; then
            set -- "$@" --tag "$image:$(echo "$GITHUB_REF_NAME" | tr / -)"
          fi
          if [ -n "$DOCKERFILE" ]; then
            set -- "$@" --file "$DOCKERFILE"
          fi
          docker build "$@" \\
            --label "org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" \\
            --label "org.opencontainers.image.revision=$GITHUB_SHA" \\
            "$CONTEXT"
          docker push --all-tags "$image"
`;
}
