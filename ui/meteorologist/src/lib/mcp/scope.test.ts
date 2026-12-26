import { beforeEach, describe, expect, test } from "bun:test";

import { KubeError, type KubeClient } from "../kube/client";
import { fixtureClient } from "../kube/fixtures";
import type { OrganizationAgent } from "../organizations/agents";
import { Unauthorised, agentScope, contextForDevelopment, contextForServiceAccount } from "./scope";
import { isOrganization } from "./tools";

const PUBLIC_URL = "https://meteorologist.example.org";

/**
 * An agent as Cirrus leaves one it has set up.
 *
 * @param name
 * @param namespaces where it's let in
 * @returns
 */
function settled(name: string, namespaces: string[]): OrganizationAgent {
  return {
    metadata: { name, namespace: "cirrus-org-acme" },
    spec: {},
    status: { organization: "acme", serviceAccount: name, namespaces },
  };
}

/**
 * A client acting as a token, which reads what that token may: the
 * agents given, and nothing else.
 *
 * @param agents by namespace/name; a KubeError is thrown
 * @returns the client, and what it was asked for
 */
function tokenClient(agents: Record<string, OrganizationAgent | KubeError>) {
  const asked: string[] = [];
  const kube = {
    getOrganizationAgent: async (namespace: string, name: string) => {
      asked.push(`${namespace}/${name}`);
      const found = agents[`${namespace}/${name}`];
      if (found instanceof KubeError) throw found;
      return found;
    },
  } as unknown as KubeClient;
  return { kube, asked };
}

const forbidden = new KubeError(403, "organizationagents is forbidden", "Forbidden");

/**
 * Why a ServiceAccount's token is refused.
 *
 * @param kube
 * @param account
 * @param account.namespace
 * @param account.name
 * @returns
 */
async function refusal(kube: KubeClient, account: { namespace: string; name: string }): Promise<Unauthorised> {
  try {
    await contextForServiceAccount(kube, account, PUBLIC_URL);
  } catch (error) {
    if (error instanceof Unauthorised) return error;
    throw error;
  }
  throw new Error("it was let in");
}

describe("a namespace's agent", () => {
  test("works in its ServiceAccount's namespace, with nothing read to find out", async () => {
    const { kube, asked } = tokenClient({});
    const context = await contextForServiceAccount(kube, { namespace: "team-shop", name: "deploy-bot" }, PUBLIC_URL);
    expect(context).toEqual({ kube, namespace: "team-shop", publicUrl: PUBLIC_URL });
    expect(isOrganization(context)).toBe(false);
    expect(asked).toEqual([]);
  });

  test("isn't made an organization's by anything in its own namespace", async () => {
    // Someone with a namespace can write what they like there, an
    // OrganizationAgent with a status included if they've been given
    // the means: it's never read for a ServiceAccount outside a
    // cirrus-org- namespace
    const { kube, asked } = tokenClient({ "team-shop/deploy-bot": settled("deploy-bot", ["team-shop", "sandbox"]) });
    const context = await contextForServiceAccount(kube, { namespace: "team-shop", name: "deploy-bot" }, PUBLIC_URL);
    expect(context).toMatchObject({ namespace: "team-shop" });
    expect(asked).toEqual([]);
  });
});

describe("an organization's agent", () => {
  test("works where Cirrus says that agent does, read with its own token", async () => {
    const { kube, asked } = tokenClient({
      "cirrus-org-acme/claude": settled("claude", ["agency", "team-shop"]),
      "cirrus-org-acme/staging-bot": settled("staging-bot", ["agency"]),
    });
    const context = await contextForServiceAccount(
      kube,
      { namespace: "cirrus-org-acme", name: "staging-bot" },
      PUBLIC_URL,
    );
    expect(context).toEqual({
      kube,
      publicUrl: PUBLIC_URL,
      organization: "acme",
      agent: "staging-bot",
      namespaces: ["agency"],
    });
    // Its own, and not another agent's wider one
    expect(asked).toEqual(["cirrus-org-acme/staging-bot"]);
  });

  test("with nowhere to work yet is still an organization's, with no namespaces", async () => {
    const { kube } = tokenClient({ "cirrus-org-acme/claude": settled("claude", []) });
    const context = await contextForServiceAccount(kube, { namespace: "cirrus-org-acme", name: "claude" }, PUBLIC_URL);
    expect(context).toMatchObject({ organization: "acme", namespaces: [] });
  });

  test("is refused when there's no agent of its name: the namespace's default ServiceAccount, say", async () => {
    const { kube } = tokenClient({ "cirrus-org-acme/claude": settled("claude", ["agency"]) });
    const error = await refusal(kube, { namespace: "cirrus-org-acme", name: "default" });
    expect(error.status).toBe(403);
    expect(error.message).toContain("Cirrus hasn't set up");
  });

  test("is refused when it may not read its agent, and never falls back to a namespace", async () => {
    const { kube } = tokenClient({ "cirrus-org-acme/claude": forbidden });
    expect((await refusal(kube, { namespace: "cirrus-org-acme", name: "claude" })).status).toBe(403);
  });

  test("is refused until Cirrus has written its status", async () => {
    const unsettled: OrganizationAgent = { metadata: { name: "claude", namespace: "cirrus-org-acme" }, spec: {} };
    const { kube } = tokenClient({ "cirrus-org-acme/claude": unsettled });
    expect((await refusal(kube, { namespace: "cirrus-org-acme", name: "claude" })).status).toBe(403);
  });

  test("goes by the status, never by what the agent asks for", () => {
    // The spec is its owners' to write. Only what Cirrus let it in to
    // counts, and only once Cirrus has made the ServiceAccount
    const asking: OrganizationAgent = {
      metadata: { name: "claude", namespace: "cirrus-org-acme" },
      spec: { namespaces: ["agency", "kube-system", "sandbox"] },
      status: { organization: "acme", serviceAccount: "claude", namespaces: ["agency"] },
    };
    expect(agentScope(asking)?.namespaces).toEqual(["agency"]);
    expect(agentScope({ ...asking, status: { organization: "acme", namespaces: ["agency"] } })).toBeUndefined();
    expect(agentScope({ ...asking, status: { serviceAccount: "claude", namespaces: ["agency"] } })).toBeUndefined();
    // A status naming some other ServiceAccount isn't this agent's
    expect(
      agentScope({ ...asking, status: { organization: "acme", serviceAccount: "other", namespaces: ["agency"] } }),
    ).toBeUndefined();
    expect(agentScope(undefined)).toBeUndefined();
  });

  test("passes on a failure that isn't a refusal, so it isn't mistaken for one", async () => {
    const { kube } = tokenClient({ "cirrus-org-acme/claude": new KubeError(0, "connection refused") });
    expect(
      contextForServiceAccount(kube, { namespace: "cirrus-org-acme", name: "claude" }, PUBLIC_URL),
    ).rejects.toBeInstanceOf(KubeError);
  });
});

describe("in development, from the address", () => {
  beforeEach(() => {
    (globalThis as { __meteorologistFixtures?: unknown }).__meteorologistFixtures = undefined;
  });
  const at = (query: string) => contextForDevelopment(fixtureClient(), new URLSearchParams(query), PUBLIC_URL);

  test("a namespace, as before", async () => {
    expect(await at("?namespace=team-shop")).toMatchObject({ namespace: "team-shop" });
  });

  test("an organization: every namespace it has", async () => {
    const context = await at("?organization=acme");
    expect(context).toMatchObject({ organization: "acme", title: "Acme Ltd", namespaces: ["agency", "team-shop"] });
  });

  test("one of its agents: that agent's namespaces", async () => {
    expect(await at("?organization=acme&agent=staging-bot")).toMatchObject({
      organization: "acme",
      agent: "staging-bot",
      namespaces: ["agency"],
    });
    expect(await at("?organization=acme&agent=claude")).toMatchObject({ namespaces: ["agency", "team-shop"] });
  });

  test("an agent Cirrus let in to less than it asks for gets what it was let in to", async () => {
    await fixtureClient().setOrganizationAgentNamespaces("cirrus-org-acme", "staging-bot", ["agency", "sandbox"]);
    expect(await at("?organization=acme&agent=staging-bot")).toMatchObject({ namespaces: ["agency"] });
  });

  test("nothing, an organization that isn't there, or an agent that isn't: refused", async () => {
    for (const query of ["", "?organization=nobody", "?organization=acme&agent=nobody"]) {
      expect(at(query)).rejects.toBeInstanceOf(Unauthorised);
    }
  });
});
