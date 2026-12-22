/**
 * @file
 * A service's description, set out for reading: its prose, the
 * endpoints it names, and any list it holds.
 *
 * A description is one string, written by whoever offers the service,
 * and it tends to run what the service is into how to call it: "Search
 * over the catalogue. POST /query with a JSON body. GET /health says
 * whether it's up." Read as a paragraph, the endpoints are the part
 * someone connecting came for and the hardest part to pick out.
 *
 * So the endpoints are found rather than asked for: a sentence, or a
 * line of a list, that starts with an HTTP method and a path is one.
 * Asking writers for a markup would leave every description already
 * written as it is, and nothing here would know which of them to
 * trust. What isn't an endpoint is left as it was written.
 */

// The methods a sentence may start with to be read as an endpoint.
// Upper case only, as they're written when they're meant as methods:
// "Get in touch with…" isn't one.
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const ENDPOINT = new RegExp(`^(${METHODS.join("|")})\\s+(/\\S*)\\s*(.*)$`, "s");

// What starts a line of a list
const BULLET = /^\s*[-*•]\s+/;

/**
 * An endpoint a description names.
 */
export interface DescribedEndpoint {
  method: string;
  path: string;
  // What the description says of it, if anything: "lists them"
  note: string;
}

/**
 * A description in its parts.
 */
export interface DescribedService {
  // What it is, as written, less the endpoints and the list
  prose: string;
  endpoints: DescribedEndpoint[];
  // The lines of a list that aren't endpoints
  points: string[];
}

/**
 * Reads one sentence or line as an endpoint, if it starts as one.
 *
 * @param text
 * @returns
 */
function endpoint(text: string): DescribedEndpoint | undefined {
  const match = ENDPOINT.exec(text.trim());
  if (!match) return undefined;
  const [, method = "", path = "", rest = ""] = match;
  // A path that ends its sentence takes the full stop with it
  return { method, path: path.replace(/[.,;:]+$/, "") || "/", note: rest.trim().replace(/\.$/, "") };
}

/**
 * Sets a description out: endpoints apart from prose, and a list's
 * lines apart from both.
 *
 * @param description
 * @returns
 */
export function describeService(description: string): DescribedService {
  const prose: string[] = [];
  const endpoints: DescribedEndpoint[] = [];
  const points: string[] = [];

  for (const line of description.split(/\r?\n/)) {
    if (BULLET.test(line)) {
      const point = line.replace(BULLET, "").trim();
      const found = endpoint(point);
      if (found) endpoints.push(found);
      else if (point !== "") points.push(point);
      continue;
    }
    // Sentences end at a full stop followed by a space, so the stops
    // inside a path or a version (/v1.2/items) don't end one
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const found = endpoint(sentence);
      if (found) endpoints.push(found);
      else if (sentence.trim() !== "") prose.push(sentence.trim());
    }
  }

  return { prose: prose.join(" "), endpoints, points };
}
