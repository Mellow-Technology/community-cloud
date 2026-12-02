/**
 * @file
 * Forgejo connections: a namespace's Forgejo access tokens.
 *
 * As with GitLab, a connection is a Secret in the namespace, with the
 * token under "token". It's marked with the forge-connection label and
 * says which forge and where in annotations, so connections to other
 * forges can share the same marks later.
 *
 * Two kinds:
 * - the cluster's own Forgejo's, which Cirrus makes as `cirrus-forgejo`
 *   for a namespace with the Forgejo capability, along with an
 *   organization named after the namespace. Nothing to paste, and an
 *   application using it names no url or token at all;
 * - any other Forgejo's, made here from an address and a token.
 */
import type { SecretSummary } from "../kube/types";
import { DEFAULT_TOKEN_KEY } from "../webapp/types";

// What marks a Secret as a forge connection, and what it says
export const CONNECTION_LABEL = "community-cloud.technology/forge-connection";
export const FORGE_ANNOTATION = "community-cloud.technology/forge";
export const URL_ANNOTATION = "community-cloud.technology/forge-url";
export const BUILTIN_ANNOTATION = "community-cloud.technology/forge-builtin";
export const ORG_ANNOTATION = "community-cloud.technology/forge-org";
export const REGISTRY_ANNOTATION = "community-cloud.technology/registry";
export const CONNECTION_KEY = DEFAULT_TOKEN_KEY;

// The connection Cirrus makes for the cluster's own Forgejo
export const BUILTIN_CONNECTION = "cirrus-forgejo";

// The label that gives a namespace its place on the cluster's own
// Forgejo, as Cirrus reads it
export const FORGEJO_CAPABILITY_LABEL = "community-cloud.technology/forgejo";

/**
 * One connection, as the pages see it. Never the token.
 */
export interface ForgejoConnection {
  name: string;
  url: string;
  // The cluster's own, made by Cirrus
  builtin: boolean;
  // Its organization there, for the cluster's own
  organization?: string;
  // Where its images are pulled from: the host of its address
  registry: string;
  createdAt?: string;
}

/**
 * A repository the token can see.
 */
export interface ForgejoRepository {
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
 * A Forgejo's address as written everywhere: scheme and host, no
 * trailing slash.
 *
 * @param url
 * @returns
 */
export function normaliseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * The host of an address, which is also its container registry.
 *
 * @param url
 * @returns
 */
export function registryOf(url: string): string {
  try {
    return new URL(normaliseUrl(url)).host;
  } catch {
    return normaliseUrl(url).replace(/^https?:\/\//, "");
  }
}

/**
 * The Forgejo connections among a namespace's Secrets: the cluster's
 * own first, then by name.
 *
 * @param secrets
 * @returns
 */
export function connectionsIn(secrets: SecretSummary[]): ForgejoConnection[] {
  return secrets
    .filter(
      (secret) => secret.labels?.[CONNECTION_LABEL] === "true" && secret.annotations?.[FORGE_ANNOTATION] === "forgejo",
    )
    .flatMap((secret): ForgejoConnection[] => {
      const url = secret.annotations?.[URL_ANNOTATION];
      if (url === undefined) return [];
      const organization = secret.annotations?.[ORG_ANNOTATION];
      return [
        {
          name: secret.name,
          url: normaliseUrl(url),
          builtin: secret.annotations?.[BUILTIN_ANNOTATION] === "true",
          ...(organization ? { organization } : {}),
          registry: secret.annotations?.[REGISTRY_ANNOTATION] ?? registryOf(url),
          createdAt: secret.creationTimestamp,
        },
      ];
    })
    .toSorted((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}

/**
 * The image a repository's builds are pushed as: Forgejo's registry is
 * on its own host, and an image named after the repository is linked
 * to it.
 *
 * @param connection
 * @param repository owner/name
 * @returns
 */
export function imageFor(connection: Pick<ForgejoConnection, "registry">, repository: string): string {
  return `${connection.registry}/${repository}`.toLowerCase();
}

// A Secret's name
const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/**
 * What's wrong with a new connection, before Forgejo is asked.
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
  if (name.trim() === BUILTIN_CONNECTION) {
    return `${BUILTIN_CONNECTION} is the name Cirrus gives the cluster's own Forgejo's connection.`;
  }
  if (!/^https?:\/\/[^\s/]+$/.test(normaliseUrl(url))) {
    return "The Forgejo's address, such as https://codeberg.org, without a path.";
  }
  if (token.trim() === "") {
    return "Paste the access token.";
  }
  return undefined;
}

/**
 * Where on a Forgejo a token is made.
 *
 * @param url
 * @returns
 */
export function tokenPage(url: string): string {
  return `${normaliseUrl(url)}/user/settings/applications`;
}
