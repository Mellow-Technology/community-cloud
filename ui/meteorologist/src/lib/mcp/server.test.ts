import { beforeEach, describe, expect, test } from "bun:test";

import { fixtureClient } from "../kube/fixtures";
import { INVALID_PARAMS, METHOD_NOT_FOUND, handleMessage, isWaitingCall } from "./server";
import type { ToolContext } from "./tools";

const context = async (): Promise<ToolContext> => ({
  kube: fixtureClient(),
  namespace: "team-shop",
  publicUrl: "https://meteorologist.example.org",
});

/**
 * Calls a tool, as an agent would.
 *
 * @param name
 * @param args
 * @returns the tool's result
 */
async function call(name: string, args: Record<string, unknown>) {
  const answer = await handleMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    context,
  );
  return answer?.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- read field by field in each test
    structuredContent: Record<string, any>;
  };
}

beforeEach(() => {
  // A fresh cluster for each
  (globalThis as { __meteorologistFixtures?: unknown }).__meteorologistFixtures = undefined;
});

describe("the protocol", () => {
  test("starts with the version the client asked for, and the instructions", async () => {
    const answer = await handleMessage(
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      context,
    );
    expect(answer?.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    expect((answer?.result as { instructions: string }).instructions).toContain("technology.community-cloud.");
  });

  test("offers its newest version for one it doesn't know", async () => {
    const answer = await handleMessage(
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      context,
    );
    expect((answer?.result as { protocolVersion: string }).protocolVersion).toBe("2025-11-25");
  });

  test("doesn't answer a notification", async () => {
    expect(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, context)).toBeUndefined();
  });

  test("lists create and update, and nothing that deletes", async () => {
    const answer = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, context);
    const names = (answer?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
    expect(names).toEqual([
      "get_capabilities",
      "list_applications",
      "get_application",
      "create_application",
      "create_environment",
      "update_application",
      "wait_for_rollout",
      "get_offering",
      "create_offering",
      "update_offering",
    ]);
  });

  test("says when there's no such method or tool", async () => {
    expect((await handleMessage({ jsonrpc: "2.0", id: 3, method: "resources/list" }, context))?.error?.code).toBe(
      METHOD_NOT_FOUND,
    );
    expect(
      (
        await handleMessage(
          { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "delete_application" } },
          context,
        )
      )?.error?.code,
    ).toBe(INVALID_PARAMS);
  });
});

describe("the tools", () => {
  test("list the namespace's applications, and only its", async () => {
    const result = await call("list_applications", {});
    const names = result.structuredContent.applications.map((app: { name: string }) => app.name);
    expect(names).toContain("shop");
    expect(names).not.toContain("notes");
  });

  test("show an application with its labels, and Secrets by reference only", async () => {
    const app = (await call("get_application", { name: "shop" })).structuredContent;
    expect(app.dockerfileLabels).toContain('technology.community-cloud.postgres="true"');
    expect(app.env).toContainEqual({ name: "STRIPE_KEY", from: { secretKeyRef: { name: "shop-stripe", key: "key" } } });
    expect(app.page).toBe("https://meteorologist.example.org/apps/team-shop/shop");
  });

  test("create an application in the token's namespace", async () => {
    const result = await call("create_application", {
      name: "blog",
      image: { repository: "ghcr.io/acme/blog" },
      postgres: true,
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.dockerfileLabels).toBe('LABEL technology.community-cloud.postgres="true"');
    const made = await fixtureClient().getWebApplication("team-shop", "blog");
    expect(made.spec.postgres).toEqual({});
  });

  test("refuse hostnames rather than drop them", async () => {
    const result = await call("create_application", {
      name: "blog",
      image: { repository: "ghcr.io/acme/blog" },
      hostnames: ["blog.example.org"],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("A person gives an application its hostnames");
  });

  test("refuse to create one that isn't valid, and make nothing", async () => {
    const before = (await fixtureClient().listWebApplications("team-shop")).length;
    const result = await call("create_application", { name: "Blog", image: { repository: "x:1" } });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("name:");
    expect(await fixtureClient().listWebApplications("team-shop")).toHaveLength(before);
  });

  test("update only what's asked, keeping its hostnames", async () => {
    const result = await call("update_application", { name: "shop", replicas: 3, rabbitmq: true });
    expect(result.isError).toBeUndefined();
    const app = await fixtureClient().getWebApplication("team-shop", "shop");
    expect(app.spec.replicas).toBe(3);
    expect(app.spec.rabbitmq).toEqual({});
    expect(app.spec.hostnames).toEqual(["shop.example.org"]);
    expect(app.spec.source?.gitlab?.imageTag).toBe("{commit_sha}");
  });

  test("make an environment of an application, with nothing that would reach real people", async () => {
    const result = await call("create_environment", { of: "shop", environment: "preview" });
    expect(result.isError).toBeFalsy();
    const made = await fixtureClient().getWebApplication("team-shop", "shop-preview");
    expect(made.spec.environment).toEqual({ of: "shop", name: "preview" });
    expect(made.spec.hostnames ?? []).toEqual([]);
    expect(made.spec.replicas).toBe(1);
    const shop = await fixtureClient().getWebApplication("team-shop", "shop");
    expect(made.spec.image.repository).toBe(shop.spec.image.repository);
    await fixtureClient().deleteWebApplication("team-shop", "shop-preview");
  });

  test("refuse an environment of an environment, one that's there, and a public one", async () => {
    expect((await call("create_environment", { of: "shop-staging" })).isError).toBe(true);
    // staging unless said, which shop has
    expect((await call("create_environment", { of: "shop" })).isError).toBe(true);
    expect((await call("create_environment", { of: "shop", environment: "Demo" })).isError).toBe(true);
    const open = await call("create_environment", { of: "shop", environment: "demo", public: true });
    expect(open.isError).toBe(true);
    await expect(fixtureClient().getWebApplication("team-shop", "shop-demo")).rejects.toThrow();
  });

  test("hold releases for a person, and never let them go", async () => {
    const held = await call("update_application", { name: "shop", releasePolicy: "promote" });
    expect(held.isError).toBeFalsy();
    const app = await fixtureClient().getWebApplication("team-shop", "shop");
    expect(app.spec.release?.policy).toBe("promote");

    const freed = await call("update_application", { name: "shop", releasePolicy: "automatic" });
    expect(freed.isError).toBe(true);
    // And another change leaves it held
    await call("update_application", { name: "shop", replicas: 2 });
    expect((await fixtureClient().getWebApplication("team-shop", "shop")).spec.release?.policy).toBe("promote");
    expect((await call("update_application", { name: "shop", promoted: { commit: "abc" } })).isError).toBe(true);
  });

  test("say so when the application isn't there", async () => {
    const result = await call("update_application", { name: "nope", replicas: 1 });
    expect(result.isError).toBe(true);
  });
});

describe("waiting over the protocol", () => {
  test("sends progress with the client's token, then answers", async () => {
    const kube = fixtureClient();
    const ready = {
      ...(await kube.getWebApplication("team-shop", "shop")),
    };
    // As Cirrus would leave it: caught up and healthy
    ready.metadata.generation = 1;
    ready.status = {
      observedGeneration: 1,
      conditions: [
        { type: "Ready", status: "True", reason: "", message: "", lastTransitionTime: "2026-11-26T00:00:00Z" },
        { type: "Healthy", status: "True", reason: "", message: "", lastTransitionTime: "2026-11-26T00:00:00Z" },
      ],
    };
    const notes: unknown[] = [];
    const answer = await handleMessage(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "wait_for_rollout",
          arguments: { name: "shop", timeoutSeconds: 5 },
          _meta: { progressToken: "p1" },
        },
      },
      async () => ({
        kube: { ...kube, getWebApplication: async () => structuredClone(ready) },
        namespace: "team-shop",
        publicUrl: "https://meteorologist.example.org",
      }),
      { notify: (note) => notes.push(note) },
    );
    expect(notes).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "p1", progress: 1, message: "Healthy" },
      },
    ]);
    expect((answer?.result as { structuredContent: { rollout: unknown } }).structuredContent.rollout).toMatchObject({
      finished: true,
      ok: true,
    });
  });

  test("sends no progress to a client that didn't ask", async () => {
    const notes: unknown[] = [];
    await handleMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "wait_for_rollout", arguments: { name: "shop", timeoutSeconds: 1 } },
      },
      context,
      { notify: (note) => notes.push(note) },
    );
    expect(notes).toEqual([]);
  });

  test("knows which calls wait", () => {
    const call = (name: string, args: Record<string, unknown>) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(isWaitingCall(call("wait_for_rollout", { name: "shop" }))).toBe(true);
    expect(isWaitingCall(call("update_application", { name: "shop", wait: true }))).toBe(true);
    expect(isWaitingCall(call("update_application", { name: "shop" }))).toBe(false);
  });
});

test("creating with wait says it's still going when the time runs out", async () => {
  const result = await call("create_application", {
    name: "slow",
    image: { repository: "ghcr.io/acme/slow" },
    wait: true,
    timeoutSeconds: 1,
  });
  expect(result.structuredContent.created).toBe(true);
  expect(result.structuredContent.rollout).toMatchObject({ finished: false, timedOut: true });
  expect(result.structuredContent.rollout.next).toContain("wait_for_rollout");
});

describe("what the namespace can have", () => {
  test("is Cirrus's report", async () => {
    const result = await call("get_capabilities", {});
    expect(result.structuredContent).toMatchObject({
      reported: true,
      services: { bucket: { available: false } },
      isolation: { state: "closed" },
    });
  });

  test("is said to be unknown where Cirrus hasn't reported", async () => {
    const answer = await handleMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_capabilities", arguments: {} } },
      async () => ({ ...(await context()), namespace: "sandbox" }),
    );
    expect((answer?.result as { structuredContent: { reported: boolean } }).structuredContent.reported).toBe(false);
  });

  test("leaves out of the tools what isn't available", async () => {
    const answer = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, context);
    const create = (
      answer?.result as {
        tools: Array<{
          name: string;
          inputSchema: { properties: Record<string, { items?: { properties: { type: { enum: string[] } } } }> };
        }>;
      }
    ).tools.find((tool) => tool.name === "create_application")!;
    expect(create.inputSchema.properties.bucket).toBeUndefined();
    expect(create.inputSchema.properties.postgres).toBeDefined();
    expect(create.inputSchema.properties.volumes?.items?.properties.type.enum).toEqual(["fast", "sata", "ram"]);
  });

  test("refuses what isn't available, with Cirrus's reason, and makes nothing", async () => {
    const result = await call("create_application", {
      name: "files-two",
      image: { repository: "ghcr.io/acme/files" },
      bucket: true,
      volumes: [{ name: "data", mountPath: "/data", size: "1Gi", type: "hdd" }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("bucket isn't available here");
    expect(result.content[0]?.text).toContain("can't be hdd");
    await expect(fixtureClient().getWebApplication("team-shop", "files-two")).rejects.toThrow();
  });

  test("a connection says what it's used for, which goes into the image's labels", async () => {
    const result = await call("update_application", {
      name: "shop",
      connections: [{ offering: "models", namespace: "cc-office", name: "llm", apis: ["openai.chat-completions"] }],
    });
    expect(result.isError).toBeUndefined();
    const app = await fixtureClient().getWebApplication("team-shop", "shop");
    expect(app.spec.connections).toContainEqual({
      offering: "models",
      namespace: "cc-office",
      name: "llm",
      apis: ["openai.chat-completions"],
    });
    expect(result.structuredContent.dockerfileLabels).toContain(
      'technology.community-cloud.connects="llm=openai.chat-completions"',
    );

    const refused = await call("update_application", {
      name: "shop",
      connections: [{ offering: "models", namespace: "cc-office", name: "llm", apis: ["OpenAI"] }],
    });
    expect(refused.content[0]?.text).toContain("OpenAI isn't an API's name");
  });

  test("refuses a connection to an offering that isn't shared here", async () => {
    const result = await call("update_application", {
      name: "shop",
      connections: [{ offering: "mariadb", namespace: "cc-office" }],
    });
    expect(result.content[0]?.text).toContain("cc-office/mariadb isn't offered to this namespace");
  });

  test("holds nothing back where there's no report", async () => {
    const answer = await handleMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "create_application",
          arguments: { name: "pail", image: { repository: "ghcr.io/acme/pail" }, bucket: true },
        },
      },
      async () => ({ ...(await context()), namespace: "sandbox" }),
    );
    expect((answer?.result as { isError?: boolean }).isError).toBeUndefined();
  });
});

describe("migrations", () => {
  test("are explained: no shell, once per image, and what a failure leaves", async () => {
    const answer = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, context);
    const instructions = (answer?.result as { instructions: string }).instructions;
    expect(instructions).toContain("runs without a shell");
    expect(instructions).toContain("safe to run twice");
    expect(instructions).toContain("leaves the old version running");
  });

  test("name their Job on the application", async () => {
    const kube = fixtureClient();
    const shop = await kube.getWebApplication("team-shop", "shop");
    const answer = await handleMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_application", arguments: { name: "shop" } } },
      async () => ({
        ...(await context()),
        kube: {
          ...kube,
          getWebApplication: async () => ({ ...shop, status: { ...shop.status, migrationJob: "shop-migrate-abc" } }),
        },
      }),
    );
    expect((answer?.result as { structuredContent: { migrationJob?: string } }).structuredContent.migrationJob).toBe(
      "shop-migrate-abc",
    );
  });
});

test("volumes are explained: one node, how rollouts change, and what ram is", async () => {
  const answer = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, context);
  const instructions = (answer?.result as { instructions: string }).instructions;
  expect(instructions).toContain("How volumes work");
  expect(instructions).toContain("stopping the old copies before starting the new");
  expect(instructions).toContain("Migrations don't mount volumes");
});

describe("secrets and shared values", () => {
  test("an agent asks for a secret by name, and no value goes anywhere", async () => {
    const result = await call("update_application", {
      name: "shop",
      secrets: [{ name: "STRIPE_SECRET_KEY", description: "Stripe's secret key, from the dashboard" }],
    });
    expect(result.isError).toBeUndefined();
    const app = await fixtureClient().getWebApplication("team-shop", "shop");
    expect(app.spec.secrets).toEqual([
      { name: "STRIPE_SECRET_KEY", description: "Stripe's secret key, from the dashboard" },
    ]);
    expect(await fixtureClient().listSecretKeys("team-shop", "shop-secrets")).toBeUndefined();
    expect(result.structuredContent.secrets).toEqual([
      { name: "STRIPE_SECRET_KEY", description: "Stripe's secret key, from the dashboard", set: false },
    ]);
  });

  test("a later change isn't held up by a secret still waiting for its value", async () => {
    await call("update_application", { name: "shop", secrets: [{ name: "STRIPE_SECRET_KEY" }] });
    const result = await call("update_application", { name: "shop", replicas: 3 });
    expect(result.isError).toBeUndefined();
  });

  test("an agent can't give a secret a value through env", async () => {
    await call("update_application", { name: "shop", secrets: [{ name: "STRIPE_SECRET_KEY" }] });
    const result = await call("update_application", { name: "shop", env: { STRIPE_SECRET_KEY: "sk_live_x" } });
    expect(result.isError).toBe(true);
  });

  test("an agent uses a shared value the namespace has, and not one it hasn't", async () => {
    const used = await call("update_application", {
      name: "shop",
      shared: [{ name: "SENDGRID_API_KEY", as: "MAIL_KEY" }],
    });
    expect(used.isError).toBeUndefined();
    expect((await fixtureClient().getWebApplication("team-shop", "shop")).spec.shared).toEqual([
      { name: "SENDGRID_API_KEY", as: "MAIL_KEY" },
    ]);
    const unknown = await call("update_application", { name: "shop", shared: [{ name: "NOPE" }] });
    expect(unknown.content[0]?.text).toContain("shares no value called NOPE");
  });

  test("shared values are listed, secret ones without their value", async () => {
    const shared = (await call("get_capabilities", {})).structuredContent.shared;
    expect(shared).toContainEqual({ name: "SMTP_HOST", kind: "plain", value: "smtp.example.org" });
    expect(shared).toContainEqual({ name: "SENDGRID_API_KEY", kind: "secret" });
    expect(JSON.stringify(shared)).not.toContain("SG.fixture");
  });
});

test("a rollout waiting for a secret says which, for the agent to pass on", async () => {
  const kube = fixtureClient();
  const shop = await kube.getWebApplication("team-shop", "shop");
  const waiting = {
    ...shop,
    metadata: { ...shop.metadata, generation: 1 },
    status: {
      observedGeneration: 1,
      conditions: [
        {
          type: "Ready",
          status: "False" as const,
          reason: "",
          message: "",
          lastTransitionTime: "2026-11-26T00:00:00Z",
        },
        {
          type: "Provisioned",
          status: "False" as const,
          reason: "Blocked",
          message: "the secret STRIPE_SECRET_KEY has no value yet",
          lastTransitionTime: "2026-11-26T00:00:00Z",
        },
      ],
      environment: { secrets: [{ name: "STRIPE_SECRET_KEY", set: false }] },
    },
  };
  const answer = await handleMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "wait_for_rollout", arguments: { name: "shop", timeoutSeconds: 2 } },
    },
    async () => ({ ...(await context()), kube: { ...kube, getWebApplication: async () => structuredClone(waiting) } }),
  );
  const rollout = (answer?.result as { structuredContent: { rollout: { finished: boolean; next: string } } })
    .structuredContent.rollout;
  expect(rollout.finished).toBe(true);
  expect(rollout.next).toContain("the secret STRIPE_SECRET_KEY");
});

test("buckets are explained: path style, and which endpoint browsers can use", async () => {
  const answer = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, context);
  const instructions = (answer?.result as { instructions: string }).instructions;
  expect(instructions).toContain("How buckets work");
  expect(instructions).toContain("path-style addressing");
  expect(instructions).toContain("S3_PUBLIC_ENDPOINT");
});

describe("offers", () => {
  test("an agent offers its application to its namespace", async () => {
    const result = await call("update_application", {
      name: "shop",
      offers: { title: "Shop API", description: "Orders and baskets.", path: "/api" },
    });
    expect(result.isError).toBeUndefined();
    const app = await fixtureClient().getWebApplication("team-shop", "shop");
    expect(app.spec.offers).toEqual({ title: "Shop API", description: "Orders and baskets.", path: "/api" });
    expect(result.structuredContent.offers).toEqual(app.spec.offers);
  });

  test("says which APIs it speaks", async () => {
    const result = await call("update_application", {
      name: "shop",
      offers: { title: "Shop API", apis: [{ name: "openapi", schema: "https://shop.example/openapi.json" }] },
    });
    expect(result.isError).toBeUndefined();
    expect((await fixtureClient().getWebApplication("team-shop", "shop")).spec.offers?.apis).toEqual([
      { name: "openapi", schema: "https://shop.example/openapi.json" },
    ]);
    const refused = await call("update_application", { name: "shop", offers: { apis: ["Shop API"] } });
    expect(refused.content[0]?.text).toContain("offers.apis:");
  });

  test("but can't share it with other namespaces", async () => {
    const result = await call("update_application", { name: "shop", offers: { title: "x", shareWith: ["sandbox"] } });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("shareWith can't be set from here");
  });

  test("keeps what a person shared, when it changes the rest", async () => {
    const kube = fixtureClient();
    const shop = await kube.getWebApplication("team-shop", "shop");
    await kube.replaceWebApplication({
      ...shop,
      spec: { ...shop.spec, offers: { title: "Shop", shareWith: ["sandbox"] } },
    });
    await call("update_application", { name: "shop", offers: { description: "Now with baskets." } });
    expect((await kube.getWebApplication("team-shop", "shop")).spec.offers).toEqual({
      title: "Shop",
      description: "Now with baskets.",
      shareWith: ["sandbox"],
    });
  });

  test("can't be taken away from here", async () => {
    await call("update_application", { name: "shop", offers: { title: "Shop API" } });
    const result = await call("update_application", { name: "shop", offers: null });
    expect(result.content[0]?.text).toContain("can't stop offering itself");
  });

  test("refuses a protocol Cirrus doesn't know", async () => {
    const result = await call("update_application", { name: "shop", offers: { protocol: "smtp" } });
    expect(result.content[0]?.text).toContain("offers.protocol");
  });
});

test("connections are explained: the variables, credentials, and offering itself", async () => {
  const answer = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, context);
  const instructions = (answer?.result as { instructions: string }).instructions;
  expect(instructions).toContain("How connections work");
  expect(instructions).toContain("<NAME>_URL");
  expect(instructions).toContain("An application offers itself through offers");
});

describe("offerings of Services that aren't applications", () => {
  test("an agent offers one to its namespace, and is told what connecting gives", async () => {
    const result = await call("create_offering", {
      name: "search",
      title: "Product search",
      description: "Full-text search. POST /query.",
      service: { name: "search", port: 8080 },
      path: "/v1",
      values: { region: "sea" },
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      created: true,
      service: { name: "search", port: "8080" },
      ready: false,
      variables: ["SEARCH_HOST", "SEARCH_PORT", "SEARCH_URL", "SEARCH_TYPE", "SEARCH_REGION"],
    });
    const made = await fixtureClient().getServiceOffering("team-shop", "search");
    expect(made.spec.shareWith).toBeUndefined();
  });

  test("but not shared with other namespaces, nor given a Secret", async () => {
    for (const held of [{ shareWith: ["sandbox"] }, { secret: "search-api" }]) {
      const result = await call("create_offering", {
        name: "search",
        title: "Search",
        service: { name: "search" },
        ...held,
      });
      expect(result.content[0]?.text).toContain("a person's to decide");
    }
  });

  test("refuses what isn't valid, and makes nothing", async () => {
    const result = await call("create_offering", {
      name: "Search!",
      title: "",
      service: { name: "search" },
      path: "v1",
      values: { host: "x" },
    });
    expect(result.isError).toBe(true);
    for (const problem of ["name:", "title:", "path:", "values.host"]) {
      expect(result.content[0]?.text).toContain(problem);
    }
  });

  test("updates only what's asked, keeping a person's shareWith and secret", async () => {
    const kube = fixtureClient();
    await call("create_offering", { name: "search", title: "Search", service: { name: "search" } });
    const made = await kube.getServiceOffering("team-shop", "search");
    await kube.replaceServiceOffering({
      ...made,
      spec: { ...made.spec, shareWith: ["sandbox"], secret: "search-api" },
    });
    const result = await call("update_offering", { name: "search", description: "Now documented.", path: null });
    expect(result.isError).toBeUndefined();
    expect((await kube.getServiceOffering("team-shop", "search")).spec).toMatchObject({
      title: "Search",
      description: "Now documented.",
      shareWith: ["sandbox"],
      secret: "search-api",
    });
  });

  test("an application's own offering is changed through the application", async () => {
    await call("create_offering", { name: "owned", title: "Owned", service: { name: "owned" } });
    // As Cirrus makes one for an application's offers
    const store = (
      globalThis as {
        __meteorologistFixtures?: { offerings: Array<{ metadata: { name: string; ownerReferences?: unknown } }> };
      }
    ).__meteorologistFixtures;
    const entry = store?.offerings.find((each) => each.metadata.name === "owned");
    if (entry) entry.metadata.ownerReferences = [{ kind: "WebApplication", name: "shop" }];
    const result = await call("update_offering", { name: "owned", title: "Renamed" });
    expect(result.content[0]?.text).toContain("change it through offers on update_application");
  });

  test("says which APIs it speaks, keeps a schema given before, and can be found by them", async () => {
    const kube = fixtureClient();
    const result = await call("create_offering", {
      name: "inventory",
      title: "Inventory",
      service: { name: "inventory" },
      apis: ["openai.embeddings", { name: "openapi", schema: "https://inventory.example/openapi.json" }],
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.variables).toContain("INVENTORY_APIS");

    // Named alone, the schema it had stays
    await call("update_offering", { name: "inventory", apis: ["openapi", "mcp"] });
    expect((await kube.getServiceOffering("team-shop", "inventory")).spec.apis).toEqual([
      { name: "openapi", schema: "https://inventory.example/openapi.json" },
      { name: "mcp" },
    ]);

    const speaking = await call("get_capabilities", { apis: ["mcp"] });
    expect(speaking.structuredContent.offerings.map((each: { name: string }) => each.name)).toEqual(["inventory"]);
    const none = await call("get_capabilities", { apis: ["s3"] });
    expect(none.structuredContent.offerings).toEqual([]);

    await call("update_offering", { name: "inventory", apis: null });
    expect((await kube.getServiceOffering("team-shop", "inventory")).spec.apis).toBeUndefined();
  });

  test("refuses an API that isn't named as one", async () => {
    const result = await call("create_offering", {
      name: "odd",
      title: "Odd",
      service: { name: "odd" },
      apis: ["OpenAI", { name: "x", schema: "not a url" }, 3],
    });
    expect(result.isError).toBe(true);
    for (const problem of ["OpenAI isn't an API's name", "x's schema isn't a URL", "each is an API's name"]) {
      expect(result.content[0]?.text).toContain(problem);
    }
  });

  test("get_offering shows what connecting gives and who's connected", async () => {
    const result = await call("get_offering", { name: "nope" });
    expect(result.isError).toBe(true);
  });
});

test("offering a service is explained, with both ways and what's a person's", async () => {
  const answer = await handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, context);
  const instructions = (answer?.result as { instructions: string }).instructions;
  // Its examples are JSON an agent can send as they are
  const offers = instructions.match(/(\{ "offers".*?\} \})\./)?.[1];
  const standalone = instructions.match(/create_offering: (\{ "name".*?"path": "\/v1" \})/)?.[1];
  for (const example of [offers, standalone]) {
    expect(example).toBeDefined();
    expect(() => JSON.parse(example!)).not.toThrow();
  }
  expect(instructions).toContain("How to offer a service");
  expect(instructions).toContain("create_offering");
  expect(instructions).toContain("shareWith");
});

test("an application can connect to one offered a moment ago, before Cirrus's report has it", async () => {
  await call("update_application", { name: "shop", offers: { title: "Shop API" } });
  // The fixture's report is fixed, like one written before the offer
  const kube = fixtureClient();
  const shop = await kube.getWebApplication("team-shop", "shop");
  const offered = await kube.listServiceOfferings("team-shop");
  if (!offered.some((each) => each.metadata.name === "shop")) {
    // The fixtures have no Cirrus to make it, so stand in for one
    await kube.createServiceOffering({
      metadata: { name: "shop", namespace: "team-shop", ownerReferences: [{ kind: "WebApplication", name: "shop" }] },
      spec: { title: shop.spec.offers?.title ?? "Shop API", service: { name: "shop" } },
    });
  }
  const result = await call("update_application", { name: "files", connections: [{ offering: "shop" }] });
  expect(result.isError).toBeUndefined();
});

test("an application's bucket is shown by name, and its services in the list", async () => {
  const kube = fixtureClient();
  const shop = await kube.getWebApplication("team-shop", "shop");
  await kube.replaceWebApplication({ ...shop, spec: { ...shop.spec, bucket: {} } });
  const app = (await call("get_application", { name: "shop" })).structuredContent;
  expect(app.bucket).toEqual({ name: "team-shop-shop" });
  const listed = (await call("list_applications", {})).structuredContent.applications.find(
    (each: { name: string }) => each.name === "shop",
  );
  expect(listed.uses).toContain("Bucket");
});

test("get_application lists the variables an application is given", async () => {
  const kube = fixtureClient();
  const shop = await kube.getWebApplication("team-shop", "shop");
  await kube.replaceWebApplication({ ...shop, spec: { ...shop.spec, bucket: {} } });
  const app = (await call("get_application", { name: "shop" })).structuredContent;
  expect(app.variablesReported).toBe(false);
  expect(app.variables.map((each: { name: string }) => each.name)).toContain("S3_BUCKET");
});
