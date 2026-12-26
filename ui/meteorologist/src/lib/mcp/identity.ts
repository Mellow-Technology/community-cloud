/**
 * @file
 * Who an MCP request is from, and so where it works.
 *
 * An agent's token is a ServiceAccount's, and it's handed to the API
 * server as it came, the way a person's ID token is: Meteorologist
 * acts as the agent and RBAC decides what it may do. Where it works
 * comes from what the API server says the token is, not from anything
 * the request claims. A person's token is refused, since it belongs to
 * no one namespace.
 *
 * There are two kinds of agent:
 *
 * - **A namespace's** (../agents/tokens.ts): its ServiceAccount is in
 *   the namespace it works in, and that's the whole of it.
 * - **An organization's** (../organizations/agents.ts): its
 *   ServiceAccount is in the namespace Cirrus keeps for the
 *   organization's agents, cirrus-org-<organization>, beside an
 *   OrganizationAgent of the same name. That object's status, which
 *   only Cirrus writes, names the organization and the namespaces the
 *   agent is let in to, and it's read with the agent's own token.
 *
 * Which kind a token is goes by its namespace's name, and nothing
 * rests on that being right. Nobody but Cirrus and a cluster admin can
 * put a ServiceAccount in a cirrus-org- namespace: an Organization
 * can't ask for one, nobody is given a role to make one there, and its
 * owners may write OrganizationAgents but not ServiceAccounts or a
 * status. If one were forged all the same, with a status listing
 * namespaces that aren't the token's, the tools would offer them and
 * the API server would refuse each call, since every call is made with
 * the token and Meteorologist has no access of its own to lend. The
 * list decides what's offered; RBAC decides what's allowed.
 *
 * A token in such a namespace that has no agent to read is refused
 * outright rather than treated as a namespace's: there's nothing in
 * that namespace for it to manage.
 *
 * In the development modes there's no token to read: the scope comes
 * from the address instead (/mcp?namespace=team-shop, or
 * /mcp?organization=acme, with &agent=<name> for one agent's
 * namespaces), and the client is the one the pages get.
 */
import { bearerToken, serviceAccountOf } from "../agents/tokens";
import { getKubeMode, getPublicUrl } from "../config";
import { apiServerClientForDevKubeconfig, apiServerClientForToken } from "../kube/apiServer";
import { KubeError } from "../kube/client";
import { fixtureClient } from "../kube/fixtures";
import { Unauthorised, contextForDevelopment, contextForServiceAccount } from "./scope";
import type { AgentContext } from "./tools";

export { Unauthorised } from "./scope";

/**
 * The client for a request, and where it works.
 *
 * @param request
 * @returns
 * @throws Unauthorised when there's no token, the API server doesn't
 *   accept it, or it isn't an agent's
 */
export async function contextFor(request: Request): Promise<AgentContext> {
  const publicUrl = getPublicUrl();
  const mode = getKubeMode();
  if (mode !== "user") {
    const kube = mode === "fixtures" ? fixtureClient() : apiServerClientForDevKubeconfig();
    return contextForDevelopment(kube, new URL(request.url).searchParams, publicUrl);
  }

  const token = bearerToken(request.headers.get("authorization"));
  if (token === undefined) {
    throw new Unauthorised(
      401,
      "Send an agent token, from a namespace's Agents tab or an organization's Agents page, as a bearer token.",
    );
  }
  const kube = apiServerClientForToken(token);
  let username: string;
  try {
    ({ username } = await kube.whoAmI());
  } catch (error) {
    if (error instanceof KubeError && error.status === 401) {
      throw new Unauthorised(401, "The token wasn't accepted. It may have expired or been revoked.");
    }
    throw error;
  }
  const account = serviceAccountOf(username);
  if (account === undefined) {
    throw new Unauthorised(
      403,
      "Only an agent token, made on a namespace's Agents tab or an organization's Agents page, can be used here.",
    );
  }
  return contextForServiceAccount(kube, account, publicUrl);
}
