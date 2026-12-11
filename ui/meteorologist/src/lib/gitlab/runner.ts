/**
 * @file
 * A namespace's own GitLab runner: the Secret that asks Cirrus for one.
 *
 * Cirrus keeps a GitLab Runner for a namespace, in a builds namespace
 * of its own, while the namespace has a Secret with one fixed name that
 * holds a runner's token and its GitLab's address
 * (operators/cirrus/src/forge/gitlab_builder.rs). The runner itself is
 * made in GitLab, by someone who can, since Cirrus is nobody there:
 * that's where its token comes from, and where its tag is set.
 *
 * Each job gets a pod of its own on the cluster, sandboxed as the
 * Forgejo builder is (docs/builds.md), and the builds Meteorologist
 * serves can be written for it (./builds.ts): BuildKit there, rather
 * than Docker in Docker on GitLab's runners.
 */
import type { SecretSummary } from "../kube/types";
import { normaliseUrl } from "./connections";

// The Secret Cirrus looks for, and its keys
export const RUNNER_SECRET = "cirrus-gitlab-runner";
export const RUNNER_TOKEN_KEY = "token";
export const RUNNER_URL_KEY = "url";

// What a runner authentication token starts with. A self-managed GitLab
// can put a prefix of its own in front.
const TOKEN_MARK = "glrt-";

/**
 * Whether a namespace has asked for a runner.
 *
 * @param secrets
 * @returns
 */
export function hasRunner(secrets: SecretSummary[]): boolean {
  return secrets.some((secret) => secret.name === RUNNER_SECRET);
}

/**
 * What's wrong with a runner's address and token, as a sentence, or
 * nothing.
 *
 * @param url
 * @param token
 * @returns
 */
export function runnerProblem(url: string, token: string): string | undefined {
  if (!/^https?:\/\/[^\s/]+$/.test(normaliseUrl(url))) {
    return "The GitLab instance's address, such as https://gitlab.com, without a path.";
  }
  const trimmed = token.trim();
  if (trimmed === "") {
    return "Paste the runner's authentication token.";
  }
  if (/\s/.test(trimmed)) {
    return "The token has a space or a line break in it.";
  }
  if (!trimmed.includes(TOKEN_MARK)) {
    return `That isn't a runner authentication token, which starts ${TOKEN_MARK}. GitLab shows it once, when the runner is created; an access token (glpat-) or an old registration token won't do.`;
  }
  return undefined;
}

/**
 * What the Secret holds.
 *
 * @param url
 * @param token
 * @returns
 */
export function runnerSecretData(url: string, token: string): Record<string, string> {
  return { [RUNNER_URL_KEY]: normaliseUrl(url), [RUNNER_TOKEN_KEY]: token.trim() };
}

/**
 * Where GitLab is asked whether it knows a runner's token.
 *
 * @param url
 * @returns
 */
export function verifyUrl(url: string): string {
  return `${normaliseUrl(url)}/api/v4/runners/verify`;
}
