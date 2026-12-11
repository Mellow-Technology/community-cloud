/**
 * @file
 * Building images on GitLab CI from a file Meteorologist serves.
 *
 * A project's .gitlab-ci.yml includes one line, a remote include of a
 * URL here, and GitLab fetches the build from it each time a pipeline
 * starts. The build is much the same for everything: Docker in
 * Docker, tagging the image with the commit's short SHA, which is one of
 * the tags Cirrus looks for, and pushing it to the project's registry.
 *
 * There are two, side by side, at different paths: one that runs docker
 * build with a Dockerfile, and one that runs buildx bake with a target
 * from a bake file. A project uses whichever it includes. What's set is
 * where those are: for the namespace, and for any project whose are
 * somewhere else.
 *
 * GitLab fetches the file without signing in, so the URL carries a key
 * that only the namespace's settings know. The settings are a
 * ConfigMap in the namespace with one fixed name, which Meteorologist's
 * own account may read and nothing else of: the file is served without
 * anyone signed in to read it as. It holds paths, targets and the key,
 * nothing a token could get at.
 *
 * The key is in the path rather than a query parameter because GitLab
 * only includes a remote file whose name ends in .yml or .yaml, and it
 * takes the name to be everything after the last slash, query and all.
 */
import type { ConfigMap } from "../kube/types";

// The namespace's build settings. Meteorologist's own account can get a
// ConfigMap by this name in any namespace, and no other.
export const BUILDS_CONFIG_MAP = "meteorologist-gitlab-builds";

// Where the Dockerfile is when nothing says otherwise: GitLab's and
// Docker's own default
export const DEFAULT_DOCKERFILE = "Dockerfile";

// What bake builds when no target is named
export const DEFAULT_BAKE_TARGET = "default";

/**
 * The two builds, each served at a path of its own: docker build, and
 * buildx bake.
 */
export type Builder = "dockerfile" | "bake";

// Where each is served, under Meteorologist's address. The Dockerfile's
// is the one from before bake, so includes made then keep working.
const BUILDER_PATHS: Record<Builder, string> = { dockerfile: "ci/gitlab", bake: "ci/gitlab-bake" };

/**
 * Whose runner a build is written for: the namespace's own, on the
 * cluster, or left out, GitLab's.
 */
export type BuildRunner = "cluster";

/**
 * Where a project's builds find what they build from. Blank is the
 * default: Dockerfile, bake's own search for its file, and the
 * "default" target.
 *
 * bakeTarget is one or more targets, separated by spaces, and any of
 * them can be a group. Several images built together are each pushed
 * to a repository of its own under the project's,
 * <project>/<target>. bakeMainTarget is the one pushed to the
 * project's own repository instead, for a project whose main image was
 * there before it built others beside it. Blank, a build of one target
 * is pushed there, as it always was, and a group's all go under it.
 */
export interface Build {
  dockerfile?: string;
  bakeFile?: string;
  bakeTarget?: string;
  bakeMainTarget?: string;
}

const BUILD_FIELDS = ["dockerfile", "bakeFile", "bakeTarget", "bakeMainTarget"] as const;
// The fields that are names rather than paths
const NAME_FIELDS: ReadonlySet<string> = new Set(["bakeTarget", "bakeMainTarget"]);

/**
 * A namespace's build settings.
 *
 * - key: what the include URLs have to carry
 * - runner: "cluster" when the builds run on the namespace's own
 *   GitLab runner (./runner.ts) rather than GitLab's
 * - build: where its projects' builds find things
 * - projects: by project path, lower-cased, whatever a project has
 *   somewhere else; anything it leaves out is the namespace's
 *
 * In the ConfigMap the namespace's are the keys dockerfile, bakeFile
 * and bakeTarget, and projects is a JSON object. A project's entry
 * there may be a string, which is a Dockerfile path: how they were all
 * written before bake.
 */
export interface BuildSettings {
  key: string;
  runner?: BuildRunner;
  build: Build;
  projects: Record<string, Build>;
}

/**
 * A path as kept: trimmed, without a leading "./".
 *
 * @param path
 * @returns
 */
export function normalisePath(path: string): string {
  return path.trim().replace(/^(\.\/)+/, "");
}

/**
 * Bake targets, from a list written with spaces or commas between them,
 * each once.
 *
 * @param text
 * @returns
 */
export function splitTargets(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((each) => each !== ""))];
}

/**
 * The targets a build bakes, as a list; empty for the default.
 *
 * @param build
 * @returns
 */
export function bakeTargets(build: Build): string[] {
  return splitTargets(build.bakeTarget ?? "");
}

/**
 * A build with its fields trimmed and blanks left out.
 *
 * @param build
 * @returns
 */
export function normaliseBuild(build: Build | undefined): Build {
  const normalised: Build = {};
  for (const field of BUILD_FIELDS) {
    const value = build?.[field];
    const trimmed =
      value === undefined
        ? ""
        : field === "bakeTarget"
          ? splitTargets(value).join(" ")
          : NAME_FIELDS.has(field)
            ? value.trim()
            : normalisePath(value);
    if (trimmed !== "") {
      normalised[field] = trimmed;
    }
  }
  return normalised;
}

/**
 * A project's entry as stored, or nothing when it's unreadable or
 * empty.
 *
 * @param value
 * @returns
 */
function storedBuild(value: unknown): Build | undefined {
  let build: Build;
  if (typeof value === "string") {
    build = normaliseBuild({ dockerfile: value });
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entry = value as Record<string, unknown>;
    const text = (field: string) => (typeof entry[field] === "string" ? entry[field] : undefined);
    build = normaliseBuild({
      dockerfile: text("dockerfile"),
      bakeFile: text("bakeFile"),
      bakeTarget: text("bakeTarget"),
      bakeMainTarget: text("bakeMainTarget"),
    });
  } else {
    return undefined;
  }
  return Object.keys(build).length > 0 ? build : undefined;
}

/**
 * The settings a ConfigMap holds, or nothing when it has no key, which
 * makes it no settings at all.
 *
 * @param configMap
 * @returns
 */
export function buildSettingsFrom(configMap: ConfigMap | undefined): BuildSettings | undefined {
  const data = configMap?.data ?? {};
  const key = data.key?.trim();
  if (key === undefined || key === "") {
    return undefined;
  }
  const projects: Record<string, Build> = {};
  try {
    const parsed: unknown = JSON.parse(data.projects ?? "{}");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [project, value] of Object.entries(parsed)) {
        const build = storedBuild(value);
        if (build !== undefined) {
          projects[project.toLowerCase()] = build;
        }
      }
    }
  } catch {
    // Written badly by hand: as if no project had anything of its own
  }
  const build = normaliseBuild({
    dockerfile: data.dockerfile,
    bakeFile: data.bakeFile,
    bakeTarget: data.bakeTarget,
    bakeMainTarget: data.bakeMainTarget,
  });
  return { key, ...(data.runner?.trim() === "cluster" ? { runner: "cluster" as const } : {}), build, projects };
}

/**
 * The ConfigMap that holds the settings. Given the one it replaces,
 * keeps its resourceVersion, so a change made since it was read is
 * refused rather than overwritten, and its labels and annotations.
 *
 * @param namespace
 * @param settings
 * @param labels
 * @param existing
 * @returns
 */
export function buildsConfigMap(
  namespace: string,
  settings: BuildSettings,
  labels: Record<string, string>,
  existing?: ConfigMap,
): ConfigMap {
  const projects = Object.fromEntries(
    Object.entries(settings.projects)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([project, build]) => [project, normaliseBuild(build)]),
  );
  return {
    metadata: {
      ...existing?.metadata,
      name: BUILDS_CONFIG_MAP,
      namespace,
      labels: { ...existing?.metadata.labels, ...labels },
    },
    data: {
      key: settings.key,
      ...(settings.runner ? { runner: settings.runner } : {}),
      ...normaliseBuild(settings.build),
      projects: JSON.stringify(projects, null, 2) + "\n",
    },
  };
}

/**
 * Where a project's builds find things: its own, then the namespace's,
 * field by field.
 *
 * @param settings
 * @param project its path, as group/name
 * @returns
 */
export function buildFor(settings: BuildSettings | undefined, project: string): Build {
  return { ...settings?.build, ...settings?.projects[project.toLowerCase()] };
}

/**
 * What a blank field means.
 *
 * @param field
 * @returns
 */
function defaultFor(field: keyof Build): string | undefined {
  return field === "dockerfile" ? DEFAULT_DOCKERFILE : field === "bakeTarget" ? DEFAULT_BAKE_TARGET : undefined;
}

/**
 * The settings with a project's own set, keeping only what differs from
 * the namespace's, and none at all when nothing does.
 *
 * @param settings
 * @param project
 * @param build
 * @returns
 */
export function withProjectBuild(settings: BuildSettings, project: string, build: Build): BuildSettings {
  const own = normaliseBuild(build);
  const namespace = normaliseBuild(settings.build);
  for (const field of BUILD_FIELDS) {
    if (own[field] !== undefined && own[field] === (namespace[field] ?? defaultFor(field))) {
      delete own[field];
    }
  }
  const projects = { ...settings.projects };
  if (Object.keys(own).length === 0) {
    delete projects[project.toLowerCase()];
  } else {
    projects[project.toLowerCase()] = own;
  }
  return { ...settings, projects };
}

/**
 * What a project sets for itself, in a few words.
 *
 * @param build
 * @returns
 */
export function describeBuild(build: Build): string {
  const { dockerfile, bakeFile, bakeTarget, bakeMainTarget } = normaliseBuild(build);
  return [
    dockerfile && `Dockerfile ${dockerfile}`,
    bakeFile && `bake file ${bakeFile}`,
    bakeTarget && `bake ${bakeTarget.includes(" ") ? "targets" : "target"} ${bakeTarget.split(" ").join(", ")}`,
    bakeMainTarget && `main target ${bakeMainTarget}`,
  ]
    .filter(Boolean)
    .join(", ");
}

// A path in the repository: letters, digits and . _ - in segments, no
// "..", nothing that would need quoting in the build's shell
const REPOSITORY_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

// A bake target's name, as bake allows them
const BAKE_TARGET = /^[A-Za-z0-9_-]+$/;

/**
 * What's wrong with a path in the repository, as a sentence, or
 * nothing. A blank one is fine: it means the default.
 *
 * @param path
 * @param example
 * @returns
 */
function pathProblem(path: string | undefined, example: string): string | undefined {
  const normalised = normalisePath(path ?? "");
  if (normalised === "") {
    return undefined;
  }
  if (!REPOSITORY_PATH.test(normalised) || normalised.split("/").some((segment) => segment === "..")) {
    return `A path from the top of the repository, such as ${example}: letters, digits, dots, hyphens, underscores and slashes.`;
  }
  return undefined;
}

/**
 * What's wrong with each of a build's fields, by field. Empty when it's
 * fine.
 *
 * @param build
 * @returns
 */
export function buildProblems(build: Build): Partial<Record<keyof Build, string>> {
  const problems: Partial<Record<keyof Build, string>> = {};
  const dockerfile = pathProblem(build.dockerfile, "ops/docker/Dockerfile");
  if (dockerfile) problems.dockerfile = dockerfile;
  const bakeFile = pathProblem(build.bakeFile, "docker-bake.hcl");
  if (bakeFile) problems.bakeFile = bakeFile;
  const badTarget = splitTargets(build.bakeTarget ?? "").find((each) => !BAKE_TARGET.test(each));
  if (badTarget !== undefined) {
    problems.bakeTarget = `${badTarget} isn't a target's name: letters, digits, hyphens and underscores.`;
  }
  const main = build.bakeMainTarget?.trim() ?? "";
  if (main !== "" && !BAKE_TARGET.test(main)) {
    problems.bakeMainTarget = "A target's name: letters, digits, hyphens and underscores.";
  }
  return problems;
}

/**
 * Where GitLab fetches a project's build from.
 *
 * @param publicUrl Meteorologist's own address
 * @param builder
 * @param namespace
 * @param key
 * @param project its path, as group/name
 * @returns
 */
export function includeUrl(
  publicUrl: string,
  builder: Builder,
  namespace: string,
  key: string,
  project: string,
): string {
  const path = project.split("/").map(encodeURIComponent).join("/");
  return `${publicUrl}/${BUILDER_PATHS[builder]}/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}/${path}.yml`;
}

/**
 * The project a served URL's last segments name, without the .yml, or
 * nothing when they don't end in a YAML file's name.
 *
 * @param segments
 * @returns
 */
export function projectFromSegments(segments: string[]): string | undefined {
  const last = segments.at(-1);
  const match = last?.match(/^(.+)\.ya?ml$/i);
  if (match === null || match === undefined) {
    return undefined;
  }
  return [...segments.slice(0, -1), match[1] ?? ""].map((segment) => decodeURIComponent(segment)).join("/");
}

/**
 * What goes in a project's .gitlab-ci.yml.
 *
 * @param url
 * @returns
 */
export function includeSnippet(url: string): string {
  return `include:\n  - remote: "${url}"\n`;
}

// What every build pushes, as its header says
const TAGS = `#
# Tags pushed:
#   $CI_REGISTRY_IMAGE:$CI_COMMIT_SHORT_SHA  (immutable, per commit)
#   $CI_REGISTRY_IMAGE:latest                (moves with the default branch)
`;

// The top of every build's job on GitLab's runners, and what logs in
// to the registry: Docker in Docker
const DIND_JOB = `stages:
  - build

docker-build:
  stage: build
  image: docker:27
  services:
    - docker:27-dind
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  before_script:
    - echo "$CI_REGISTRY_PASSWORD" | docker login -u "$CI_REGISTRY_USER" --password-stdin "$CI_REGISTRY"`;

// BuildKit, as a job's service on the namespace's own runner. The same
// one Cirrus's builders use (BUILDKIT_IMAGE in
// operators/cirrus/src/forge/builder.rs).
export const BUILDKIT_IMAGE = "moby/buildkit:v0.34.2";

// The tag the namespace's own runner is given in GitLab, which its job
// asks for, and where Cirrus puts the build in a job's pod
// (operators/cirrus/src/forge/gitlab_builder.rs)
export const CLUSTER_RUNNER_TAG = "cc-build";
const CLUSTER_BUILD = "sh /opt/cc/cc-build";

// The top of a docker buildx job on the namespace's own runner, where
// no pod is privileged, so there's no Docker in Docker: BuildKit runs
// beside the job as a service, started by Cirrus's script, and
// cc-buildx points docker buildx at it and logs in to the registry
const BUILDX_JOB = `stages:
  - build

docker-build:
  stage: build
  tags:
    - ${CLUSTER_RUNNER_TAG}
  inherit:
    default: false
  image: docker:27-cli
  services:
    - name: ${BUILDKIT_IMAGE}
      alias: buildkit
      entrypoint: ["sh", "/opt/cc/cc-buildkitd"]
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  before_script:
    - sh /opt/cc/cc-buildx`;

/**
 * The Dockerfile build for the namespace's own runner: cc-build, in a
 * pod Cirrus's runner makes for the job, with no Docker in Docker.
 *
 * @param file the Dockerfile
 * @returns
 */
function clusterCiFile(file: string): string {
  return `# Served by Meteorologist. Builds the image from ${file} on this
# namespace's own runner, on the cluster, and pushes it to this
# project's container registry on every push to the default branch,
# where Cirrus finds it by the commit.
#
# The build is cc-build, which Cirrus keeps up to date on the runner.
# It needs the runner's own image, so the job takes no default one.
#
# Tags pushed:
#   $CI_REGISTRY_IMAGE:$CI_COMMIT_SHA        (immutable, per commit)
#   $CI_REGISTRY_IMAGE:$CI_COMMIT_SHORT_SHA  (the same, shorter)
#   $CI_REGISTRY_IMAGE:latest                (moves with the default branch)

stages:
  - build

docker-build:
  stage: build
  tags:
    - ${CLUSTER_RUNNER_TAG}
  inherit:
    default: false
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  variables:
    CC_DOCKERFILE: "${file}"
    CC_TAGS: "$CI_COMMIT_SHORT_SHA latest"
  script:
    - ${CLUSTER_BUILD}
`;
}

/**
 * The build GitLab runs.
 *
 * On the namespace's own runner the Dockerfile build is cc-build, and
 * the bake build is the same script as on GitLab's, with BuildKit
 * beside the job in place of Docker in Docker.
 *
 * @param builder
 * @param build already checked with buildProblems
 * @param runner whose runner it's for
 * @returns
 */
export function ciFile(builder: Builder, build: Build, runner?: BuildRunner): string {
  const { dockerfile, bakeFile, bakeTarget, bakeMainTarget } = normaliseBuild(build);
  if (builder === "dockerfile" && runner === "cluster") {
    return clusterCiFile(dockerfile ?? DEFAULT_DOCKERFILE);
  }
  if (builder === "bake") {
    const target = bakeTarget ?? DEFAULT_BAKE_TARGET;
    const several = target.includes(" ");
    return `# Served by Meteorologist. Builds bake ${several ? "targets" : "target"} ${target.split(" ").join(", ")}${bakeFile ? ` from ${bakeFile}` : ""} and pushes ${several ? "them" : "it"}
# to this project's container registry on every push to the default
# branch, where Cirrus finds it by the commit. These tags replace any
# the bake file gives.
#
# Several targets, or a group, build several images, each pushed to a
# repository of its own: target "api" to $CI_REGISTRY_IMAGE/api. ${
      bakeMainTarget
        ? `Target ${bakeMainTarget} is
# pushed to $CI_REGISTRY_IMAGE itself.`
        : `A build of one target is
# pushed to $CI_REGISTRY_IMAGE itself.`
    } Each is tagged as below, with its
# own repository in place of $CI_REGISTRY_IMAGE.${
      runner === "cluster"
        ? `
#
# It runs on this namespace's own runner, on the cluster, with BuildKit
# beside the job rather than Docker in Docker.`
        : ""
    }
${TAGS}
${runner === "cluster" ? BUILDX_JOB : DIND_JOB}
  variables:${
    runner === "cluster"
      ? ""
      : `
    DOCKER_TLS_CERTDIR: "/certs"`
  }
    BAKE_FILE: "${bakeFile ?? ""}"
    BAKE_TARGET: "${target}"
    BAKE_MAIN_TARGET: "${bakeMainTarget ?? ""}"
  script:
    # Which images the targets build: each, and each in a group. The
    # names are checked, so they're split on spaces unquoted.
    - apk add --no-cache jq > /dev/null
    - |
      files=""
      if [ -n "$BAKE_FILE" ]; then files="--file $BAKE_FILE"; fi
      targets=$(docker buildx bake $files --print $BAKE_TARGET | jq -r '.target | keys[]')
      count=$(echo "$targets" | wc -w)
      if [ -n "$BAKE_MAIN_TARGET" ] && ! echo "$targets" | grep -qx "$BAKE_MAIN_TARGET"; then
        echo "Warning: the main target $BAKE_MAIN_TARGET isn't among those $BAKE_TARGET builds ($(echo $targets)), so nothing is pushed to $CI_REGISTRY_IMAGE itself"
      fi
      set --
      for each in $targets; do
        if [ "$each" = "$BAKE_MAIN_TARGET" ] || { [ -z "$BAKE_MAIN_TARGET" ] && [ "$count" -eq 1 ]; }; then
          repository="$CI_REGISTRY_IMAGE"
        else
          repository="$CI_REGISTRY_IMAGE/$(echo "$each" | tr 'A-Z' 'a-z')"
        fi
        echo "$each: $repository"
        # Reuse layers from the target's previous latest image (inline cache) when it exists
        set -- "$@" \\
          --set "$each.tags=$repository:$CI_COMMIT_SHORT_SHA" \\
          --set "$each.tags=$repository:latest" \\
          --set "$each.cache-from=type=registry,ref=$repository:latest" \\
          --set "$each.cache-to=type=inline"
      done
      docker buildx bake $files "$@" --push $BAKE_TARGET
`;
  }
  const file = dockerfile ?? DEFAULT_DOCKERFILE;
  return `# Served by Meteorologist. Builds the image from ${file} and pushes
# it to this project's container registry on every push to the default
# branch, where Cirrus finds it by the commit.
${TAGS}
${DIND_JOB}
  variables:
    DOCKER_TLS_CERTDIR: "/certs"
    DOCKER_BUILDKIT: "1"
    DOCKERFILE: "${file}"
  script:
    # Reuse layers from the previous latest image (inline cache) when it exists.
    - docker pull "$CI_REGISTRY_IMAGE:latest" || true
    - >
      docker build
      --file "$DOCKERFILE"
      --build-arg BUILDKIT_INLINE_CACHE=1
      --cache-from "$CI_REGISTRY_IMAGE:latest"
      --tag "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHORT_SHA"
      --tag "$CI_REGISTRY_IMAGE:latest"
      .
    - docker push "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHORT_SHA"
    - docker push "$CI_REGISTRY_IMAGE:latest"
`;
}
