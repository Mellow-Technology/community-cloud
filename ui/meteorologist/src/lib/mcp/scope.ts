/**
 * @file
 * Where an agent works, worked out from its ServiceAccount: the part
 * of ./identity.ts that needs no API server client of its own, kept
 * apart so it can be tested without one. That file has the reasoning.
 */
import { isForbidden, type KubeClient } from "../kube/client";
import {
  SCOPE_NAME,
  agentsNamespace,
  isAgentsNamespace,
  organizationScope,
  type OrganizationAgent,
} from "../organizations/agents";
import type { AgentContext } from "./tools";

/**
 * Why a request can't be served, as the status to answer with.
 */
export class Unauthorised extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Where an organization's agent works, from what Cirrus wrote on it.
 *
 * @param agent
 * @returns nothing until Cirrus has looked at it
 */
export function agentScope(
  agent: OrganizationAgent | undefined,
): { organization: string; agent: string; namespaces: string[] } | undefined {
  const organization = agent?.status?.organization;
  if (agent === undefined || !organization || agent.status?.serviceAccount !== agent.metadata.name) {
    return undefined;
  }
  return { organization, agent: agent.metadata.name, namespaces: [...(agent.status?.namespaces ?? [])] };
}

/**
 * The context for a ServiceAccount, read with its own token.
 *
 * @param kube a client acting as the ServiceAccount
 * @param account
 * @param account.namespace
 * @param account.name
 * @param publicUrl
 * @returns
 * @throws Unauthorised for one in an organization's agents' namespace
 *   that isn't an agent Cirrus has made
 */
export async function contextForServiceAccount(
  kube: KubeClient,
  account: { namespace: string; name: string },
  publicUrl: string,
): Promise<AgentContext> {
  if (!isAgentsNamespace(account.namespace)) {
    return { kube, namespace: account.namespace, publicUrl };
  }
  let agent: OrganizationAgent | undefined;
  try {
    agent = await kube.getOrganizationAgent(account.namespace, account.name);
  } catch (error) {
    if (!isForbidden(error)) throw error;
  }
  const scope = agentScope(agent);
  if (scope === undefined) {
    throw new Unauthorised(
      403,
      "This token is for an organization's agent that Cirrus hasn't set up, or that isn't there any more. Make a new one on the organization's Agents page.",
    );
  }
  return { kube, publicUrl, ...scope };
}

/**
 * The context in development, from the address.
 *
 * @param kube
 * @param parameters the address's
 * @param publicUrl
 * @returns
 * @throws Unauthorised when the address doesn't say, or names an
 *   organization or agent that isn't there
 */
export async function contextForDevelopment(
  kube: KubeClient,
  parameters: URLSearchParams,
  publicUrl: string,
): Promise<AgentContext> {
  const namespace = parameters.get("namespace");
  if (namespace) return { kube, namespace, publicUrl };
  const organization = parameters.get("organization");
  if (!organization) {
    throw new Unauthorised(
      403,
      "In development, say which namespace or organization in the address: /mcp?namespace=<name>, or /mcp?organization=<name> with &agent=<name> for one agent's namespaces.",
    );
  }
  const home = agentsNamespace(organization);
  const name = parameters.get("agent");
  if (name) {
    const scope = agentScope(await kube.getOrganizationAgent(home, name));
    if (scope === undefined) {
      throw new Unauthorised(403, `${organization} has no agent called ${name} that Cirrus has set up.`);
    }
    return { kube, publicUrl, ...scope };
  }
  // No agent named: every namespace the organization has
  const scope = organizationScope(await kube.getConfigMap(home, SCOPE_NAME));
  if (scope === undefined) {
    throw new Unauthorised(403, `There's no organization called ${organization} with somewhere for agents.`);
  }
  return { kube, publicUrl, ...scope };
}
