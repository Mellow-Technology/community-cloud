/**
 * @file
 * GitLab's refusals, as sentences that say what to change.
 *
 * GitLab answers 403 for three different mistakes: a classic token
 * without the scope, a fine-grained token without the permission, and
 * a token whose user isn't allowed. Each is put right somewhere else,
 * so one sentence for all three sends people to the wrong place. The
 * body says which it was, and for a fine-grained token it names the
 * permission it wanted.
 *
 * Listing projects gets its own wording. That request names no project
 * or group, so on a fine-grained token it's allowed by "Project: Read"
 * under User, and the same permission under "Group and project"
 * doesn't cover it. GitLab's message only says "Project: Read", which
 * reads as though the token already has it.
 *
 * Cirrus does the same for its own calls, in forge/gitlab.rs.
 */

// How much of a body that isn't JSON is worth showing
const BODY_SHOWN = 200;

/**
 * What a refused request was for, which decides the advice.
 */
export type GitLabAsk = "listing projects" | "reading a project";

interface Said {
  code?: string;
  text: string;
}

/**
 * What GitLab said, from either shape of its error bodies: an
 * OAuth-style error with a description, or a message.
 *
 * @param body
 * @returns
 */
function gitLabSays(body: string): Said {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown; error_description?: unknown };
    if (typeof parsed.error === "string") {
      return {
        code: parsed.error,
        text: typeof parsed.error_description === "string" ? parsed.error_description : parsed.error,
      };
    }
    if (parsed.message !== undefined) {
      return { text: typeof parsed.message === "string" ? parsed.message : JSON.stringify(parsed.message) };
    }
  } catch {
    // Not JSON; the text will do
  }
  return { text: body.slice(0, BODY_SHOWN) };
}

/**
 * The permissions a fine-grained token was missing, as GitLab lists
 * them in square brackets at the end of its description.
 *
 * @param text
 * @returns
 */
function missingPermissions(text: string): string | undefined {
  return /\[([^\]]+)\]/.exec(text)?.[1]?.trim();
}

/**
 * A GitLab failure, as a sentence.
 *
 * @param status
 * @param body
 * @param ask what the request was for
 * @returns
 */
export function describeGitLabFailure(status: number, body: string, ask: GitLabAsk): string {
  const said = gitLabSays(body);
  if (status === 401) {
    return "GitLab didn't accept the token. It may have expired or been revoked.";
  }
  if (status === 403 && said.code === "insufficient_granular_scope") {
    const missing = missingPermissions(said.text) ?? "Project: Read";
    return ask === "listing projects"
      ? `GitLab refused: this fine-grained token can't list projects. Add ${missing} under User. The same permission under Group and project doesn't cover listing.`
      : `GitLab refused: this fine-grained token is missing ${missing}, under Group and project, for this project or its group.`;
  }
  if (status === 403 && said.code === "insufficient_scope") {
    return "GitLab refused: the token's scope doesn't allow it. Give it the api scope. read_api is enough here, but Cirrus can't keep its webhook with it.";
  }
  if (status === 403) {
    return `GitLab refused, though the token's scope allows it: its user isn't allowed. Make the user a Maintainer of the projects it's for. GitLab said: ${said.text}`;
  }
  return `GitLab answered ${status}: ${said.text}`;
}
