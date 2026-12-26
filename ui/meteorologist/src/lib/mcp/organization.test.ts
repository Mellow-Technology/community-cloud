import { beforeEach, describe, expect, test } from "bun:test";

import { fixtureClient, limitedToNamespaces } from "../kube/fixtures";
import { readCapabilities } from "./capabilities";
import { INSTRUCTIONS } from "./instructions";
import { INVALID_PARAMS, handleMessage, isWaitingCall } from "./server";
import { TOOLS, listTools, type AgentContext, type OrganizationContext, type ToolContext } from "./tools";

// An agent of acme's, let in to both of its namespaces, and one let
// in to one of them
const everywhere = (): OrganizationContext => ({
  kube: fixtureClient(),
  organization: "acme",
  title: "Acme Ltd",
  agent: "claude",
  namespaces: ["agency", "team-shop"],
  publicUrl: "https://meteorologist.example.org",
});
const staging = (): OrganizationContext => ({ ...everywhere(), agent: "staging-bot", namespaces: ["agency"] });
const namespaced = (): ToolContext => ({
  kube: fixtureClient(),
  namespace: "team-shop",
  publicUrl: "https://meteorologist.example.org",
});

interface Result {
  isError?: boolean;
  content: Array<{ text: string }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- read field by field in each test
  structuredContent: Record<string, any>;
}

/**
 * Calls a tool, as an agent would.
 *
 * @param context
 * @param name
 * @param args
 * @returns the tool's result
 */
async function call(context: AgentContext, name: string, args: Record<string, unknown>): Promise<Result> {
  const answer = await handleMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    async () => context,
  );
  return answer?.result as Result;
}

/**
 * The tools a client is shown.
 *
 * @param context
 * @returns
 */
async function listed(context: AgentContext) {
  const answer = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, async () => context);
  return (
    answer?.result as {
      tools: Array<{
        name: string;
        inputSchema: { properties: Record<string, { enum?: string[] }>; required?: string[] };
      }>;
    }
  ).tools;
}

// What each tool is called with to get past its own checks, so what's
// refused is the namespace
const ARGUMENTS: Record<string, Record<string, unknown>> = {
  get_capabilities: {},
  list_applications: {},
  get_application: { name: "shop" },
  create_application: { name: "blog", image: { repository: "ghcr.io/acme/blog" } },
  create_environment: { of: "shop" },
  update_application: { name: "shop", replicas: 7 },
  wait_for_rollout: { name: "shop", timeoutSeconds: 1 },
  get_offering: { name: "models" },
  create_offering: { name: "search", title: "Search", service: { name: "search" } },
  update_offering: { name: "models", title: "Models" },
};

/**
 * @param tool
 * @returns
 */
function argumentsFor(tool: string): Record<string, unknown> {
  return ARGUMENTS[tool] ?? {};
}

beforeEach(() => {
  // A fresh cluster for each
  (globalThis as { __meteorologistFixtures?: unknown }).__meteorologistFixtures = undefined;
});

describe("a namespace's agent", () => {
  test("is shown exactly the tools it was before organizations had agents", async () => {
    const context = namespaced();
    const capabilities = await readCapabilities(context.kube, context.namespace);
    const tools = await listed(context);
    // The same list the one-argument call gives, which is all there was
    expect(JSON.stringify(tools)).toBe(JSON.stringify(listTools(capabilities)));
    expect(tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties)).not.toContain("namespace");
      expect(tool.inputSchema.required ?? []).not.toContain("namespace");
    }
    // Untouched where nothing is trimmed: the schema objects themselves
    for (const tool of listTools(undefined)) {
      const own = TOOLS.find((each) => each.name === tool.name);
      if (tool.name !== "create_application" && tool.name !== "update_application") {
        expect(tool.inputSchema).toBe(own?.inputSchema as typeof tool.inputSchema);
      }
    }
  });

  test("has no get_organization, and gets the instructions it always did", async () => {
    const answer = await handleMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_organization" } },
      async () => namespaced(),
    );
    expect(answer?.error?.code).toBe(INVALID_PARAMS);
    const hello = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, async () =>
      namespaced(),
    );
    expect((hello?.result as { instructions: string }).instructions).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS).toStartWith(
      "Community Cloud web applications in one Kubernetes namespace, the one this token belongs to. Cirrus deploys",
    );
  });

  test("never takes a namespace: one given is refused as any unknown field is, or ignored", async () => {
    const context = namespaced();
    const made = await call(context, "create_application", { ...ARGUMENTS.create_application, namespace: "agency" });
    expect(made.isError).toBe(true);
    expect(made.content[0]?.text).toContain("namespace can't be set from here");
    const apps = (await call(context, "list_applications", { namespace: "sandbox" })).structuredContent;
    expect(apps.namespace).toBe("team-shop");
    expect(await context.kube.listWebApplications("agency")).toEqual([]);
  });
});

describe("an organization's agent", () => {
  test("is told it works across namespaces, and which", async () => {
    const hello = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, async () =>
      everywhere(),
    );
    const { instructions } = hello?.result as { instructions: string };
    expect(instructions).toContain("an agent of the organization Acme Ltd (acme)");
    expect(instructions).toContain("agency, team-shop");
    expect(instructions).toContain("Every tool takes a namespace argument");
    expect(instructions).not.toContain("the one this token belongs to");
    // The rest is what every agent is told
    expect(instructions).toContain("technology.community-cloud.");
  });

  test("is shown every tool with a namespace that has to be one of its own", async () => {
    const tools = await listed(staging());
    expect(tools.map((tool) => tool.name)).toEqual(["get_organization", ...TOOLS.map((tool) => tool.name)]);
    for (const tool of tools.filter((each) => each.name !== "get_organization")) {
      expect(tool.inputSchema.properties.namespace?.enum).toEqual(["agency"]);
      expect(tool.inputSchema.required ?? []).toEqual(
        tool.name === "list_applications" ? [] : expect.arrayContaining(["namespace"]),
      );
    }
    const wider = await listed(everywhere());
    expect(wider[1]?.inputSchema.properties.namespace?.enum).toEqual(["agency", "team-shop"]);
    // What each needed before, it still needs
    const create = wider.find((tool) => tool.name === "create_application");
    expect(create?.inputSchema.required).toEqual(["namespace", "name", "image"]);
  });

  test("is shown every field of create and update, whatever a namespace can have", async () => {
    // agency's Cirrus reports no buckets; a namespace's agent there
    // isn't shown the field
    const agency = { ...namespaced(), namespace: "agency" };
    const narrow = (await listed(agency)).find((tool) => tool.name === "create_application");
    const wide = (await listed(staging())).find((tool) => tool.name === "create_application");
    const all = Object.keys(TOOLS.find((tool) => tool.name === "create_application")?.inputSchema.properties ?? {});
    expect(Object.keys(wide?.inputSchema.properties ?? {})).toEqual(["namespace", ...all]);
    expect(Object.keys(narrow?.inputSchema.properties ?? {}).length).toBeLessThanOrEqual(all.length);
  });

  test("with no namespaces yet is shown one that can't be chosen, and told", async () => {
    const none = { ...everywhere(), namespaces: [] };
    const tools = await listed(none);
    expect(tools[1]?.inputSchema.properties.namespace?.enum).toBeUndefined();
    const organization = (await call(none, "get_organization", {})).structuredContent;
    expect(organization.namespaces).toEqual([]);
    expect(organization.note).toContain("isn't let in to any namespace yet");
    expect((await call(none, "get_application", { namespace: "team-shop", name: "shop" })).isError).toBe(true);
  });

  test("can ask which namespaces it has", async () => {
    const organization = (await call(staging(), "get_organization", {})).structuredContent;
    expect(organization).toEqual({
      organization: "acme",
      title: "Acme Ltd",
      agent: "staging-bot",
      namespaces: [{ name: "agency", page: "https://meteorologist.example.org/namespaces/agency" }],
    });
  });

  for (const tool of TOOLS.filter((each) => each.name !== "list_applications")) {
    test(`${tool.name} has to be told the namespace`, async () => {
      const result = await call(everywhere(), tool.name, argumentsFor(tool.name));
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("Say which namespace");
      expect(result.content[0]?.text).toContain("agency, team-shop");
    });
  }

  for (const tool of TOOLS) {
    test(`${tool.name} is refused a namespace that isn't the token's`, async () => {
      // One of another organization's, one of this organization's the
      // agent isn't given, and the agents' own
      for (const [context, namespace] of [
        [everywhere(), "sandbox"],
        [staging(), "team-shop"],
        [everywhere(), "cirrus-org-acme"],
        [everywhere(), "kube-system"],
      ] as const) {
        const result = await call(context, tool.name, { ...argumentsFor(tool.name), namespace });
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain(`${namespace} isn't a namespace this token works in`);
      }
      // And nothing was made or changed anywhere
      const kube = fixtureClient();
      expect((await kube.listWebApplications("sandbox")).map((app) => app.metadata.name)).toEqual(["notes"]);
      expect((await kube.getWebApplication("team-shop", "shop")).spec.replicas).not.toBe(7);
    });
  }

  test("every tool is covered above", () => {
    expect(Object.keys(ARGUMENTS).sort()).toEqual(TOOLS.map((tool) => tool.name).sort());
  });

  test("lists one namespace's applications when told which", async () => {
    const apps = (await call(everywhere(), "list_applications", { namespace: "team-shop" })).structuredContent;
    expect(apps.namespace).toBe("team-shop");
    expect(apps.applications.map((app: { name: string }) => app.name)).toContain("shop");
  });

  test("lists every namespace's applications when not, each with its namespace", async () => {
    const context = everywhere();
    await call(context, "create_application", {
      namespace: "agency",
      name: "site",
      image: { repository: "ghcr.io/acme/site" },
    });
    const apps = (await call(context, "list_applications", {})).structuredContent;
    expect(apps.organization).toBe("acme");
    expect(apps.namespaces).toEqual(["agency", "team-shop"]);
    const found = apps.applications.map((app: { namespace: string; name: string }) => `${app.namespace}/${app.name}`);
    expect(found).toContain("agency/site");
    expect(found).toContain("team-shop/shop");
    // Never another organization's, or anyone's outside it
    expect(found.some((each: string) => each.startsWith("sandbox/"))).toBe(false);
    expect(apps.unread).toBeUndefined();

    // An agent for some of them lists only those
    const fewer = (await call(staging(), "list_applications", {})).structuredContent;
    expect(fewer.applications.map((app: { namespace: string }) => app.namespace)).toEqual(["agency"]);
  });

  test("says which namespace couldn't be listed, and lists the rest", async () => {
    // As when the scope says more than RBAC allows: the API server
    // refuses the namespace, whatever the tools were told
    const context = { ...everywhere(), kube: limitedToNamespaces(fixtureClient(), ["team-shop"]) };
    const apps = (await call(context, "list_applications", {})).structuredContent;
    expect(apps.applications.every((app: { namespace: string }) => app.namespace === "team-shop")).toBe(true);
    expect(apps.unread).toEqual([{ namespace: "agency", message: expect.stringContaining("permission") }]);
    // And a call there is the API server's to refuse
    const read = await call(context, "get_application", { namespace: "agency", name: "site" });
    expect(read.isError).toBe(true);
    expect(read.content[0]?.text).toContain("permission");
  });

  test("works in the namespace it names, and no other", async () => {
    const context = everywhere();
    const made = await call(context, "create_application", {
      namespace: "agency",
      name: "site",
      image: { repository: "ghcr.io/acme/site" },
      postgres: true,
    });
    expect(made.isError).toBeUndefined();
    expect(made.structuredContent.page).toBe("https://meteorologist.example.org/apps/agency/site");
    const kube = fixtureClient();
    expect((await kube.getWebApplication("agency", "site")).spec.postgres).toBeDefined();
    expect((await kube.listWebApplications("team-shop")).map((app) => app.metadata.name)).not.toContain("site");

    const read = (await call(context, "get_application", { namespace: "agency", name: "site" })).structuredContent;
    expect(read.name).toBe("site");
    // The same name elsewhere is another application, or none
    expect((await call(context, "get_application", { namespace: "team-shop", name: "site" })).isError).toBe(true);

    const updated = await call(context, "update_application", { namespace: "agency", name: "site", replicas: 3 });
    expect(updated.structuredContent.replicas).toBe(3);
  });

  test("gets a namespace's own capabilities, and is held to them when it creates", async () => {
    const context = everywhere();
    const shop = (await call(context, "get_capabilities", { namespace: "team-shop" })).structuredContent;
    const agency = (await call(context, "get_capabilities", { namespace: "agency" })).structuredContent;
    expect(shop.namespace).toBe("team-shop");
    expect(agency.namespace).toBe("agency");

    // What a namespace can't have is refused there when asked for,
    // though the schema showed it
    const unavailable = (["postgres", "rabbitmq", "bucket"] as const).find(
      (service) => agency.reported && !agency.services[service].available,
    );
    if (unavailable !== undefined) {
      const refused = await call(context, "create_application", {
        namespace: "agency",
        name: "site",
        image: { repository: "ghcr.io/acme/site" },
        [unavailable]: true,
      });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toContain(`${unavailable} isn't available here`);
    }
  });

  test("makes an environment and an offering in the namespace it names", async () => {
    const context = everywhere();
    const environment = await call(context, "create_environment", {
      namespace: "team-shop",
      of: "shop",
      environment: "preview",
    });
    expect(environment.isError).toBeUndefined();
    expect(environment.structuredContent.name).toBe("shop-preview");
    const offering = await call(context, "create_offering", { ...ARGUMENTS.create_offering, namespace: "agency" });
    expect(offering.isError).toBeUndefined();
    expect((await call(context, "get_offering", { namespace: "agency", name: "search" })).structuredContent.name).toBe(
      "search",
    );
    expect((await call(context, "get_offering", { namespace: "team-shop", name: "search" })).isError).toBe(true);
  });

  test("waits for a rollout in the namespace it names", async () => {
    const context = everywhere();
    const waited = await call(context, "wait_for_rollout", { namespace: "team-shop", name: "shop", timeoutSeconds: 1 });
    expect(waited.isError).toBeUndefined();
    expect(waited.structuredContent.rollout).toBeDefined();
    expect(waited.structuredContent.page).toContain("/apps/team-shop/shop");
    // And a call that waits is still answered as a stream
    const message = (name: string, args: Record<string, unknown>) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(isWaitingCall(message("wait_for_rollout", { namespace: "team-shop", name: "shop" }))).toBe(true);
    expect(isWaitingCall(message("update_application", { namespace: "agency", name: "site", wait: true }))).toBe(true);
    expect(isWaitingCall(message("update_application", { namespace: "agency", name: "site" }))).toBe(false);
  });

  test("can wait as it creates, in the namespace it names", async () => {
    const made = await call(everywhere(), "create_application", {
      namespace: "agency",
      name: "site",
      image: { repository: "ghcr.io/acme/site" },
      wait: true,
      timeoutSeconds: 1,
    });
    expect(made.isError).toBeUndefined();
    expect(made.structuredContent.rollout).toBeDefined();
    expect(made.structuredContent.page).toContain("/apps/agency/site");
  });
});
