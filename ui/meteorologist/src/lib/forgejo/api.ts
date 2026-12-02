/**
 * @file
 * The few Forgejo REST calls Meteorologist makes, with a connection's
 * token: checking a token, searching the repositories it can see, and
 * finding a repository's images.
 *
 * Made from the server, never the browser, so the token never leaves
 * the cluster. The cluster's own Forgejo is reached inside the cluster,
 * at the address its package record gives. With fixtures, a pretend
 * Forgejo answers instead.
 */
import "server-only";

import { getKubeMode } from "../config";
import { REPOSITORY_PAGE, type ForgejoRepository } from "./connections";

/**
 * What Meteorologist asks of a Forgejo.
 */
export interface ForgejoApi {
  /**
   * The account the token is for, which checks the token.
   *
   * @returns its login
   */
  whoAmI(): Promise<string>;

  /**
   * Repositories the token can see, most recently updated first,
   * optionally only those matching a search.
   *
   * @param search
   * @returns
   */
  searchRepositories(search?: string): Promise<ForgejoRepository[]>;

  /**
   * The names of an owner's container images matching a repository's
   * name: the image named after it, and any under it, such as
   * shop/web for a bake target.
   *
   * @param owner
   * @param repository the repository's name, without its owner
   * @returns names under the owner, e.g. ["shop", "shop/web"]
   */
  listImages(owner: string, repository: string): Promise<string[]>;

  /**
   * Whether a file is on a branch.
   *
   * @param repository owner/name
   * @param path
   * @param branch
   * @returns
   */
  hasFile(repository: string, path: string, branch: string): Promise<boolean>;

  /**
   * Commit a new file to a branch.
   *
   * @param repository owner/name
   * @param path
   * @param content
   * @param branch
   * @param message
   * @returns the commit
   */
  addFile(repository: string, path: string, content: string, branch: string, message: string): Promise<string>;
}

// Long enough for a slow Forgejo, short enough that a form waiting on
// it doesn't look hung
const TIMEOUT_MS = 10_000;

/**
 * A Forgejo failure, as a sentence.
 *
 * @param status
 * @param body
 * @returns
 */
function describe(status: number, body: string): string {
  if (status === 401) {
    return "Forgejo didn't accept the token. It may have expired or been revoked.";
  }
  if (status === 403) {
    return "Forgejo refused: the token can't read repositories. Give it read:repository and read:user, or more.";
  }
  let message = body.slice(0, 200);
  try {
    message = String((JSON.parse(body) as { message?: unknown }).message ?? message);
  } catch {
    // Not JSON; the text will do
  }
  return `Forgejo answered ${status}: ${message}`;
}

interface RawRepository {
  full_name: string;
  name: string;
  owner: { login: string };
  html_url: string;
  default_branch?: string;
  private: boolean;
}

/**
 * The real API of one Forgejo.
 *
 * @param url where it's reached, without a trailing slash
 * @param token
 * @returns
 */
function realForgejo(url: string, token: string): ForgejoApi {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    try {
      return await fetch(`${url}/api/v1${path}`, {
        ...init,
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
    } catch (error) {
      throw new Error(`${url} couldn't be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const get = async <T>(path: string): Promise<T> => {
    const response = await call(path);
    if (!response.ok) {
      throw new Error(describe(response.status, await response.text()));
    }
    return (await response.json()) as T;
  };
  const repo = (repository: string) => repository.split("/").map(encodeURIComponent).join("/");

  return {
    whoAmI: async () => (await get<{ login: string }>("/user")).login,
    searchRepositories: async (search) => {
      const query = new URLSearchParams({
        limit: String(REPOSITORY_PAGE),
        sort: "updated",
        order: "desc",
      });
      if (search?.trim()) query.set("q", search.trim());
      const found = await get<{ data: RawRepository[] }>(`/repos/search?${query}`);
      return found.data.map((repository) => ({
        fullName: repository.full_name,
        owner: repository.owner.login,
        name: repository.name,
        webUrl: repository.html_url,
        ...(repository.default_branch ? { defaultBranch: repository.default_branch } : {}),
        private: repository.private,
      }));
    },
    listImages: async (owner, repository) => {
      const query = new URLSearchParams({ type: "container", q: repository, limit: "50" });
      const packages = await get<Array<{ name: string }>>(`/packages/${encodeURIComponent(owner)}?${query}`);
      const lower = repository.toLowerCase();
      return [...new Set(packages.map((each) => each.name))]
        .filter((name) => name.toLowerCase() === lower || name.toLowerCase().startsWith(`${lower}/`))
        .toSorted();
    },
    hasFile: async (repository, path, branch) => {
      const response = await call(
        `/repos/${repo(repository)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`,
      );
      if (response.status === 404) return false;
      if (!response.ok) throw new Error(describe(response.status, await response.text()));
      return true;
    },
    addFile: async (repository, path, content, branch, message) => {
      const response = await call(`/repos/${repo(repository)}/contents`, {
        method: "POST",
        body: JSON.stringify({
          branch,
          message,
          files: [{ operation: "create", path, content: Buffer.from(content).toString("base64") }],
        }),
      });
      if (!response.ok) throw new Error(describe(response.status, await response.text()));
      const made = (await response.json()) as { commit?: { sha?: string } };
      return made.commit?.sha ?? "";
    },
  };
}

// The pretend Forgejo's repositories: the namespace's own organization
// on the cluster's Forgejo, as fixtures has it
const FIXTURE_REPOSITORIES: ForgejoRepository[] = [
  {
    fullName: "team-shop/storefront",
    owner: "team-shop",
    name: "storefront",
    webUrl: "https://git.example.org/team-shop/storefront",
    defaultBranch: "main",
    private: true,
  },
  {
    fullName: "team-shop/checkout",
    owner: "team-shop",
    name: "checkout",
    webUrl: "https://git.example.org/team-shop/checkout",
    defaultBranch: "main",
    private: true,
  },
];

// What fixtures' pretend Forgejo has committed, by repository and path
const fixtureFiles = new Set<string>(["team-shop/checkout:.forgejo/workflows/cirrus-build.yaml"]);

const fixtureForgejo: ForgejoApi = {
  hasFile: async (repository, path) => fixtureFiles.has(`${repository}:${path}`),
  addFile: async (repository, path) => {
    fixtureFiles.add(`${repository}:${path}`);
    return "0123456789abcdef0123456789abcdef01234567";
  },
  whoAmI: async () => "cirrus-team-shop",
  searchRepositories: async (search) =>
    FIXTURE_REPOSITORIES.filter(
      (repository) => search === undefined || repository.fullName.toLowerCase().includes(search.trim().toLowerCase()),
    ),
  listImages: async (_owner, repository) =>
    repository === "checkout" ? ["checkout/api", "checkout/worker"] : repository === "storefront" ? ["storefront"] : [],
};

/**
 * The Forgejo a connection reaches.
 *
 * @param url where it's reached: the cluster's own Forgejo's address
 *   inside the cluster, or any other's own
 * @param token
 * @returns
 */
export function forgejoFor(url: string, token: string): ForgejoApi {
  return getKubeMode() === "fixtures" ? fixtureForgejo : realForgejo(url.replace(/\/+$/, ""), token);
}
