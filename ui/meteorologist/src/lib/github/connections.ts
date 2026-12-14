/**
 * @file
 * GitHub connections: a namespace's GitHub access tokens.
 *
 * As with GitLab and Forgejo, a connection is a Secret in the
 * namespace, with the token under "token", marked with the
 * forge-connection label and saying which forge and where in
 * annotations.
 *
 * A token, not a GitHub App. An App is the tidier thing on GitHub's
 * side, with no person's account behind it, but it has to be
 * registered once for the cluster and installed on each organization,
 * and needs its key kept here. A token works at once for github.com
 * and for a GitHub Enterprise, which is what a first connection should
 * do.
 *
 * Images are in GitHub's container registry, which isn't on GitHub's
 * own host: ghcr.io for github.com, and `containers.<host>` for a
 * GitHub Enterprise.
 */
import type { SecretSummary } from "../kube/types";
import { DEFAULT_TOKEN_KEY } from "../webapp/types";
import { CONNECTION_LABEL, FORGE_ANNOTATION, REGISTRY_ANNOTATION, URL_ANNOTATION } from "../forgejo/connections";

export const CONNECTION_KEY = DEFAULT_TOKEN_KEY;

// What a connection's forge annotation says
export const FORGE = "github";

// The one most people mean
export const DEFAULT_URL = "https://github.com";

/**
 * One connection, as the pages see it. Never the token.
 */
export interface GitHubConnection {
  name: string;
  url: string;
  // Where its images are pulled from
  registry: string;
  createdAt?: string;
}

/**
 * A repository the token can see.
 */
export interface GitHubRepository {
  // owner/name
  fullName: string;
  owner: string;
  name: string;
  webUrl: string;
  defaultBranch?: string;
  private: boolean;
}

/**
 * The most repositories one search returns.
 */
export const REPOSITORY_PAGE = 50;

/**
 * A GitHub's address as written everywhere: scheme and host, no
 * trailing slash.
 *
 * @param url
 * @returns
 */
export function normaliseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * The host of an address, lower-cased.
 *
 * @param url
 * @returns
 */
function hostOf(url: string): string {
  try {
    return new URL(normaliseUrl(url)).host.toLowerCase();
  } catch {
    return normaliseUrl(url)
      .replace(/^https?:\/\//, "")
      .toLowerCase();
  }
}

/**
 * Where a GitHub's REST API is, from the address people use for it:
 * api.github.com, `api.<host>` for GitHub Enterprise Cloud with data
 * residency, and under /api/v3 on a GitHub Enterprise Server. The same
 * as Cirrus works out (operators/cirrus/src/forge/github.rs).
 *
 * @param url
 * @returns
 */
export function apiUrl(url: string): string {
  const base = normaliseUrl(url);
  const scheme = base.startsWith("http://") ? "http" : "https";
  const host = hostOf(base);
  if (host === "github.com" || host === "www.github.com") return "https://api.github.com";
  if (host.endsWith(".ghe.com")) return `${scheme}://api.${host}`;
  return `${scheme}://${host}/api/v3`;
}

/**
 * The container registry that goes with a GitHub.
 *
 * @param url
 * @returns its host
 */
export function registryOf(url: string): string {
  const host = hostOf(url);
  return host === "github.com" || host === "www.github.com" ? "ghcr.io" : `containers.${host}`;
}

/**
 * The GitHub connections among a namespace's Secrets, by name.
 *
 * @param secrets
 * @returns
 */
export function connectionsIn(secrets: SecretSummary[]): GitHubConnection[] {
  return secrets
    .filter(
      (secret) => secret.labels?.[CONNECTION_LABEL] === "true" && secret.annotations?.[FORGE_ANNOTATION] === FORGE,
    )
    .map((secret): GitHubConnection => {
      const url = normaliseUrl(secret.annotations?.[URL_ANNOTATION] ?? DEFAULT_URL);
      return {
        name: secret.name,
        url,
        registry: secret.annotations?.[REGISTRY_ANNOTATION] ?? registryOf(url),
        createdAt: secret.creationTimestamp,
      };
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * The image a repository's builds are pushed as: named after the
 * repository, in lower case, which a registry insists on and GitHub's
 * names don't.
 *
 * @param connection
 * @param repository owner/name
 * @returns
 */
export function imageFor(connection: Pick<GitHubConnection, "registry">, repository: string): string {
  return `${connection.registry}/${repository}`.toLowerCase();
}

// A Secret's name
const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/**
 * What's wrong with a new connection, before GitHub is asked.
 *
 * @param name
 * @param url
 * @param token
 * @returns
 */
export function connectionProblem(name: string, url: string, token: string): string | undefined {
  if (name.trim() === "" || name.trim().length > 253 || !SECRET_NAME.test(name.trim())) {
    return "Name it with lower-case letters, digits, hyphens and dots.";
  }
  if (!/^https?:\/\/[^\s/]+$/.test(normaliseUrl(url))) {
    return "GitHub's address, such as https://github.com, without a path.";
  }
  if (token.trim() === "") {
    return "Paste the access token.";
  }
  return undefined;
}

/**
 * Where on a GitHub a token is made.
 *
 * @param url
 * @returns
 */
export function tokenPage(url: string): string {
  return `${normaliseUrl(url)}/settings/tokens`;
}
