/**
 * @file
 * Set up a Nebula network through the
 * [Defined Networking API](https://docs.defined.net/api/defined-networking-api/).
 *
 * This is the once-per-cluster half: find the network, make sure the
 * roles exist on it, and keep the cluster's tag. Enrolling a node is
 * the other half and lives in Nebula.ts, which reuses the lookups here
 * and puts each node under the tag.
 *
 * The cluster's tag (network.nebula.clusterTag, "community-cloud:cluster"
 * by default) carries the Nebula settings every node of the cluster
 * needs and other hosts on the network don't. For now that's two allow
 * lists, which keep the mesh off the cluster's own addresses:
 *
 * - lighthouse.local_allow_list: a node never advertises its Cilium,
 *   pod or Docker interfaces, or anything in the pod and Service
 *   ranges, as somewhere to reach it.
 * - lighthouse.remote_allow_list: a node never tries a peer at an
 *   address in those ranges, whoever advertised it.
 *
 * Without them a node can advertise its cilium_host address (in the
 * pod range), and a peer that tries it sends Nebula's traffic through
 * Cilium, whose traffic between nodes runs over Nebula: the tunnel
 * carries itself, and the link between those two nodes dies (CC-62).
 * Kept on a tag rather than the whole network, so laptops and other
 * machines on the same network aren't given the cluster's rules.
 *
 * The tag also carries the cluster's firewall: inbound rules every node
 * has, whatever role it was enrolled under. The cluster's nodes reach
 * each other on anything, and other machines reach only what
 * network.nebula.clusterAccess gives their role (or tags): the
 * Kubernetes API from an admin's laptop, say. The installer owns the
 * tag, so these rules are exactly what the configuration says.
 *
 * Nebula's rules only ever add up, so a node's role must not let in
 * the whole network as well, or the tag's care is undone. The node
 * role's rules are left to whoever set them up, but the doctor fails
 * one that's open to everyone.
 *
 * An install runs it, once for the whole cluster rather than once per
 * node, so two nodes never race to create the same role. It does
 * nothing on a cluster whose configuration names no network.
 *
 * A note on scope: the API has no endpoint that creates a network.
 * Networks can be listed, edited, deleted and given another CIDR, but
 * making one happens in the admin console at admin.defined.net. So
 * this finds the network named in the configuration and fails with a
 * clear message when it isn't there, rather than pretending it can
 * conjure one.
 *
 * Requires:
 * - an API key with the roles:create, roles:list, networks:list,
 *   tags:create, tags:read, tags:update and roles:read scopes
 */
import { isDeepStrictEqual } from "node:util";

import { CommandPurpose, CommandScope, CommandSpec, WebCommandSpec } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { getClusterCidr, SERVICE_CIDR } from "../../util/clusterNetwork.ts";

// Where the API lives
export const DEFINED_API_URL = "https://api.defined.net";

// Read when the configuration doesn't carry an API key itself, so a
// key doesn't have to be written into a file to be used
export const API_KEY_ENV = "DEFINED_API_KEY";

// Listings are paginated. Roles and networks come in tens, not
// thousands, so one large page saves following cursors.
const PAGE_SIZE = 500;

// The role a node joins under unless it's told otherwise. Nodes are
// nearly always being added to the cluster.
export const DEFAULT_ROLE = "Cluster Access";

// The tag every node of the cluster is given, unless the configuration
// names another: a key and a value, as Defined Networking's tags are
export const DEFAULT_CLUSTER_TAG = "community-cloud:cluster";

// Interfaces whose addresses are the cluster's own, never a way to
// reach the node: Cilium's (cilium_host, cilium_net, cilium_vxlan),
// pods' ends of their links, and Docker's bridges, the default one
// and the br-<id> ones its networks make, with their veths. Nebula's
// regexes have to match the whole name.
const CLUSTER_INTERFACES = ["cilium_.*", "lxc.*", "docker.*", "br-.*", "veth.*"];

/**
 * A firewall rule on a role, as the configuration writes it.
 *
 * This is the API's own shape with one change: a rule names the role
 * it allows rather than carrying its ID, since a configuration file
 * has no way of knowing an ID the API hasn't issued yet.
 */
interface NebulaFirewallRule {
  protocol: "ANY" | "TCP" | "UDP" | "ICMP";
  description?: string;
  allowedRole?: string;
  allowedTags?: string[];
  portRange?: { from: number; to: number };
}

/**
 * A role to create on the network.
 */
interface NebulaRole {
  name: string;
  description?: string;
  firewallRules?: NebulaFirewallRule[];
}

/**
 * The nebula section of a Community Cloud configuration.
 *
 * - apiKey: a Defined Networking API key. Falls back to the
 *   DEFINED_API_KEY environment variable when it isn't set here.
 * - network / networkID: which network to use, by name or by ID
 * - defaultRole: the role nodes are enrolled under
 * - roles: the roles to create on the network
 * - clusterTag: the tag the cluster's nodes are given, as key:value;
 *   "community-cloud:cluster" by default
 * - clusterAccess: what machines outside the cluster may reach on its
 *   nodes, as firewall rules naming their role (or tags)
 */
export interface NebulaConfig {
  apiKey?: string;
  network?: string;
  networkID?: string;
  defaultRole?: string;
  roles?: NebulaRole[];
  clusterTag?: string;
  clusterAccess?: NebulaFirewallRule[];
}

/**
 * Read the nebula section of the configuration.
 *
 * @param config
 * @returns
 */
export function getNebulaConfig(config: CloudConfig): NebulaConfig {
  return config.getNetworkSection("nebula");
}

/**
 * Whether this cluster uses Nebula at all: its configuration names the
 * network.
 *
 * A cluster whose nodes all sit on one network doesn't need a mesh,
 * and nothing about that is a problem. The configuration is what says
 * so, and nothing else: install and add-node enrol every node when
 * this is true, so a Defined Networking key sitting in the environment
 * of whoever runs the installer mustn't be enough to turn it on. A key
 * without a network, or a network without a key, is for preflight to
 * point out.
 *
 * @param config
 * @returns
 */
export function usesNebula(config: CloudConfig): boolean {
  const { network, networkID } = getNebulaConfig(config) ?? {};

  return (typeof network === "string" && network !== "") || (typeof networkID === "string" && networkID !== "");
}

/**
 * Whether there's a Defined Networking API key to use, in the
 * configuration or the environment.
 *
 * @param config
 * @returns
 */
export function hasApiKey(config: CloudConfig): boolean {
  const { apiKey } = getNebulaConfig(config) ?? {};
  const key = apiKey !== undefined && apiKey !== "" ? apiKey : process.env[API_KEY_ENV];
  return key !== undefined && key !== "";
}

/**
 * What the API's failures mean.
 *
 * Its own errors are a code and a word — "ERR_UNAUTHORIZED",
 * "unauthorized" — which reads like something a node is missing, sudo
 * perhaps, rather than the key on this machine being refused.
 */
export const DEFINED_API_ERRORS: Record<number, string> = {
  401: `Defined Networking refused the API key: it's been revoked, has expired, or isn't all there. Create a new one in the Defined Networking admin panel and put it under "network.nebula.apiKey", or in ${API_KEY_ENV}.`,
  403: "Defined Networking accepted the API key but it isn't allowed to do this. Give the key the permissions the installer needs: listing networks, roles and hosts, reading and creating roles, creating hosts with enrollment codes, updating hosts, and creating, reading and updating tags.",
};

/**
 * The headers every request to the API carries.
 *
 * Built as a function so the key is read at the moment it's needed and
 * travels in a header rather than on a command line, where it would
 * show up in a process listing on the node.
 *
 * @param config
 * @returns
 */
export function buildApiHeaders(config: CloudConfig): Record<string, string> {
  const { apiKey } = getNebulaConfig(config);
  const key = apiKey !== undefined && apiKey !== "" ? apiKey : process.env[API_KEY_ENV];

  if (key === undefined || key === "") {
    throw new Error(
      `No Defined Networking API key. Set one under "network.nebula.apiKey" or in the ${API_KEY_ENV} environment variable.`,
    );
  }

  return {
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
  };
}

/**
 * Find the network the cluster runs on.
 *
 * Shared with the enrolment bundle, which needs the network's ID
 * before it can create a host on it.
 */
export const findNetworkCommand: WebCommandSpec = {
  name: "find-nebula-network",
  purpose: CommandPurpose.Inspect,
  skipWhen: (config: CloudConfig) => !usesNebula(config),
  description: "Find the Defined Networking network for the cluster",
  url: `${DEFINED_API_URL}/v2/networks`,
  query: { pageSize: PAGE_SIZE },
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  saveToContext: (output: any, _context: any, config: CloudConfig) => {
    const { network, networkID } = getNebulaConfig(config);
    const networks = output.parsed !== undefined && output.parsed !== null
      ? output.parsed.data
      : undefined;

    if (!Array.isArray(networks) || networks.length === 0) {
      throw new Error(
        "The Defined Networking account has no networks. Create one at https://admin.defined.net, then set its name under \"network.nebula.network\".",
      );
    }

    // Either identifier will do, so a configuration can pin an ID or
    // stay readable and use the name
    const match = networks.find((candidate: any) => {
      return networkID !== undefined
        ? candidate.id === networkID
        : candidate.name === network;
    });

    if (match === undefined) {
      const wanted = networkID !== undefined ? networkID : network;
      throw new Error(
        `Couldn't find a Defined Networking network matching "${wanted}". Networks on this account: ${networks.map((n: any) => n.name).join(", ")}.`,
      );
    }

    return {
      nebulaNetworkID: match.id,
      nebulaNetworkName: match.name,
      nebulaNetworkCidrs: match.cidrs,
    };
  },
};

/**
 * Read the roles that already exist, keyed by name.
 *
 * Everything after this works in names, because that's what a
 * configuration can meaningfully hold, and looks the ID up here.
 */
export const listRolesCommand: WebCommandSpec = {
  name: "list-nebula-roles",
  purpose: CommandPurpose.Inspect,
  skipWhen: (config: CloudConfig) => !usesNebula(config),
  description: "List the roles already on the network",
  url: `${DEFINED_API_URL}/v1/roles`,
  query: { pageSize: PAGE_SIZE },
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  saveToContext: (output: any) => {
    const roles = output.parsed !== undefined && output.parsed !== null
      ? output.parsed.data
      : undefined;

    return {
      nebulaRoleIDs: Object.fromEntries(
        (Array.isArray(roles) ? roles : []).map((role: any) => [role.name, role.id]),
      ),
    };
  },
};

/**
 * Build the command that creates one role.
 *
 * @param role
 * @returns
 */
function buildCreateRoleCommand(role: NebulaRole): WebCommandSpec {
  return {
    name: `create-nebula-role-${toSlug(role.name)}`,
    description: `Create the "${role.name}" role`,
    url: `${DEFINED_API_URL}/v1/roles`,
    method: "POST",
    headers: buildApiHeaders,
    explainStatus: DEFINED_API_ERRORS,

    scope: CommandScope.Cluster,

    // A role that's already there is the state we wanted, so there's
    // nothing to do and nothing to report
    skipWhen: (config: CloudConfig, context: any) =>
      !usesNebula(config) || getRoleID(context, role.name) !== undefined,

    body: (_config: CloudConfig, context: any) => ({
      name: role.name,
      description: role.description !== undefined ? role.description : "",
      firewallRules: buildFirewallRules(role, context),
    }),

    // Keep the new role's ID to hand, both for the rules of roles
    // created after it and for the enrolment that follows
    saveToContext: (output: any, context: any) => {
      const created = output.parsed.data;
      return {
        nebulaRoleIDs: {
          ...(context.nebulaRoleIDs !== undefined ? context.nebulaRoleIDs : {}),
          [created.name]: created.id,
        },
      };
    },
  };
}

/**
 * Turn the configured firewall rules into what the API expects.
 *
 * The only difference is the allowed role, which a configuration
 * names and the API wants as an ID. A rule that names no role allows
 * every role, which is what the API does with a null.
 *
 * @param role
 * @param context
 * @returns
 */
function buildFirewallRules(role: NebulaRole, context: any) {
  const rules = role.firewallRules !== undefined ? role.firewallRules : [];

  return rules.map((rule) => {
    const { allowedRole, ...rest } = rule;

    let allowedRoleID = null;
    if (allowedRole !== undefined) {
      allowedRoleID = getRoleID(context, allowedRole);

      if (allowedRoleID === undefined) {
        throw new Error(
          `The "${role.name}" role has a rule allowing "${allowedRole}", which doesn't exist yet. List it before "${role.name}" in the configuration so it's created first.`,
        );
      }
    }

    return { ...rest, allowedRoleID };
  });
}

/**
 * Look a role's ID up by name, from whatever's been found or created
 * so far.
 *
 * @param context
 * @param name
 * @returns
 */
export function getRoleID(context: any, name: string): string | undefined {
  const roleIDs = context.nebulaRoleIDs;
  return roleIDs !== undefined && roleIDs !== null ? roleIDs[name] : undefined;
}

/**
 * Check every configured role made it onto the network.
 */
const verifyRolesCommand: WebCommandSpec = {
  name: "verify-nebula-roles",
  purpose: CommandPurpose.Verify,
  skipWhen: (config: CloudConfig) => !usesNebula(config),
  description: "Verify the configured roles exist on the network",
  url: `${DEFINED_API_URL}/v1/roles`,
  query: { pageSize: PAGE_SIZE },
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  saveToContext: (output: any, context: any, config: CloudConfig) => {
    const roles = output.parsed.data;
    const byName = Object.fromEntries(roles.map((role: any) => [role.name, role.id]));

    const wanted = getConfiguredRoles(config).map((role) => role.name);
    const missing = wanted.filter((name) => byName[name] === undefined);

    if (missing.length > 0) {
      throw new Error(
        `These roles still aren't on the network: ${missing.join(", ")}.`,
      );
    }

    // The role nodes enrol under has to be there, whether or not this
    // configuration is the thing that created it
    const defaultRole = getDefaultRoleName(config);
    if (byName[defaultRole] === undefined) {
      throw new Error(
        `The default role "${defaultRole}" isn't on the network. Add it to "network.nebula.roles" or point "network.nebula.defaultRole" at one of: ${Object.keys(byName).join(", ")}.`,
      );
    }

    console.log(`Roles on ${context.nebulaNetworkName}: ${Object.keys(byName).join(", ")}`);

    return { nebulaRoleIDs: byName };
  },
};

/**
 * The roles a configuration asks for.
 *
 * @param config
 * @returns
 */
export function getConfiguredRoles(config: CloudConfig): NebulaRole[] {
  const { roles } = getNebulaConfig(config);
  return Array.isArray(roles) ? roles : [];
}

/**
 * The role nodes are enrolled under.
 *
 * @param config
 * @returns
 */
export function getDefaultRoleName(config: CloudConfig): string {
  const { defaultRole } = getNebulaConfig(config);
  return defaultRole !== undefined && defaultRole !== "" ? defaultRole : DEFAULT_ROLE;
}

/**
 * The cluster's tag, as key:value.
 *
 * Defined Networking allows a key of up to 20 characters and a value
 * of up to 50, with no whitespace around either.
 *
 * @param config
 * @returns
 */
export function getClusterTag(config: CloudConfig): string {
  const { clusterTag } = getNebulaConfig(config) ?? {};
  const tag = typeof clusterTag === "string" && clusterTag !== "" ? clusterTag : DEFAULT_CLUSTER_TAG;
  const [key, value, ...rest] = tag.split(":");

  if (
    rest.length > 0
    || key === undefined || value === undefined
    || key.length < 1 || key.length > 20 || value.length < 1 || value.length > 50
    || key !== key.trim() || value !== value.trim()
  ) {
    throw new Error(
      `"network.nebula.clusterTag" is "${tag}", but a Defined Networking tag is key:value, with a key of up to 20 characters and a value of up to 50, and no spaces around either.`,
    );
  }

  return tag;
}

/**
 * One Nebula config override, as the API has them.
 */
export interface ConfigOverride {
  key: string;
  value: unknown;
}

/**
 * The Nebula settings the cluster's tag carries: the allow lists that
 * keep the mesh off the cluster's own addresses.
 *
 * @param config
 * @returns
 */
export function getClusterTagOverrides(config: CloudConfig): ConfigOverride[] {
  const own = [getClusterCidr(config), SERVICE_CIDR];
  const denied = Object.fromEntries(own.map((cidr) => [cidr, false]));

  return [
    {
      key: "lighthouse.local_allow_list",
      value: {
        interfaces: Object.fromEntries(CLUSTER_INTERFACES.map((name) => [name, false])),
        // Allow and deny rules mixed need a default for everything else
        "0.0.0.0/0": true,
        ...denied,
      },
    },
    {
      key: "lighthouse.remote_allow_list",
      value: { "0.0.0.0/0": true, ...denied },
    },
  ];
}

/**
 * A tag's overrides with the cluster's set: the cluster's replace any
 * of the same key, and the rest are kept as they were, so a setting
 * someone added to the tag in the admin panel survives. Writing
 * overrides replaces the whole list, which is why this is needed.
 *
 * @param existing
 * @param wanted
 * @returns
 */
export function mergeOverrides(existing: unknown, wanted: ConfigOverride[]): ConfigOverride[] {
  const keys = new Set(wanted.map((override) => override.key));
  const kept = (Array.isArray(existing) ? existing : []).filter(
    (override: any) => override !== null && typeof override === "object" && !keys.has(override.key),
  );
  return [...kept, ...wanted];
}

/**
 * Whether a tag's overrides already include the cluster's, as they are.
 *
 * @param existing
 * @param wanted
 * @returns
 */
export function hasOverrides(existing: unknown, wanted: ConfigOverride[]): boolean {
  const list = Array.isArray(existing) ? existing : [];
  return wanted.every((override) =>
    list.some((have: any) => have?.key === override.key && isDeepStrictEqual(have.value, override.value)),
  );
}

/**
 * A firewall rule as the API has it.
 */
export interface ApiFirewallRule {
  protocol: string;
  description?: string;
  allowedRoleID: string | null;
  allowedTags: string[] | null;
  portRange: { from: number; to: number } | null;
}

/**
 * What other machines on the network may reach on the cluster's nodes,
 * as configured.
 *
 * @param config
 * @returns
 */
export function getClusterAccess(config: CloudConfig): NebulaFirewallRule[] {
  const { clusterAccess } = getNebulaConfig(config) ?? {};
  return Array.isArray(clusterAccess) ? clusterAccess : [];
}

/**
 * The firewall rules the cluster's tag carries: every node of the
 * cluster reaches every other on anything, and each clusterAccess rule
 * lets the role or tags it names in on what it says.
 *
 * A clusterAccess rule has to name who it's for. One that names nobody
 * would let in every machine on the network, which is what the tag's
 * rules are there to stop.
 *
 * @param config
 * @param context the roles found, by name, to turn names into IDs
 * @returns
 */
export function getClusterTagFirewall(config: CloudConfig, context: any): ApiFirewallRule[] {
  const tag = getClusterTag(config);
  const rules: ApiFirewallRule[] = [
    {
      protocol: "ANY",
      description: "The cluster's nodes reach each other",
      allowedRoleID: null,
      allowedTags: [tag],
      portRange: null,
    },
  ];

  for (const rule of getClusterAccess(config)) {
    const tags = Array.isArray(rule.allowedTags) ? rule.allowedTags : [];
    const named = rule.allowedRole !== undefined && rule.allowedRole !== "";
    if (!named && tags.length === 0) {
      throw new Error(
        `A rule in "network.nebula.clusterAccess" (${rule.protocol}${rule.portRange ? ` ${rule.portRange.from}-${rule.portRange.to}` : ""}) names no role or tags, so it would let every machine on the network in. Give it "allowedRole" or "allowedTags".`,
      );
    }

    let allowedRoleID: string | null = null;
    if (named) {
      allowedRoleID = getRoleID(context, rule.allowedRole as string) ?? null;
      if (allowedRoleID === null) {
        throw new Error(
          `"network.nebula.clusterAccess" lets the "${rule.allowedRole}" role in, but there's no such role on the network. Add it to "network.nebula.roles" so it's created, or create it at https://admin.defined.net.`,
        );
      }
    }

    rules.push({
      protocol: rule.protocol,
      description: rule.description ?? `${named ? rule.allowedRole : tags.join(", ")} may reach the cluster`,
      allowedRoleID,
      allowedTags: tags.length > 0 ? tags : null,
      portRange: rule.portRange ?? null,
    });
  }

  return rules;
}

// A rule as it decides anything: its description doesn't, nor the
// order of its tags, and the API answers "no tags" with null
function ruleKey(rule: any): string {
  const tags = Array.isArray(rule?.allowedTags) && rule.allowedTags.length > 0 ? [...rule.allowedTags].sort() : null;
  const range = rule?.portRange ? { from: rule.portRange.from, to: rule.portRange.to } : null;
  return JSON.stringify([rule?.protocol, rule?.allowedRoleID ?? null, tags, range]);
}

/**
 * Whether two lists of firewall rules let in the same things.
 *
 * @param have
 * @param wanted
 * @returns
 */
export function sameRules(have: unknown, wanted: ApiFirewallRule[]): boolean {
  const list = Array.isArray(have) ? have : [];
  const a = list.map(ruleKey).sort();
  const b = wanted.map(ruleKey).sort();
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/**
 * A role's rules that let in every machine on the network: no role, no
 * tags. Any port counts, since the cluster's rules can't take it back.
 * Ping (ICMP) doesn't: letting anyone on the network ping a node opens
 * nothing, and Defined Networking's roles allow it by default.
 *
 * @param rules
 * @returns
 */
export function openToEveryone(rules: unknown): any[] {
  return (Array.isArray(rules) ? rules : []).filter(
    (rule: any) =>
      (rule?.allowedRoleID === null || rule?.allowedRoleID === undefined)
      && !(Array.isArray(rule?.allowedTags) && rule.allowedTags.length > 0)
      && rule?.protocol !== "ICMP",
  );
}

// The tag's address in the API. Its name has a colon in it.
const tagUrl = (config: CloudConfig) => `${DEFINED_API_URL}/v1/tags/${encodeURIComponent(getClusterTag(config))}`;

/**
 * Look for the cluster's tag, and what it has set.
 *
 * Not there is an answer rather than a failure: the next step makes it.
 */
const findClusterTagCommand: WebCommandSpec = {
  name: "find-nebula-cluster-tag",
  purpose: CommandPurpose.Inspect,
  skipWhen: (config: CloudConfig) => !usesNebula(config),
  description: "Look for the tag the cluster's nodes are given",
  url: tagUrl,
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  expectStatus: [200, 404],
  saveToContext: (output: any) => {
    if (output.status === 404) {
      return { nebulaClusterTagFound: false, nebulaClusterTagOverrides: [], nebulaClusterTagFirewall: [] };
    }
    const overrides = output.parsed?.data?.configOverrides;
    const rules = output.parsed?.data?.firewallRules;
    return {
      nebulaClusterTagFound: true,
      nebulaClusterTagOverrides: Array.isArray(overrides) ? overrides : [],
      nebulaClusterTagFirewall: Array.isArray(rules) ? rules : [],
    };
  },
};

/**
 * Make the cluster's tag, with its settings, when there isn't one.
 */
const createClusterTagCommand: WebCommandSpec = {
  name: "create-nebula-cluster-tag",
  description: "Create the tag the cluster's nodes are given",
  url: `${DEFINED_API_URL}/v1/tags`,
  method: "POST",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  skipWhen: (config: CloudConfig, context: any) => !usesNebula(config) || context.nebulaClusterTagFound !== false,
  body: (config: CloudConfig, context: any) => ({
    name: getClusterTag(config),
    description: "Community Cloud's nodes: who may reach them, and keeping Nebula off the cluster's own addresses",
    configOverrides: getClusterTagOverrides(config),
    firewallRules: getClusterTagFirewall(config, context),
  }),
  saveToContext: (output: any) => {
    console.log(`Created the tag ${output.parsed?.data?.name}`);
    return { nebulaClusterTagFound: true, nebulaClusterTagOverrides: output.parsed?.data?.configOverrides ?? [] };
  },
};

/**
 * Bring an existing tag up to date: its settings, keeping any others it
 * has, and its firewall rules, which are exactly the configuration's.
 * Its description and routes are left as they are.
 */
const updateClusterTagCommand: WebCommandSpec = {
  name: "update-nebula-cluster-tag",
  description: "Set the cluster's Nebula settings on its tag",
  url: tagUrl,
  method: "PATCH",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  skipWhen: (config: CloudConfig, context: any) =>
    !usesNebula(config)
    || context.nebulaClusterTagFound !== true
    || (hasOverrides(context.nebulaClusterTagOverrides, getClusterTagOverrides(config))
      && sameRules(context.nebulaClusterTagFirewall, getClusterTagFirewall(config, context))),
  body: (config: CloudConfig, context: any) => {
    const wanted = getClusterTagFirewall(config, context);
    // Say what's going, since a machine may have been relying on it
    const keep = new Set(wanted.map(ruleKey));
    for (const rule of Array.isArray(context.nebulaClusterTagFirewall) ? context.nebulaClusterTagFirewall : []) {
      if (!keep.has(ruleKey(rule))) {
        console.log(`Removing a rule the configuration doesn't have from ${getClusterTag(config)}: ${describeRule(rule)}`);
      }
    }
    return {
      configOverrides: mergeOverrides(context.nebulaClusterTagOverrides, getClusterTagOverrides(config)),
      firewallRules: wanted,
    };
  },
  saveToContext: (output: any) => {
    console.log(`Updated the tag ${output.parsed?.data?.name}`);
    return {
      nebulaClusterTagOverrides: output.parsed?.data?.configOverrides ?? [],
      nebulaClusterTagFirewall: output.parsed?.data?.firewallRules ?? [],
    };
  },
};

/**
 * Check the cluster's tag is there with its settings. Doctor runs this
 * too, so a tag edited in the admin panel is noticed.
 */
export const verifyClusterTagCommand: WebCommandSpec = {
  name: "verify-nebula-cluster-tag",
  purpose: CommandPurpose.Verify,
  skipWhen: (config: CloudConfig) => !usesNebula(config),
  description: "Verify the cluster's tag keeps Nebula off the cluster's own addresses",
  url: tagUrl,
  headers: buildApiHeaders,
  explainStatus: {
    ...DEFINED_API_ERRORS,
    404: "The cluster's tag isn't on the Defined Networking account. Run the nebula-network bundle to make it.",
  },
  saveToContext: (output: any, context: any, config: CloudConfig) => {
    const tag = getClusterTag(config);
    if (!hasOverrides(output.parsed?.data?.configOverrides, getClusterTagOverrides(config))) {
      throw new Error(
        `The tag ${tag} doesn't have the allow lists that keep Nebula off the cluster's pod and Service addresses, or they've been changed. Run the nebula-network bundle to set them again.`,
      );
    }
    if (!sameRules(output.parsed?.data?.firewallRules, getClusterTagFirewall(config, context))) {
      throw new Error(
        `The tag ${tag}'s firewall rules aren't the ones "network.nebula.clusterAccess" gives, so the cluster's nodes may be open to more, or less, than intended. Run the nebula-network bundle to set them again.`,
      );
    }
    console.log(`${tag} keeps Nebula off ${getClusterCidr(config)} and ${SERVICE_CIDR}, and lets in ${getClusterAccess(config).length + 1} kinds of traffic`);
    return {};
  },
};

/**
 * A firewall rule in words, for saying what's being taken away.
 *
 * @param rule
 * @returns
 */
function describeRule(rule: any): string {
  const from = rule?.allowedRoleID
    ? `role ${rule.allowedRoleID}`
    : Array.isArray(rule?.allowedTags) && rule.allowedTags.length > 0
      ? `tags ${rule.allowedTags.join(", ")}`
      : "everyone";
  const ports = rule?.portRange ? ` ${rule.portRange.from}-${rule.portRange.to}` : "";
  return `${rule?.protocol}${ports} from ${from}${rule?.description ? ` (${rule.description})` : ""}`;
}

/**
 * Check the role the nodes are enrolled under doesn't let in the whole
 * network. Nebula's rules add up, so a role rule open to everyone
 * would undo the cluster tag's: any laptop on the network could reach
 * every port on every node. Its other rules are its own business, and
 * are listed.
 */
export const verifyNodeRoleCommand: WebCommandSpec = {
  name: "verify-nebula-node-role",
  purpose: CommandPurpose.Verify,
  description: "Verify the nodes' role doesn't let the whole network in",
  skipWhen: (config: CloudConfig, context: any) =>
    !usesNebula(config) || getRoleID(context, getDefaultRoleName(config)) === undefined,
  url: (config: CloudConfig, context: any) =>
    `${DEFINED_API_URL}/v1/roles/${getRoleID(context, getDefaultRoleName(config))}`,
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  saveToContext: (output: any) => {
    const role = output.parsed?.data;
    const rules = Array.isArray(role?.firewallRules) ? role.firewallRules : [];
    const open = openToEveryone(rules);
    if (open.length > 0) {
      throw new Error(
        `The "${role?.name}" role, which the cluster's nodes are enrolled under, lets every machine on the network in: ${open.map(describeRule).join("; ")}. The cluster's tag already lets its nodes reach each other, and "network.nebula.clusterAccess" says who else may reach them, so take this rule off the role at https://admin.defined.net, or narrow it to a role or tag.`,
      );
    }
    console.log(
      rules.length === 0
        ? `"${role?.name}" adds no rules of its own; the cluster's tag decides who reaches the nodes`
        : `"${role?.name}" also lets in: ${rules.map(describeRule).join("; ")}`,
    );
    return {};
  },
};

/**
 * Build the bundle that prepares the network.
 *
 * A role is a command of its own rather than one command looping, so
 * that each shows up in the results under its own name and a failure
 * says which role it was.
 *
 * @param config
 * @returns
 */
export function NebulaNetworkCommands(config: CloudConfig): CommandSpec[] {
  // Nothing at all without a network, so a plan for a cluster without a
  // mesh doesn't list steps it would only skip
  if (!usesNebula(config)) {
    return [];
  }

  // Once for the cluster. The lookups are shared with enrolment, which
  // runs them per node, so they're given the scope here rather than on
  // the shared definitions.
  return [
    { ...findNetworkCommand, scope: CommandScope.Cluster },
    { ...listRolesCommand, scope: CommandScope.Cluster },
    ...getConfiguredRoles(config).map(buildCreateRoleCommand),
    { ...verifyRolesCommand, scope: CommandScope.Cluster },
    { ...findClusterTagCommand, scope: CommandScope.Cluster },
    { ...createClusterTagCommand, scope: CommandScope.Cluster },
    { ...updateClusterTagCommand, scope: CommandScope.Cluster },
    { ...verifyClusterTagCommand, scope: CommandScope.Cluster },
    { ...verifyNodeRoleCommand, scope: CommandScope.Cluster },
  ];
}

/**
 * Make a name safe to use as a command name.
 *
 * @param value
 * @returns
 */
function toSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
