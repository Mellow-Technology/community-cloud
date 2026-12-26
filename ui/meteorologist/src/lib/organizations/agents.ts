/**
 * @file
 * An organization's agents: tokens that manage the applications in
 * several of its namespaces over MCP (../mcp/), where a namespace's
 * own agent (../agents/tokens.ts) works in one.
 *
 * Cirrus keeps a namespace for each organization,
 * cirrus-org-<organization>, where the organization's owners, and
 * none of its other people, may write OrganizationAgents. From each,
 * Cirrus makes a ServiceAccount there and binds it to
 * cirrus-webapplications-edit in the namespaces the agent lists, or in
 * all of the organization's when it lists none.
 * operators/cirrus/src/organizations/agents.rs has the reasoning, and
 * agents.test.ts holds the names here to the ones there.
 *
 * Meteorologist does three things with them, all as the signed-in
 * person, so RBAC is what allows or refuses each:
 *
 * - writes the OrganizationAgent, which is all an owner may write;
 * - asks the API server for a token for the ServiceAccount Cirrus
 *   made (a TokenRequest), shown once and kept nowhere;
 * - at /mcp, reads the agent's own status with the agent's token, to
 *   learn where that token works. Only Cirrus writes a status.
 *
 * An owner can't read their Organization, which is the cluster's to
 * change, so what the page needs of it (its title and namespaces)
 * comes from a ConfigMap Cirrus keeps beside the agents.
 */
import { createHash } from "node:crypto";

import { CREATED_BY_ANNOTATION, EXPIRES_ANNOTATION } from "../agents/tokens";
import type { Condition, ConfigMap, ObjectMeta } from "../kube/types";

export const AGENT_PLURAL = "organizationagents";
export const AGENT_KIND = "OrganizationAgent";

// What the namespace Cirrus keeps an organization's agents in starts
// with: organization_namespace in operators/cirrus/src/naming.rs
export const AGENTS_NAMESPACE_PREFIX = "cirrus-org-";

// The ConfigMap there naming the organization and its namespaces, and
// its keys: SCOPE_NAME and the *_KEY constants in agents.rs
export const SCOPE_NAME = "cirrus-organization";
export const ORGANIZATION_KEY = "organization";
export const TITLE_KEY = "title";
export const NAMESPACES_KEY = "namespaces";

// The longest a namespace's name may be, and how much of a hash a
// longer one is cut to make room for, as Cirrus's naming.rs has them
const MAX_NAME = 63;
const HASH_LENGTH = 8;

// What a group for an organization's role is called in the ID token:
// GROUP_START in operators/cirrus/src/organizations/objects.rs
const GROUP_START = "k8s-org-";

// The role whose people look after an organization's agents: MANAGERS
// in agents.rs
export const MANAGER_ROLE = "owner";

/**
 * An OrganizationAgent, as far as Meteorologist reads and writes one.
 */
export interface OrganizationAgent {
  apiVersion?: string;
  kind?: string;
  metadata: ObjectMeta;
  spec: {
    // None, or left out: every namespace the organization has
    namespaces?: string[];
  };
  status?: {
    observedGeneration?: number;
    conditions?: Condition[];
    organization?: string;
    // Not there until Cirrus has made it
    serviceAccount?: string;
    namespaces?: string[];
    refused?: { name: string; message: string }[];
  };
}

/**
 * What an organization's owners can read of it.
 */
export interface OrganizationScope {
  organization: string;
  title?: string;
  // The namespaces an agent can be given
  namespaces: string[];
}

/**
 * The namespace Cirrus keeps an organization's agents in.
 *
 * @param organization
 * @returns
 */
export function agentsNamespace(organization: string): string {
  const name = `${AGENTS_NAMESPACE_PREFIX}${organization}`;
  if (name.length <= MAX_NAME) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, HASH_LENGTH);
  const prefix = name.slice(0, MAX_NAME - HASH_LENGTH - 1).replace(/-+$/, "");
  return `${prefix}-${hash}`;
}

/**
 * Whether a namespace is one Cirrus keeps agents in, going by its
 * name. What's in it decides what a token may do, not this.
 *
 * @param namespace
 * @returns
 */
export function isAgentsNamespace(namespace: string): boolean {
  return namespace.startsWith(AGENTS_NAMESPACE_PREFIX);
}

/**
 * The organizations someone looks after the agents of, from the
 * groups they're in. Only for what links to show: RBAC decides what
 * they may do.
 *
 * @param groups as the ID token names them
 * @returns
 */
export function managedOrganizations(groups: string[]): string[] {
  const suffix = `-${MANAGER_ROLE}`;
  return groups
    .filter((group) => group.startsWith(GROUP_START) && group.endsWith(suffix))
    .map((group) => group.slice(GROUP_START.length, -suffix.length))
    .filter((name) => name !== "")
    .sort((a, b) => a.localeCompare(b));
}

/**
 * A list of names from JSON, or nothing when it isn't one.
 *
 * @param text
 * @returns
 */
function names(text: string | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(text ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((each): each is string => typeof each === "string") : [];
  } catch {
    return [];
  }
}

/**
 * What Cirrus's ConfigMap says of an organization.
 *
 * @param configMap
 * @returns nothing when it isn't there, or names no organization
 */
export function organizationScope(configMap: ConfigMap | undefined): OrganizationScope | undefined {
  const organization = configMap?.data?.[ORGANIZATION_KEY];
  if (!organization) return undefined;
  const title = configMap?.data?.[TITLE_KEY];
  return { organization, ...(title ? { title } : {}), namespaces: names(configMap?.data?.[NAMESPACES_KEY]) };
}

/**
 * An agent as the page lists it.
 */
export interface AgentRow {
  name: string;
  createdAt?: string;
  createdBy?: string;
  tokenExpires?: string;
  // What it asks for: none means every namespace
  listed: string[];
  // Where Cirrus has let it in
  namespaces: string[];
  refused: { name: string; message: string }[];
  // Whether Cirrus has made its ServiceAccount, so a token can be made
  made: boolean;
  // What Cirrus says is wrong with it, if anything
  problem?: string;
}

/**
 * @param agent
 * @returns
 */
export function agentRow(agent: OrganizationAgent): AgentRow {
  const ready = agent.status?.conditions?.find((each) => each.type === "Ready");
  return {
    name: agent.metadata.name,
    createdAt: agent.metadata.creationTimestamp,
    createdBy: agent.metadata.annotations?.[CREATED_BY_ANNOTATION],
    tokenExpires: agent.metadata.annotations?.[EXPIRES_ANNOTATION],
    listed: agent.spec.namespaces ?? [],
    namespaces: agent.status?.namespaces ?? [],
    refused: agent.status?.refused ?? [],
    made: agent.status?.serviceAccount !== undefined,
    ...(ready?.status === "False" && ready.message ? { problem: ready.message } : {}),
  };
}
