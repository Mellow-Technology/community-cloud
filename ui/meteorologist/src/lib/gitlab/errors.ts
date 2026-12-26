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
 * A 429 is different again: nothing is wrong with the token, and the
 * headers say when GitLab will take requests from it again. Saying
 * that time is the whole of the advice.
 *
 * Cirrus does the same for its own calls, in forge/gitlab.rs, and
 * waits out a limit for every application using the token
 * (forge/pace.rs). Requests from here are made because someone asked,
 * so they are only told when to ask again.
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
 * What GitLab's headers say about a rate limit.
 */
export interface GitLabLimit {
  /** When requests are taken again, in milliseconds since the epoch. */
  resetsAt?: number;
  /** Which of GitLab's throttles counted the request. */
  name?: string;
}

/**
 * Reads when a limit resets. `Retry-After` (seconds) comes only with a
 * refusal and is about it; `RateLimit-Reset` (a Unix time) is about
 * the most restrictive throttle, which may be another. GitLab sends
 * neither for some limits, the Projects API's among them.
 *
 * @param headers
 * @param now
 * @returns
 */
export function gitLabLimit(headers: Headers, now: number = Date.now()): GitLabLimit {
  const whole = (name: string): number | undefined => {
    const value = headers.get(name)?.trim();
    return value && /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const retryAfter = whole("retry-after");
  const reset = whole("ratelimit-reset");
  const resetsAt = retryAfter !== undefined ? now + retryAfter * 1000 : reset !== undefined ? reset * 1000 : undefined;
  return { resetsAt, name: headers.get("ratelimit-name")?.trim() || undefined };
}

/**
 * A time for a sentence: to the minute, rounded up, in UTC, with the
 * date when it isn't today.
 *
 * @param at
 * @param now
 * @returns
 */
function clock(at: number, now: number): string {
  const rounded = new Date(Math.ceil(at / 60_000) * 60_000).toISOString();
  const time = `${rounded.slice(11, 16)} UTC`;
  return rounded.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? time : `${rounded.slice(0, 10)} ${time}`;
}

/**
 * A GitLab failure, as a sentence.
 *
 * @param status
 * @param body
 * @param ask what the request was for
 * @param limit what the headers said about a rate limit
 * @param now
 * @returns
 */
export function describeGitLabFailure(
  status: number,
  body: string,
  ask: GitLabAsk,
  limit: GitLabLimit = {},
  now: number = Date.now(),
): string {
  const said = gitLabSays(body);
  if (status === 429) {
    const throttle = limit.name ? ` (${limit.name})` : "";
    if (limit.resetsAt === undefined || limit.resetsAt <= now) {
      return `GitLab is limiting requests made with this token${throttle} and didn't say until when. Try again in a few minutes.`;
    }
    const minutes = Math.ceil((limit.resetsAt - now) / 60_000);
    const wait = minutes === 1 ? "about a minute" : `about ${minutes} minutes`;
    return `GitLab is limiting requests made with this token${throttle} until ${clock(limit.resetsAt, now)}, ${wait} from now. Try again then.`;
  }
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
