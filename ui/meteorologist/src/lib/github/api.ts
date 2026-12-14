/**
 * @file
 * The few GitHub REST calls Meteorologist makes, with a connection's
 * token: checking a token, finding the repositories it can see, and
 * committing the build workflow.
 *
 * Made from the server, never the browser, so the token never leaves
 * the cluster. With fixtures, a pretend GitHub answers instead.
 */
import "server-only";

import { getKubeMode } from "../config";
import { REPOSITORY_PAGE, apiUrl, type GitHubRepository } from "./connections";

/**
 * What Meteorologist asks of a GitHub.
 */
export interface GitHubApi {
  /**
   * The account the token is for, which checks the token.
   *
   * @returns its login
   */
  whoAmI(): Promise<string>;

  /**
   * Repositories the token can see, most recently pushed to first,
   * optionally only those matching a search.
   *
   * @param search part of a name, or a whole owner/name
   * @returns
   */
  searchRepositories(search?: string): Promise<GitHubRepository[]>;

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

// Long enough for a slow answer, short enough that a form waiting on
// it doesn't look hung
const TIMEOUT_MS = 10_000;

// The version of the REST API these calls were written against, the
// same as Cirrus asks for
const API_VERSION = "2022-11-28";

// GitHub's largest page. The token's repositories are listed, newest
// first, and searched here: GitHub's own search needs to be told whose
// repositories to look through, which a token doesn't say.
const LISTED = 100;

/**
 * A GitHub failure, as a sentence.
 *
 * @param status
 * @param body
 * @param limited whether GitHub's headers say it's a rate limit
 * @returns
 */
function describe(status: number, body: string, limited: boolean): string {
  if (status === 401) {
    return "GitHub didn't accept the token. It may have expired or been revoked.";
  }
  let message = body.slice(0, 200);
  try {
    message = String((JSON.parse(body) as { message?: unknown }).message ?? message);
  } catch {
    // Not JSON; the text will do
  }
  if ((status === 403 || status === 429) && limited) {
    return `GitHub is limiting how often this token may ask. Try again in a few minutes. (${message})`;
  }
  if (status === 403) {
    return `GitHub refused: the token's permissions don't allow it, or its organization hasn't approved the token. (${message})`;
  }
  return `GitHub answered ${status}: ${message}`;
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
 * A repository as the pages see it.
 *
 * @param repository
 * @returns
 */
function toRepository(repository: RawRepository): GitHubRepository {
  return {
    fullName: repository.full_name,
    owner: repository.owner.login,
    name: repository.name,
    webUrl: repository.html_url,
    ...(repository.default_branch ? { defaultBranch: repository.default_branch } : {}),
    private: repository.private,
  };
}

/**
 * The repositories matching a search, among those listed: any whose
 * owner/name has the search in it.
 *
 * @param repositories
 * @param search
 * @returns
 */
export function matching(repositories: GitHubRepository[], search: string | undefined): GitHubRepository[] {
  const wanted = search?.trim().toLowerCase() ?? "";
  return repositories
    .filter((repository) => wanted === "" || repository.fullName.toLowerCase().includes(wanted))
    .slice(0, REPOSITORY_PAGE);
}

// owner/name, as GitHub allows them
const FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The real API of one GitHub.
 *
 * @param api where its REST API is, without a trailing slash
 * @param token
 * @returns
 */
function realGitHub(api: string, token: string): GitHubApi {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    try {
      return await fetch(`${api}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": "meteorologist",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
    } catch (error) {
      throw new Error(`${api} couldn't be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const failure = async (response: Response): Promise<Error> =>
    new Error(
      describe(
        response.status,
        await response.text(),
        response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"),
      ),
    );
  const get = async <T>(path: string): Promise<T> => {
    const response = await call(path);
    if (!response.ok) throw await failure(response);
    return (await response.json()) as T;
  };
  const repo = (repository: string) => repository.split("/").map(encodeURIComponent).join("/");
  const file = (repository: string, path: string) =>
    `/repos/${repo(repository)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;

  return {
    whoAmI: async () => (await get<{ login: string }>("/user")).login,
    searchRepositories: async (search) => {
      const listed = (await get<RawRepository[]>(`/user/repos?sort=pushed&direction=desc&per_page=${LISTED}`)).map(
        toRepository,
      );
      const found = matching(listed, search);
      // One named in full is asked for by name, so a repository beyond
      // the newest hundred, or one the token only reaches as a member
      // of the public, can still be chosen
      const named = search?.trim() ?? "";
      if (FULL_NAME.test(named) && !found.some((each) => each.fullName.toLowerCase() === named.toLowerCase())) {
        const response = await call(`/repos/${repo(named)}`);
        if (response.ok) return [toRepository((await response.json()) as RawRepository), ...found];
        if (response.status !== 404) throw await failure(response);
      }
      return found;
    },
    hasFile: async (repository, path, branch) => {
      const response = await call(`${file(repository, path)}?ref=${encodeURIComponent(branch)}`);
      if (response.status === 404) return false;
      if (!response.ok) throw await failure(response);
      return true;
    },
    addFile: async (repository, path, content, branch, message) => {
      const response = await call(file(repository, path), {
        method: "PUT",
        body: JSON.stringify({ branch, message, content: Buffer.from(content).toString("base64") }),
      });
      // How GitHub answers a token that may write code but not
      // workflows, or can't write at all
      if (response.status === 404 || response.status === 403) {
        const said = await failure(response);
        throw new Error(
          `GitHub wouldn't take the file. A workflow needs more than other files do: a fine-grained token needs Contents and Workflows (read and write), a classic one the repo and workflow scopes. (${said.message})`,
        );
      }
      if (!response.ok) throw await failure(response);
      const made = (await response.json()) as { commit?: { sha?: string } };
      return made.commit?.sha ?? "";
    },
  };
}

// The pretend GitHub's repositories
const FIXTURE_REPOSITORIES: GitHubRepository[] = [
  {
    fullName: "acme-shop/storefront",
    owner: "acme-shop",
    name: "storefront",
    webUrl: "https://github.com/acme-shop/storefront",
    defaultBranch: "main",
    private: true,
  },
  {
    fullName: "acme-shop/Checkout",
    owner: "acme-shop",
    name: "Checkout",
    webUrl: "https://github.com/acme-shop/Checkout",
    defaultBranch: "trunk",
    private: false,
  },
];

// What fixtures' pretend GitHub has committed, by repository and path
const fixtureFiles = new Set<string>();

const fixtureGitHub: GitHubApi = {
  whoAmI: async () => "octocat",
  searchRepositories: async (search) => matching(FIXTURE_REPOSITORIES, search),
  hasFile: async (repository, path) => fixtureFiles.has(`${repository}:${path}`),
  addFile: async (repository, path) => {
    fixtureFiles.add(`${repository}:${path}`);
    return "0123456789abcdef0123456789abcdef01234567";
  },
};

/**
 * The GitHub a connection reaches.
 *
 * @param url the address people use for it, such as https://github.com
 * @param token
 * @returns
 */
export function gitHubFor(url: string, token: string): GitHubApi {
  return getKubeMode() === "fixtures" ? fixtureGitHub : realGitHub(apiUrl(url), token);
}
