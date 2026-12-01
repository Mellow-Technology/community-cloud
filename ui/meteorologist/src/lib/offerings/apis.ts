/**
 * @file
 * The well-known APIs a ServiceOffering can say it speaks, in its
 * apis, so whatever's choosing what to connect to can find one by what
 * it does rather than by its name: S3, OpenAI's chat completions, and
 * so on.
 *
 * They're names, not checked against anything. These are the ones
 * worth matching on, described for people and agents; an offering may
 * name others, with a schema URL for one of its own. Mirrors Cirrus's
 * KNOWN_APIS (operators/cirrus/src/offerings/mod.rs), and the two
 * change together.
 */

/**
 * An API an offering speaks, as its spec has it.
 */
export interface ApiSpec {
  name: string;
  // Where it's described, for one that isn't well known: an OpenAPI
  // document or a JSON Schema, by URL
  schema?: string;
}

export interface KnownApi {
  name: string;
  title: string;
  description: string;
}

export const KNOWN_APIS: readonly KnownApi[] = [
  { name: "s3", title: "S3", description: "Amazon S3's object storage API, path-style" },
  {
    name: "openai.chat-completions",
    title: "OpenAI chat completions",
    description: "OpenAI's chat completions, POST /chat/completions",
  },
  { name: "openai.responses", title: "OpenAI responses", description: "OpenAI's responses, POST /responses" },
  { name: "openai.embeddings", title: "OpenAI embeddings", description: "OpenAI's embeddings, POST /embeddings" },
  {
    name: "rerank",
    title: "Reranking",
    description: "Reranking documents by relevance to a query, POST /rerank, as Jina and Cohere have it",
  },
  { name: "openapi", title: "OpenAPI", description: "An HTTP API described by an OpenAPI document, at schema" },
  { name: "mcp", title: "MCP", description: "A Model Context Protocol server, over streamable HTTP" },
];

// Lower case, dotted, each part a DNS label: Cirrus's CRD has the same
const API_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/**
 * What's wrong with an API's name, or nothing.
 *
 * @param name
 * @returns
 */
export function apiNameProblem(name: string): string | undefined {
  return name.length > 63 || !API_NAME.test(name)
    ? `${name} isn't an API's name: lower case, with dots between the parts, such as openai.chat-completions.`
    : undefined;
}

/**
 * What's wrong with an API as given, its name or its schema, or
 * nothing.
 *
 * @param api
 * @returns
 */
export function apiProblem(api: ApiSpec): string | undefined {
  const problem = apiNameProblem(api.name);
  if (problem !== undefined) return problem;
  if (api.schema === undefined) return undefined;
  try {
    const url = new URL(api.schema);
    if (url.protocol === "https:" || url.protocol === "http:") return undefined;
  } catch {
    // Not a URL at all
  }
  return `${api.name}'s schema isn't a URL: where an OpenAPI document or JSON Schema describing it is, such as https://example.com/openapi.json.`;
}

/**
 * The APIs as they're written: names trimmed, blank ones and blank
 * schemas left out, and each name once, the first kept.
 *
 * @param apis
 * @returns
 */
export function tidyApis(apis: readonly ApiSpec[]): ApiSpec[] {
  const tidy: ApiSpec[] = [];
  for (const api of apis) {
    const name = api.name.trim();
    if (name === "" || tidy.some((each) => each.name === name)) continue;
    const schema = api.schema?.trim();
    tidy.push(schema ? { name, schema } : { name });
  }
  return tidy;
}

/**
 * The APIs an agent gave, each a name or { name, schema }, or what's
 * wrong with them.
 *
 * @param given
 * @param field what the problems call it, such as offers.apis
 * @returns
 */
export function apisFromArgument(given: unknown, field: string): { apis: ApiSpec[]; problems: string[] } {
  if (!Array.isArray(given)) {
    return { apis: [], problems: [`${field}: a list of API names, or of { name, schema }.`] };
  }
  const problems: string[] = [];
  const apis: ApiSpec[] = [];
  for (const each of given as unknown[]) {
    const api: ApiSpec | undefined =
      typeof each === "string"
        ? { name: each }
        : typeof each === "object" && each !== null && typeof (each as ApiSpec).name === "string"
          ? {
              name: (each as ApiSpec).name,
              ...(typeof (each as ApiSpec).schema === "string" ? { schema: (each as ApiSpec).schema } : {}),
            }
          : undefined;
    if (api === undefined) {
      problems.push(`${field}: each is an API's name, or { name, schema }.`);
      continue;
    }
    apis.push(api);
  }
  const tidy = tidyApis(apis);
  problems.push(...tidy.map(apiProblem).flatMap((problem) => (problem ? [`${field}: ${problem}`] : [])));
  return { apis: tidy, problems };
}

/**
 * The names of the APIs, each once, in the order given.
 *
 * @param apis
 * @returns
 */
export function apiNames(apis: readonly ApiSpec[] | undefined): string[] {
  return [...new Set((apis ?? []).map((api) => api.name.trim()).filter((name) => name !== ""))];
}

/**
 * A well-known API's title, or its name for one that isn't.
 *
 * @param name
 * @returns
 */
export function apiTitle(name: string): string {
  return KNOWN_APIS.find((api) => api.name === name)?.title ?? name;
}

/**
 * Whether something speaking `apis` speaks every one of `wanted`.
 *
 * @param apis the names it speaks
 * @param wanted
 * @returns
 */
export function speaksAll(apis: readonly string[], wanted: readonly string[]): boolean {
  return wanted.every((name) => apis.includes(name));
}

/**
 * The APIs a list of names gives, keeping the schema each already had.
 *
 * @param names
 * @param before the APIs as they were
 * @returns
 */
export function apisFromNames(names: readonly string[], before: readonly ApiSpec[] | undefined): ApiSpec[] {
  return [...new Set(names)].map((name) => before?.find((api) => api.name === name) ?? { name });
}
