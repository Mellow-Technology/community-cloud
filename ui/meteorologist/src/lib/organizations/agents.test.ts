import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { AGENT_LABEL, AGENT_ROLE, CREATED_BY_ANNOTATION, EXPIRES_ANNOTATION } from "../agents/tokens";
import {
  AGENTS_NAMESPACE_PREFIX,
  MANAGER_ROLE,
  NAMESPACES_KEY,
  ORGANIZATION_KEY,
  SCOPE_NAME,
  TITLE_KEY,
  agentRow,
  agentsNamespace,
  isAgentsNamespace,
  managedOrganizations,
  organizationScope,
  type OrganizationAgent,
} from "./agents";

const cirrus = (file: string) =>
  readFileSync(new URL(`../../../../../operators/cirrus/src/${file}`, import.meta.url), "utf8");

describe("what Cirrus and Meteorologist have to agree on", () => {
  const source = cirrus("organizations/agents.rs");
  const constant = (name: string) => source.match(new RegExp(`const ${name}: &str = "([^"]*)"`))?.[1];

  test("the names Cirrus writes are the ones read here", () => {
    expect(constant("SCOPE_NAME")).toBe(SCOPE_NAME);
    expect(constant("ORGANIZATION_KEY")).toBe(ORGANIZATION_KEY);
    expect(constant("TITLE_KEY")).toBe(TITLE_KEY);
    expect(constant("NAMESPACES_KEY")).toBe(NAMESPACES_KEY);
    expect(constant("AGENT_LABEL")).toBe(AGENT_LABEL);
  });

  test("an organization's agent is bound to what a namespace's own is", () => {
    expect(constant("AGENT_ROLE")).toBe(AGENT_ROLE);
  });

  test("the agents' namespace is named the way Cirrus names it", () => {
    expect(cirrus("naming.rs")).toContain(`format!("${AGENTS_NAMESPACE_PREFIX}{organization}")`);
    expect(agentsNamespace("acme")).toBe("cirrus-org-acme");
    // The same name Cirrus's own test expects of one too long to fit
    const long = agentsNamespace("a".repeat(63));
    expect(long).toBe(`cirrus-org-${"a".repeat(43)}-65e2602d`);
    expect(cirrus("naming.rs")).toContain('"cirrus-org-{}-65e2602d"');
  });

  test("owners are who Cirrus lets in beside the agents", () => {
    expect(source).toContain("pub const MANAGERS: [Role; 1] = [Role::Owner];");
    expect(MANAGER_ROLE).toBe("owner");
    expect(cirrus("organizations/objects.rs")).toContain('pub const GROUP_START: &str = "k8s-org-";');
  });
});

test("the organizations someone owns come from their groups, and only the owners' groups", () => {
  expect(
    managedOrganizations([
      "k8s-org-globex-owner",
      "k8s-org-acme-owner",
      "k8s-org-initech-member",
      "k8s-org-initech-admin",
      "k8s-admins",
      "owner",
    ]),
  ).toEqual(["acme", "globex"]);
  expect(managedOrganizations([])).toEqual([]);
});

test("a namespace is taken for an organization's agents by its name", () => {
  expect(isAgentsNamespace("cirrus-org-acme")).toBe(true);
  expect(isAgentsNamespace("team-shop")).toBe(false);
  expect(isAgentsNamespace("cirrus-builds-team-shop")).toBe(false);
});

test("what an owner reads of their organization is what Cirrus wrote", () => {
  expect(
    organizationScope({
      metadata: { name: SCOPE_NAME, namespace: "cirrus-org-acme" },
      data: { organization: "acme", title: "Acme Ltd", namespaces: '["agency","team-shop"]' },
    }),
  ).toEqual({ organization: "acme", title: "Acme Ltd", namespaces: ["agency", "team-shop"] });
  // Nothing made of one that isn't there, or can't be read
  expect(organizationScope(undefined)).toBeUndefined();
  expect(organizationScope({ metadata: { name: SCOPE_NAME }, data: { namespaces: "[]" } })).toBeUndefined();
  expect(
    organizationScope({ metadata: { name: SCOPE_NAME }, data: { organization: "acme", namespaces: "not json" } }),
  ).toEqual({ organization: "acme", namespaces: [] });
});

describe("an agent, as the page lists it", () => {
  const agent: OrganizationAgent = {
    metadata: {
      name: "claude",
      namespace: "cirrus-org-acme",
      creationTimestamp: "2026-12-01T09:00:00Z",
      annotations: { [CREATED_BY_ANNOTATION]: "ana@acme.example", [EXPIRES_ANNOTATION]: "2027-03-01T09:00:00Z" },
    },
    spec: { namespaces: ["agency", "elsewhere"] },
  };

  test("can't have a token until Cirrus has made its ServiceAccount", () => {
    expect(agentRow(agent)).toMatchObject({
      name: "claude",
      made: false,
      namespaces: [],
      listed: ["agency", "elsewhere"],
    });
  });

  test("works where Cirrus says, which may be less than it asks for", () => {
    const row = agentRow({
      ...agent,
      status: {
        organization: "acme",
        serviceAccount: "claude",
        namespaces: ["agency"],
        refused: [{ name: "elsewhere", message: "it isn't one of the organization's" }],
        conditions: [
          { type: "Ready", status: "False", reason: "NamespacesRefused", message: "not let in to elsewhere" },
        ],
      },
    });
    expect(row).toMatchObject({
      made: true,
      namespaces: ["agency"],
      refused: [{ name: "elsewhere" }],
      problem: "not let in to elsewhere",
      createdBy: "ana@acme.example",
      tokenExpires: "2027-03-01T09:00:00Z",
    });
  });
});
