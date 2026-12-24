/**
 * @file
 * Join a node to the cluster's Nebula network.
 *
 * Three things happen here: the API is asked for an enrolment code,
 * dnclient is installed on the node, and the node enrols with that
 * code. The first is an API call and the rest are shell commands,
 * which is why they sit in one bundle together — the code has to get
 * from the response to the node.
 *
 * How the code is obtained depends on whether the network has heard of
 * this host before:
 *
 * - a host it has never seen is created along with its first code, in
 *   one call to /v2/host-and-enrollment-code
 * - a host that is already registered can't be created again, so it's
 *   issued a fresh code instead through /v1/hosts/{id}/enrollment-code
 *
 * That second case is the normal one for a node being rebuilt, or for
 * any node whose local dnclient state was lost while the network still
 * has its registration.
 *
 * On a dual-stack network the v2 API only gives a host an IPv4 address
 * when asked for one, and the cluster runs over IPv4: K3s registers each
 * node on its mesh IPv4 address. So hosts are created asking for one,
 * and a host found without one, enrolled or not, is given one.
 *
 * Every node is given the cluster's tag (NebulaNetwork.ts), whose
 * settings keep the mesh off the cluster's own addresses: a new host
 * is created with it, and one already registered without it is given
 * it, keeping its other tags and settings.
 *
 * Nodes at the same site talk over their LAN rather than out and back
 * through the internet. Each host is given `preferred_ranges`: the
 * private networks the node itself is on (192.168.1.0/24, say), found
 * on its own interfaces, so of the addresses a peer advertises Nebula
 * picks the one on a LAN the two share. Nodes at other sites have no
 * address in those ranges and are reached as before. Two sites that
 * happen to use the same private range only cost a handshake that
 * fails over to the next address: Nebula checks every peer's
 * certificate, so it can't end up talking to the wrong machine.
 *
 * The API can say a host is registered and tagged, and nothing about
 * whether the node reaches the cluster's other nodes or which
 * addresses dnclient has really been using. Those are what go wrong on
 * a running cluster, so two checks at the end read them on the node:
 * a ping of every other node over the mesh, and dnclient's log for
 * handshakes with the cluster's own addresses.
 *
 * The mesh's relays and lighthouses are enrolled from here too, each
 * by a bundle of its own. They are machines apart from the cluster
 * (util/relays.ts), so they take the steps for joining the mesh and
 * none of the ones about being a node: no role, no tag, no LAN ranges,
 * and not the checks of links to the other nodes.
 *
 * Setting the network up in the first place is NebulaNetwork.ts, and
 * the network and role lookups from there are reused so both bundles
 * agree on what they're pointing at.
 *
 * Install and add-node run it on every node before K3s, which then
 * registers each node on its mesh address (find-node-ip, in K3s.ts).
 * On a cluster whose configuration names no network, every step is
 * skipped.
 *
 * Requires:
 * - an API key with the hosts:create, hosts:enroll, hosts:list,
 *   hosts:update, roles:list, networks:list and tags:read scopes
 * - a Debian or Ubuntu node, since dnclient comes from an apt repository
 * - sudo
 */
import { CommandPurpose, CommandSpec, OutputType, WebCommandSpec } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { APT_LOCK_TIMEOUT_SECONDS } from "./BasePackages.ts";
import { getWaitSeconds, quoteForShell, waitUntil } from "../../util/shell.ts";
import { asRegularExpressions, InterfaceKind } from "../../util/interfaces.ts";
import { getClusterCidr, SERVICE_CIDR } from "../../util/clusterNetwork.ts";
import { getMeshMachineKind } from "../../util/relays.ts";
import {
  DEFINED_API_URL,
  usesNebula,
  DEFINED_API_ERRORS,
  buildApiHeaders,
  findNetworkCommand,
  getClusterTag,
  getDefaultRoleName,
  getRoleID,
  listRolesCommand,
} from "./NebulaNetwork.ts";

// Where the dnclient packages come from
const APT_KEY_URL = "https://dl.defined.net/gpg.asc";
const APT_KEYRING = "/etc/apt/keyrings/defined-net.asc";
const APT_LIST = "/etc/apt/sources.list.d/defined-net.list";
const APT_REPO = "https://dl.defined.net/stable/apt stable main";

// The systemd unit the package installs
const SERVICE = "dnclient";

// How long to wait for the mesh interface to come up after enrolling
const READY_TIMEOUT_SECONDS = 60;

// The most tags Defined Networking lets a host have
const MAX_HOST_TAGS = 15;

// How many hosts to ask for when looking for an existing registration.
// This is the API's maximum, and a network with more hosts than this
// would need the listing to be followed across pages.
const HOST_PAGE_SIZE = 500;

/**
 * Per-node Nebula settings, read from the node in the configuration.
 *
 * Most nodes need none of this: Defined Networking runs managed
 * lighthouses, so an ordinary node just enrols and is reachable.
 *
 * - role: enrol under something other than the default role
 * - listenPort: the UDP port nebula uses. Required for a lighthouse
 *   or a relay, and picked automatically otherwise.
 * - staticAddresses: how other hosts reach this one, as host:port.
 *   Required for a lighthouse.
 * - isLighthouse / isRelay: a host can be one or the other, not both
 * - preferredRanges: the LAN ranges to prefer peers' addresses in,
 *   instead of the ones found on the node; [] for none
 */
interface NodeNebulaConfig {
  role?: string;
  listenPort?: number;
  staticAddresses?: string[];
  isLighthouse?: boolean;
  isRelay?: boolean;
  preferredRanges?: string[];
}

/**
 * Read the nebula settings off the node being worked on.
 *
 * @param context
 * @returns
 */
function getNodeNebulaConfig(context: any): NodeNebulaConfig {
  const node = context.node !== undefined && context.node !== null ? context.node : {};
  return node.nebula !== undefined && node.nebula !== null ? node.nebula : {};
}

/**
 * The name the host is registered under.
 *
 * @param context
 * @returns
 */
function getHostName(context: any): string {
  const node = context.node !== undefined && context.node !== null ? context.node : {};

  for (const candidate of [node.name, node.address, context.nodeName]) {
    if (typeof candidate === "string" && candidate !== "") {
      return candidate;
    }
  }

  throw new Error("Couldn't work out a name to register the host under.");
}

/**
 * The network's IPv4 range, if it has one.
 *
 * @param context
 * @returns
 */
function getIPv4Cidr(context: any): string | undefined {
  const cidrs = Array.isArray(context.nebulaNetworkCidrs) ? context.nebulaNetworkCidrs : [];
  return cidrs.find((cidr: unknown) => typeof cidr === "string" && !cidr.includes(":"));
}

/**
 * The host's IPv4 address on the mesh, if it has one.
 *
 * @param context
 * @returns
 */
function getIPv4Address(context: any): string | undefined {
  const addresses = Array.isArray(context.nebulaIPAddresses) ? context.nebulaIPAddresses : [];
  return addresses.find((address: unknown) => typeof address === "string" && !address.includes(":"));
}

/**
 * Look for a registration this host already has.
 *
 * The API rejects a host whose name is already on the network, so we
 * have to know before we ask rather than after. There's no filter for
 * a name, so the network's hosts are listed and matched here, ignoring
 * case: hosts made in the dashboard tend to be "Guandi" where the
 * configuration says "guandi".
 *
 * It runs on nodes that are already enrolled too, so a host enrolled
 * with no IPv4 address can be given one.
 */
const findHostCommand: WebCommandSpec = {
  name: "find-nebula-host",
  purpose: CommandPurpose.Inspect,
  description: "Check whether the node is already registered on the network",
  url: `${DEFINED_API_URL}/v2/hosts`,
  query: (_config: CloudConfig, context: any) => ({
    "filter.networkID": context.nebulaNetworkID,
    pageSize: HOST_PAGE_SIZE,
  }),
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,

  saveToContext: (output: any, context: any, config: CloudConfig) => {
    const hosts = output.parsed !== undefined && output.parsed !== null
      ? output.parsed.data
      : undefined;

    const wanted = getHostName(context);
    const existing = (Array.isArray(hosts) ? hosts : []).find(
      (host: any) => typeof host.name === "string" && host.name.toLowerCase() === wanted.toLowerCase(),
    );

    // The cluster's other nodes, for checking this one reaches them
    const nebulaClusterPeers = findClusterPeers(hosts, getClusterTag(config), wanted);

    if (existing === undefined) {
      return { nebulaClusterPeers };
    }

    // A blocked host can't be enrolled at all, and the API says so
    // only once we've asked it for a code
    if (existing.isBlocked === true) {
      throw new Error(
        `The host "${wanted}" is blocked on this network, so it can't be enrolled. Unblock it at https://admin.defined.net and run this again.`,
      );
    }

    console.log(
      context.dnclientEnrolled === true
        ? `"${wanted}" is enrolled as ${existing.id}`
        : `"${wanted}" is already registered as ${existing.id}, so it will be issued a fresh enrollment code`,
    );

    return {
      nebulaHostID: existing.id,
      nebulaHostName: existing.name,
      nebulaIPAddresses: existing.ipAddresses,
      // All of it, for giving it the cluster's tag: editing a host
      // resets whatever the edit leaves out
      nebulaHost: existing,
      nebulaClusterPeers,
    };
  },
};

/**
 * Ask the API for a host and an enrolment code.
 *
 * One call rather than two, so there's no window where a host exists
 * with no way to enrol it.
 */
const createHostCommand: WebCommandSpec = {
  name: "create-nebula-host",
  description: "Create the host and its enrollment code",
  url: `${DEFINED_API_URL}/v2/host-and-enrollment-code`,
  method: "POST",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,

  // Enrolling a node that's already on the mesh would register a
  // second host for it and orphan the first, and a host the network
  // already knows about can't be created a second time at all
  skipWhen: (_config: CloudConfig, context: any) =>
    context.dnclientEnrolled === true || context.nebulaHostID !== undefined,

  body: (config: CloudConfig, context: any) => {
    const { listenPort, staticAddresses, isLighthouse, isRelay: asRelay } = getNodeNebulaConfig(context);

    // An IPv6 address comes regardless; an IPv4 one only if asked for
    const ipv4Cidr = getIPv4Cidr(context);

    // A relay or lighthouse is no part of the cluster: no role, so the
    // mesh's firewall lets it reach nothing, and not the cluster's tag
    const kind = getMeshMachineKind(context);
    if (kind !== undefined) {
      return {
        name: getHostName(context),
        networkID: context.nebulaNetworkID,
        ...(kind === "relay" ? { isRelay: true } : { isLighthouse: true }),
        listenPort,
        ...(ipv4Cidr !== undefined ? { ipAddresses: [ipv4Cidr] } : {}),
        ...(staticAddresses !== undefined ? { staticAddresses } : {}),
      };
    }

    const roleName = getNodeRoleName(config, context);
    const roleID = getRoleID(context, roleName);

    if (roleID === undefined) {
      throw new Error(
        `There's no Nebula role named "${roleName}" on the network. Run the "nebula-network" bundle first, or point "network.nebula.defaultRole" at a role that exists.`,
      );
    }

    // Only send what the node actually asked for, so the API keeps
    // applying its own defaults to the rest
    return {
      name: getHostName(context),
      networkID: context.nebulaNetworkID,
      roleID,
      tags: [getClusterTag(config)],
      ...(ipv4Cidr !== undefined ? { ipAddresses: [ipv4Cidr] } : {}),
      ...(listenPort !== undefined ? { listenPort } : {}),
      ...(staticAddresses !== undefined ? { staticAddresses } : {}),
      ...(isLighthouse !== undefined ? { isLighthouse } : {}),
      ...(asRelay !== undefined ? { isRelay: asRelay } : {}),
    };
  },

  saveToContext: {
    nebulaHostID: "parsed.data.host.id",
    nebulaHostName: "parsed.data.host.name",
    nebulaIPAddresses: "parsed.data.host.ipAddresses",
    nebulaEnrollmentCode: "parsed.data.enrollmentCode.code",
  },
};

/**
 * The role this particular node enrols under.
 *
 * @param config
 * @param context
 * @returns
 */
function getNodeRoleName(config: CloudConfig, context: any): string {
  const { role } = getNodeNebulaConfig(context);
  return role !== undefined && role !== "" ? role : getDefaultRoleName(config);
}

/**
 * Issue a fresh enrolment code for a host that already exists.
 *
 * Codes are single use and expire, so a host that has been registered
 * before needs a new one every time it enrols again.
 */
const createEnrollmentCodeCommand: WebCommandSpec = {
  name: "create-nebula-enrollment-code",
  description: "Issue a fresh enrollment code for an already registered host",
  url: (_config: CloudConfig, context: any) =>
    `${DEFINED_API_URL}/v1/hosts/${context.nebulaHostID}/enrollment-code`,
  method: "POST",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,

  // Only needed when the host wasn't just created, since creating one
  // hands back a code of its own
  skipWhen: (_config: CloudConfig, context: any) =>
    context.dnclientEnrolled === true || context.nebulaEnrollmentCode !== undefined,

  saveToContext: {
    nebulaEnrollmentCode: "parsed.data.code",
  },
};

/**
 * What a registered host's edit should send to give it the cluster's
 * tag: everything it has now, since the API resets what an edit leaves
 * out, with the tag added to its others. Nothing when it has the tag.
 *
 * @param host
 * @param tag
 * @returns
 */
export function buildTaggedHost(host: any, tag: string): Record<string, unknown> | undefined {
  const tags: string[] = Array.isArray(host?.tags) ? host.tags : [];
  if (tags.includes(tag)) {
    return undefined;
  }
  if (tags.length >= MAX_HOST_TAGS) {
    throw new Error(
      `The host "${host.name}" already has ${tags.length} tags, the most Defined Networking allows, so it can't be given ${tag}. Remove one at https://admin.defined.net and run this again.`,
    );
  }

  return {
    name: host.name,
    roleID: host.roleID ?? null,
    staticAddresses: Array.isArray(host.staticAddresses) ? host.staticAddresses : [],
    listenPort: typeof host.listenPort === "number" ? host.listenPort : 0,
    tags: [...tags, tag],
    configOverrides: Array.isArray(host.configOverrides) ? host.configOverrides : [],
  };
}

/**
 * Give a host registered without the cluster's tag the tag, so it gets
 * the cluster's Nebula settings. Hosts created before the tag existed
 * are the ones this finds. dnclient picks the change up with its next
 * configuration.
 */
const tagHostCommand: WebCommandSpec = {
  name: "tag-nebula-host",
  description: "Give the host the cluster's tag",
  url: (_config: CloudConfig, context: any) => `${DEFINED_API_URL}/v3/hosts/${context.nebulaHostID}`,
  method: "PUT",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,

  // Only a host that was found rather than just made: one made here
  // was made with the tag
  skipWhen: (config: CloudConfig, context: any) =>
    context.nebulaHost === undefined || buildTaggedHost(context.nebulaHost, getClusterTag(config)) === undefined,

  body: (config: CloudConfig, context: any) => buildTaggedHost(context.nebulaHost, getClusterTag(config)),

  saveToContext: (output: any, _context: any, config: CloudConfig) => {
    console.log(`Gave ${output.parsed?.data?.name ?? "the host"} the tag ${getClusterTag(config)}`);
    return { nebulaHost: output.parsed?.data };
  },
};

/**
 * Check the node's host has the cluster's tag, so it has the cluster's
 * Nebula settings. Doctor runs this too, so a tag taken off a host in
 * the admin panel is noticed.
 */
const verifyHostTagCommand: WebCommandSpec = {
  name: "verify-nebula-host-tag",
  purpose: CommandPurpose.Verify,
  description: "Verify the host has the cluster's tag",
  url: (_config: CloudConfig, context: any) => `${DEFINED_API_URL}/v2/hosts/${context.nebulaHostID}`,
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  skipWhen: (_config: CloudConfig, context: any) => context.nebulaHostID === undefined,
  saveToContext: (output: any, _context: any, config: CloudConfig) => {
    const host = output.parsed?.data;
    const tag = getClusterTag(config);
    const tags: string[] = Array.isArray(host?.tags) ? host.tags : [];
    if (!tags.includes(tag)) {
      throw new Error(
        `The host "${host?.name}" doesn't have the tag ${tag}, so Nebula may carry the cluster's own addresses. Run the nebula bundle on this node to give it the tag.`,
      );
    }
    console.log(`${host.name} has ${tag}`);
    return {};
  },
};

/**
 * A cluster node other than this one, as the mesh knows it.
 */
export interface NebulaPeer {
  name: string;
  address: string;
}

/**
 * The network's other hosts that are this cluster's nodes: the ones
 * with the cluster's tag and an IPv4 address, which is the address K3s
 * registers a node on. A blocked host is left out, since nothing is
 * meant to reach it.
 *
 * @param hosts
 * @param tag
 * @param self
 * @returns
 */
export function findClusterPeers(hosts: unknown, tag: string, self: string): NebulaPeer[] {
  return (Array.isArray(hosts) ? hosts : [])
    .filter((host: any) => typeof host?.name === "string" && host.name.toLowerCase() !== self.toLowerCase())
    .filter((host: any) => Array.isArray(host.tags) && host.tags.includes(tag) && host.isBlocked !== true)
    .map((host: any) => ({
      name: host.name as string,
      address: (Array.isArray(host.ipAddresses) ? host.ipAddresses : []).find(
        (address: unknown) => typeof address === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(address),
      ) as string | undefined,
    }))
    .filter((peer): peer is NebulaPeer => peer.address !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// How far back to count a peer's dead tunnels when it can't be reached:
// long enough to tell a link that keeps failing from one that has only
// just dropped, and short enough to be about now
const LINK_LOG_MINUTES = 15;

// How far back to look for the cluster's own addresses in dnclient's
// log. A link that loops comes and goes over hours, so a day catches
// one that happens to be working at the moment.
const UNDERLAY_LOG_HOURS = 24;

/**
 * Check this node reaches every other node over the mesh.
 *
 * Every node can be on the mesh and Ready while one pair can't talk:
 * the path between their two providers is down, or a tunnel between
 * them never comes up. Kubernetes shows none of that, and only what
 * crosses the link fails. So each peer is pinged on its mesh address,
 * and for one that doesn't answer dnclient's log is counted, to say
 * whether it has been giving up on the tunnel and whether it tried a
 * relay.
 *
 * Only on a node that was on the mesh before this run. During an
 * install the other nodes are registered and not yet enrolled, and
 * not answering is what they should do.
 */
const verifyLinksCommand: CommandSpec = {
  name: "verify-nebula-links",
  purpose: CommandPurpose.Verify,
  description: "Verify the node reaches the cluster's other nodes over the mesh",
  skipWhen: (_config: CloudConfig, context: any) =>
    context.dnclientEnrolled !== true ||
    !Array.isArray(context.nebulaClusterPeers) ||
    context.nebulaClusterPeers.length === 0,
  command: (_config: CloudConfig, context: any) => {
    const peers: NebulaPeer[] = context.nebulaClusterPeers;

    return [
      'command -v ping > /dev/null 2>&1 || { echo "ping isn\'t installed, so the links to other nodes weren\'t tested"; exit 0; }',
      "failed=0",
      "check() {",
      '  if ping -c 2 -W 3 -q "$2" > /dev/null 2>&1; then echo "reaches $1 at $2"; return 0; fi',
      "  failed=1",
      `  log=$(sudo journalctl -u ${SERVICE} --since "-${LINK_LOG_MINUTES} minutes" --no-pager -o cat 2> /dev/null | grep -E "vpnAddrs=\\"?\\[$2[] ]" || true)`,
      '  dead=$(printf "%s\\n" "$log" | grep -c "state:dead" || true)',
      '  relayed=$(printf "%s\\n" "$log" | grep -c "(relayed)" || true)',
      `  echo "Can't reach $1 at $2 over the mesh. In the last ${LINK_LOG_MINUTES} minutes ${SERVICE} gave up on its tunnel to it $dead times, and $relayed handshakes came through a relay." >&2`,
      "}",
      ...peers.map((peer) => `check ${quoteForShell(peer.name)} ${quoteForShell(peer.address)}`),
      `[ "$failed" = 0 ] || { echo "If the other node is up and reaches the rest, the path between the two is down: test it between their public addresses (ping, traceroute) before restarting ${SERVICE}, which hides the evidence." >&2; exit 1; }`,
    ];
  },
  output: OutputType.Raw,
};

/**
 * Check dnclient hasn't been using the cluster's own addresses.
 *
 * The cluster's tag tells Nebula never to advertise or try a pod or
 * Service address (NebulaNetwork.ts), and the API says whether a host
 * has the tag. Neither says the node is running with those settings.
 * This reads what dnclient actually did: every address it handshook
 * with or sent a handshake to, and whether any is the cluster's. One
 * that is means the tunnel can end up carrying itself, which takes
 * the link between two nodes down for as long as it lasts.
 */
const verifyUnderlayCommand: CommandSpec = {
  name: "verify-nebula-underlay",
  purpose: CommandPurpose.Verify,
  description: "Verify Nebula hasn't been using the cluster's own addresses",
  skipWhen: (_config: CloudConfig, context: any) => context.dnclientEnrolled !== true,
  command: (config: CloudConfig) => [
    `used=$(sudo journalctl -u ${SERVICE} --since "-${UNDERLAY_LOG_HOURS} hours" --no-pager -o cat 2> /dev/null | grep -i handshake | grep -oE "[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+:[0-9]+" | cut -d: -f1 | sort -u | awk -v cidrs=${quoteForShell([getClusterCidr(config), SERVICE_CIDR].join(" "))} '`,
    "  function number(ip, part) { split(ip, part, \".\"); return ((part[1] * 256 + part[2]) * 256 + part[3]) * 256 + part[4] }",
    '  BEGIN { count = split(cidrs, cidr, " ") }',
    "  {",
    "    for (i = 1; i <= count; i++) {",
    '      split(cidr[i], range, "/"); size = 2 ^ (32 - range[2])',
    "      if (int(number($1) / size) == int(number(range[1]) / size)) { print $1; next }",
    "    }",
    "  }' | tr '\\n' ' ')",
    `[ -z "$used" ] || { echo "${SERVICE} has handshaken with the cluster's own addresses in the last ${UNDERLAY_LOG_HOURS} hours: $used. The cluster tag's allow lists aren't in effect on this node, so a tunnel can end up carrying itself. Run the nebula-network bundle, then restart ${SERVICE} here." >&2; exit 1; }`,
    `echo "no pod or Service address in ${SERVICE}'s handshakes over the last ${UNDERLAY_LOG_HOURS} hours"`,
  ],
  output: OutputType.Raw,
};

// The private IPv4 ranges a LAN can be on
const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

/**
 * An IPv4 address as a number, or undefined for one that isn't.
 *
 * @param address
 * @returns
 */
function ipv4ToNumber(address: string): number | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!/^\d{1,3}$/.test(part) || octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

/**
 * A CIDR as its first address and size, or undefined for one that
 * isn't IPv4.
 *
 * @param cidr
 * @returns
 */
function parseCidr(cidr: string): { start: number; bits: number } | undefined {
  const [address, length] = cidr.split("/");
  const start = address !== undefined ? ipv4ToNumber(address) : undefined;
  const bits = Number(length);
  if (start === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32) return undefined;
  const size = 2 ** (32 - bits);
  return { start: start - (start % size), bits };
}

// Whether one range lies inside another
function within(inner: { start: number; bits: number }, outer: { start: number; bits: number }): boolean {
  return inner.bits >= outer.bits && inner.start - (inner.start % 2 ** (32 - outer.bits)) === outer.start;
}

// Whether two ranges share any address
function overlaps(one: { start: number; bits: number }, other: { start: number; bits: number }): boolean {
  return within(one, other) || within(other, one);
}

/**
 * The LAN ranges a node is on, from its interfaces' addresses: private
 * IPv4 networks on its network cards (not the mesh, not Cilium's, not
 * Docker's), as network/length. Anything overlapping the cluster's own
 * pod or Service ranges, or the mesh's, is left out.
 *
 * @param lines "interface address/length", one per line, as the node reports them
 * @param excluded ranges that are never a LAN here
 * @returns
 */
export function findLanRanges(lines: string, excluded: string[]): string[] {
  const local = asRegularExpressions(InterfaceKind.Local).map((pattern) => new RegExp(pattern));
  const private_ = PRIVATE_RANGES.map(parseCidr) as { start: number; bits: number }[];
  const never = excluded.map(parseCidr).filter((range) => range !== undefined) as { start: number; bits: number }[];
  const found = new Set<string>();

  for (const line of lines.split("\n")) {
    const [name, cidr] = line.trim().split(/\s+/);
    if (name === undefined || cidr === undefined || !local.some((pattern) => pattern.test(name))) continue;
    const range = parseCidr(cidr);
    if (range === undefined || range.bits < 8 || range.bits > 30) continue;
    if (!private_.some((allowed) => within(range, allowed))) continue;
    if (never.some((other) => overlaps(range, other))) continue;
    const start = range.start;
    found.add(`${[24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256).join(".")}/${range.bits}`);
  }

  return [...found].sort();
}

/**
 * The ranges this node's host should prefer peers' addresses in: what
 * the configuration says for the node, or the LANs found on it.
 *
 * @param context
 * @returns
 */
export function getPreferredRanges(context: any): string[] {
  const { preferredRanges } = getNodeNebulaConfig(context);
  if (Array.isArray(preferredRanges)) return preferredRanges;
  return Array.isArray(context.nebulaLanRanges) ? context.nebulaLanRanges : [];
}

/**
 * The host's own overrides with preferred_ranges set to these, or
 * taken out when there are none. Its other overrides stay as they are.
 *
 * @param existing
 * @param ranges
 * @returns
 */
export function withPreferredRanges(existing: unknown, ranges: string[]): any[] {
  const kept = (Array.isArray(existing) ? existing : []).filter((override: any) => override?.key !== "preferred_ranges");
  return ranges.length > 0 ? [...kept, { key: "preferred_ranges", value: ranges }] : kept;
}

// What the host has for preferred_ranges now, in order
function currentPreferredRanges(existing: unknown): string[] | undefined {
  const found = (Array.isArray(existing) ? existing : []).find((override: any) => override?.key === "preferred_ranges");
  return Array.isArray(found?.value) ? [...found.value].sort() : undefined;
}

/**
 * Find the private networks the node is on, from its own interfaces.
 */
const findLanRangesCommand: CommandSpec = {
  name: "find-nebula-lan-ranges",
  purpose: CommandPurpose.Inspect,
  description: "Find the LANs the node is on, for Nebula to prefer",
  command: "ip -o -4 addr show | awk '{ print $2, $4 }'",
  output: OutputType.Raw,
  saveToContext: (output: any, context: any, config: CloudConfig) => {
    const excluded = [
      getClusterCidr(config),
      SERVICE_CIDR,
      ...(Array.isArray(context.nebulaNetworkCidrs) ? context.nebulaNetworkCidrs : []),
    ];
    const ranges = findLanRanges(String(output.parsed ?? ""), excluded);
    console.log(ranges.length > 0 ? `On ${ranges.join(", ")}` : "On no private LAN");
    return { nebulaLanRanges: ranges };
  },
};

/**
 * Read the overrides set on this host itself.
 */
const getHostOverridesCommand: WebCommandSpec = {
  name: "get-nebula-host-overrides",
  purpose: CommandPurpose.Inspect,
  description: "Read the Nebula settings set on the host itself",
  url: (_config: CloudConfig, context: any) => `${DEFINED_API_URL}/v1/hosts/${context.nebulaHostID}/config-overrides`,
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  skipWhen: (_config: CloudConfig, context: any) => context.nebulaHostID === undefined,
  saveToContext: (output: any) => {
    const overrides = output.parsed?.data?.overrides;
    return { nebulaHostOverrides: Array.isArray(overrides) ? overrides : [] };
  },
};

/**
 * Have the host prefer peers' addresses on the LANs it's on, so nodes
 * at the same site talk directly. Only preferred_ranges changes: the
 * API replaces the whole list, so the host's other overrides are sent
 * back as they were.
 */
const setPreferredRangesCommand: WebCommandSpec = {
  name: "set-nebula-preferred-ranges",
  description: "Have the host prefer peers on the LANs it shares with them",
  url: (_config: CloudConfig, context: any) => `${DEFINED_API_URL}/v1/hosts/${context.nebulaHostID}/config-overrides`,
  method: "PUT",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,
  skipWhen: (_config: CloudConfig, context: any) => {
    if (context.nebulaHostID === undefined || !Array.isArray(context.nebulaHostOverrides)) return true;
    const wanted = [...getPreferredRanges(context)].sort();
    const current = currentPreferredRanges(context.nebulaHostOverrides);
    return current === undefined ? wanted.length === 0 : JSON.stringify(current) === JSON.stringify(wanted);
  },
  body: (_config: CloudConfig, context: any) => ({
    overrides: withPreferredRanges(context.nebulaHostOverrides, getPreferredRanges(context)),
  }),
  saveToContext: (output: any, context: any) => {
    const ranges = getPreferredRanges(context);
    console.log(ranges.length > 0 ? `Prefers peers on ${ranges.join(", ")}` : "Prefers no range");
    return { nebulaHostOverrides: output.parsed?.data?.overrides ?? [] };
  },
};

/**
 * Give a host that has no IPv4 address one from the network's range.
 *
 * Hosts this installer created before it asked for one have only an
 * IPv6 address, which K3s can't use to register the node. dnclient
 * picks the new address up with its next configuration, which
 * refresh-nebula-config makes it fetch.
 */
const addIPv4AddressCommand: WebCommandSpec = {
  name: "add-nebula-ipv4-address",
  description: "Give the host an IPv4 address on the mesh",
  url: (_config: CloudConfig, context: any) =>
    `${DEFINED_API_URL}/v2/hosts/${context.nebulaHostID}/ip-addresses`,
  method: "POST",
  headers: buildApiHeaders,
  explainStatus: DEFINED_API_ERRORS,

  skipWhen: (_config: CloudConfig, context: any) =>
    context.nebulaHostID === undefined
    || getIPv4Cidr(context) === undefined
    || getIPv4Address(context) !== undefined,

  body: (_config: CloudConfig, context: any) => ({ ipAddress: getIPv4Cidr(context) }),

  saveToContext: (output: any) => {
    const addresses = output.parsed?.data?.ipAddresses;
    console.log(`The host now has ${Array.isArray(addresses) ? addresses.join(", ") : "a new address"}`);
    return { nebulaIPAddresses: addresses, nebulaIPv4Added: true };
  },
};

const ENROLMENT_COMMANDS: CommandSpec[] = [
  /**
   * Find out whether this node is already on the mesh, before
   * anything is created for it.
   *
   * dnclient exits non-zero when it has nothing to report, which is
   * the answer rather than a failure, so this always succeeds and
   * says what it found.
   */
  {
    name: "check-nebula-enrollment",
    purpose: CommandPurpose.Inspect,
    description: "Check whether the node is already enrolled",
    command: [
      `if command -v ${SERVICE} > /dev/null 2>&1 && sudo ${SERVICE} info > /dev/null 2>&1`,
      'then echo "enrolled"',
      'else echo "not-enrolled"',
      "fi",
    ],
    output: OutputType.Raw,
    saveToContext: (output: any) => ({
      dnclientEnrolled: output.parsed.trim() === "enrolled",
    }),
  },

  // Which network, and what roles are on it
  findNetworkCommand,
  listRolesCommand,

  // A code to enrol with, by whichever of the two routes applies
  findHostCommand,
  createHostCommand,
  createEnrollmentCodeCommand,
  addIPv4AddressCommand,

  // The cluster's settings, on a host registered before it had them
  tagHostCommand,
  verifyHostTagCommand,

  // Nodes at the same site talk over their LAN
  findLanRangesCommand,
  getHostOverridesCommand,
  setPreferredRangesCommand,

  /**
   * Install dnclient from the Defined Networking apt repository.
   *
   * The repository is added afresh each run, which costs nothing and
   * means a node with a half-finished setup is put right rather than
   * left alone. Installing the package is skipped when it's there,
   * since that's the slow part.
   */
  {
    name: "install-dnclient",
    description: "Install dnclient from the Defined Networking repository",
    command: [
      `sudo install -m 0755 -d /etc/apt/keyrings || { echo "Couldn't create /etc/apt/keyrings" >&2; exit 1; }`,
      `sudo curl -fsSL ${APT_KEY_URL} -o ${APT_KEYRING} || { echo "Couldn't download the Defined Networking signing key from ${APT_KEY_URL}" >&2; exit 1; }`,
      `sudo chmod 0644 ${APT_KEYRING}`,
      `echo "deb [signed-by=${APT_KEYRING}] ${APT_REPO}" | sudo tee ${APT_LIST} > /dev/null`,
      `if command -v ${SERVICE} > /dev/null 2>&1`,
      `then echo "${SERVICE} is already installed"`,
      `else sudo apt-get -o DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_SECONDS} update -o Dir::Etc::sourcelist=${APT_LIST} -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 && sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_SECONDS} install -y ${SERVICE} || { echo "Couldn't install ${SERVICE}" >&2; exit 1; }`,
      "fi",
      `sudo systemctl enable --now ${SERVICE} || { echo "Couldn't start ${SERVICE}" >&2; exit 1; }`,
      // dnclient has no version subcommand, so we ask the package
      `dpkg-query -W -f='\${Version}\\n' ${SERVICE} 2>/dev/null || true`,
    ],
    output: OutputType.Raw,
  },

  /**
   * Enrol with the code the API just issued.
   *
   * The code arrives on standard input and is read into a shell
   * variable, so it isn't in the command this installer builds, isn't
   * in what SSH carries over, and isn't in any error quoting the
   * command back.
   *
   * It does still reach dnclient's own arguments, because -code is the
   * only way dnclient will take it, so for the few seconds enrolment
   * runs the code is visible in a process listing on the node. Codes
   * are single use and expire, so that window is the whole of the
   * exposure, but it's worth knowing it's there.
   */
  {
    name: "enroll-nebula-host",
    description: "Enroll the node into the Nebula network",
    skipWhen: (_config: CloudConfig, context: any) => context.dnclientEnrolled === true,
    command: [
      // Reads to end of input, and drops the trailing newline with it
      "code=$(cat)",
      '[ -n "$code" ] || { echo "No enrollment code arrived on standard input" >&2; exit 1; }',
      `sudo ${SERVICE} enroll -code "$code"`,
    ],
    stdin: (_config: CloudConfig, context: any) => {
      const { nebulaEnrollmentCode } = context;

      if (typeof nebulaEnrollmentCode !== "string" || nebulaEnrollmentCode === "") {
        throw new Error(
          "No enrollment code to enroll with. Neither creating the host nor issuing a code for the existing one produced one, so there's nothing to join the network with.",
        );
      }

      return nebulaEnrollmentCode;
    },
    output: OutputType.Raw,
  },

  /**
   * Have an enrolled node pick up an address just added to its host.
   *
   * It would on its own, the next time it fetches its configuration,
   * but restarting makes it fetch now. A node that has only just
   * enrolled was given the address with its first configuration.
   */
  {
    name: "refresh-nebula-config",
    description: "Restart dnclient so it picks up its new address",
    skipWhen: (_config: CloudConfig, context: any) =>
      context.nebulaIPv4Added !== true || context.dnclientEnrolled !== true,
    command: `sudo systemctl restart ${SERVICE} || { echo "Couldn't restart ${SERVICE} to pick up its new address" >&2; exit 1; }`,
    output: OutputType.Raw,
  },

  /**
   * Check the node is actually on the mesh.
   *
   * The service being up says nothing about whether enrolment worked,
   * so this waits for the address the API assigned to appear on an
   * interface. That only happens once dnclient has its certificate
   * and has brought the tunnel up.
   */
  {
    name: "verify-nebula-host",
    purpose: CommandPurpose.Verify,
    skipWhen: (config: CloudConfig) => !usesNebula(config),
    description: "Verify the node is on the Nebula network",
    command: (_config: CloudConfig, context: any) => {
      const addresses = Array.isArray(context.nebulaIPAddresses)
        ? context.nebulaIPAddresses
        : [];

      const checks = [
        `sudo systemctl is-active --quiet ${SERVICE} || { echo "${SERVICE} isn't running" >&2; exit 1; }`,
      ];

      // On a node that was already enrolled we have no address to look
      // for, so we ask dnclient what it thinks it is instead
      if (addresses.length === 0) {
        checks.push(
          `sudo ${SERVICE} info || { echo "${SERVICE} couldn't report its status, so the node isn't enrolled" >&2; exit 1; }`,
        );

        return checks;
      }

      // The IPv4 address is the one the cluster uses, so that's the one
      // that has to be there
      const expected = getIPv4Address(context) ?? addresses[0];
      const address = quoteForShell(expected);

      checks.push(
        waitUntil(`ip -o addr show | grep -qF ${address}`, getWaitSeconds(context, READY_TIMEOUT_SECONDS)),
        `ip -o addr show | grep -qF ${address} || { echo "The address ${expected} the network assigned never appeared on an interface, so the tunnel isn't up" >&2; exit 1; }`,
        `echo "on the mesh at ${expected}"`,
        `ip -o addr show | grep -F ${address}`,
        `sudo ${SERVICE} info || true`,
      );

      return checks;
    },
    output: OutputType.Raw,
  },

  // What only shows on the node: the links to the other nodes, and
  // the addresses dnclient has really been using
  verifyLinksCommand,
  verifyUnderlayCommand,
];

/**
 * A step that only does anything on a cluster using Nebula, on top of
 * whatever else would skip it.
 *
 * @param spec
 * @returns
 */
function onlyOnNebula(spec: CommandSpec): CommandSpec {
  const { skipWhen } = spec;
  return {
    ...spec,
    skipWhen: (config: CloudConfig, context: any, results: any) =>
      !usesNebula(config) || (skipWhen !== undefined && skipWhen(config, context, results) === true),
  };
}

/**
 * Enrolling a node, every step of it skipped unless the configuration
 * names a network. Install and add-node run this on every node, so on
 * a cluster without a mesh it has to be nothing at all: no API calls,
 * and no dnclient.
 */
export const NebulaCommands: CommandSpec[] = ENROLMENT_COMMANDS.map(onlyOnNebula);

// The enrolment steps a relay or lighthouse takes as they are: find the network and
// any registration, get a code, install dnclient, enrol, and wait for
// the mesh. What's left out is everything about being a node of the
// cluster: its role, its tag, and the LANs it shares with other nodes.
const RELAY_STEPS = [
  "check-nebula-enrollment",
  "find-nebula-network",
  "find-nebula-host",
  "create-nebula-host",
  "create-nebula-enrollment-code",
  "install-dnclient",
  "enroll-nebula-host",
  "verify-nebula-host",
];

/**
 * Check a host already registered under a relay's or lighthouse's name
 * is that kind of host, on the port the configuration gives.
 *
 * The kind is fixed when a host is made. A host that isn't a relay
 * can't be turned into one, and enrolling the machine as it is would
 * put an ordinary host on the mesh that relays nothing, with nothing
 * to say so until a link failed and stayed failed. The same goes for
 * a lighthouse nobody asks.
 *
 * @param host
 * @param context
 */
export function assertRegisteredAsItsKind(host: any, context: any): void {
  const kind = getMeshMachineKind(context);
  if (host === undefined || host === null || kind === undefined) {
    return;
  }

  const name = host.name;
  const is = kind === "relay" ? host.isRelay === true : host.isLighthouse === true;
  if (!is) {
    throw new Error(
      `The host "${name}" is registered on the network and isn't a ${kind}, and a host can't be made one after it's created. Delete it at https://admin.defined.net and run this again, or give the ${kind} another "name".`,
    );
  }

  const { listenPort } = getNodeNebulaConfig(context);
  if (host.listenPort !== undefined && host.listenPort !== listenPort) {
    throw new Error(
      `The ${kind} "${name}" is registered on UDP port ${host.listenPort}, and the configuration says ${listenPort}. Set its "listenPort" to ${host.listenPort}, or change the port at https://admin.defined.net.`,
    );
  }
}

/**
 * Check dnclient is listening on the machine's port.
 *
 * Whether the port is open from outside can't be seen from the
 * machine, and a relay or lighthouse nobody can reach does nothing.
 * This at least says dnclient took the port, and names the thing left
 * to check.
 */
const verifyListenPortCommand: CommandSpec = {
  name: "verify-nebula-listen-port",
  purpose: CommandPurpose.Verify,
  description: "Verify the machine is listening on its port",
  command: (_config: CloudConfig, context: any) => {
    const { listenPort } = getNodeNebulaConfig(context);
    const doing = getMeshMachineKind(context) === "lighthouse" ? "answering as a lighthouse" : "relaying";

    return [
      `sudo ss -ulnH 2> /dev/null | awk '{ print $4 }' | grep -qE ':${listenPort}$' || { echo "Nothing is listening on UDP port ${listenPort}, so this machine isn't ${doing}. Check ${SERVICE} is running (sudo systemctl status ${SERVICE})." >&2; exit 1; }`,
      `echo "listening on UDP ${listenPort}. It has to be open to the internet in the machine's firewall and its provider's as well, which can't be seen from here."`,
    ];
  },
  output: OutputType.Raw,
};

/**
 * A step that only does anything on a relay or a lighthouse, so
 * neither bundle can enrol a node of the cluster as something it
 * isn't.
 *
 * @param spec
 * @returns
 */
function onlyOnMeshMachine(spec: CommandSpec): CommandSpec {
  const { skipWhen } = spec;
  return {
    ...spec,
    skipWhen: (config: CloudConfig, context: any, results: any) =>
      getMeshMachineKind(context) === undefined || (skipWhen !== undefined && skipWhen(config, context, results) === true),
  };
}

/**
 * Enrolling a relay or a lighthouse: the steps a node takes to join
 * the mesh, less the ones about being a node, with a check that a
 * host found under its name is the kind it should be and one that it
 * ends up listening. The same steps serve both: which kind a machine
 * is registered as comes from the list it was read from.
 */
export const NebulaMeshMachineCommands: CommandSpec[] = [
  ...RELAY_STEPS.map((name) => {
    const step = [findNetworkCommand, findHostCommand, createHostCommand, createEnrollmentCodeCommand, ...ENROLMENT_COMMANDS].find(
      (each) => each.name === name,
    ) as CommandSpec;

    if (name !== "find-nebula-host") {
      return step;
    }

    const found = (step as WebCommandSpec).saveToContext as Function;
    return {
      ...step,
      saveToContext: (output: any, context: any, config: CloudConfig) => {
        const saved = found(output, context, config);
        assertRegisteredAsItsKind(saved.nebulaHost, context);
        return saved;
      },
    } as CommandSpec;
  }),
  verifyListenPortCommand,
].map(onlyOnMeshMachine).map(onlyOnNebula);
