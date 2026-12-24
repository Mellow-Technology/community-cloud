/**
 * @file
 * The mesh's relay machines, which are not nodes of the cluster.
 *
 * Two nodes that can't reach each other directly can still talk
 * through a third machine both of them reach: a Nebula relay. Defined
 * Networking's managed lighthouse relays for every network, from one
 * place. When a node loses the path to that place as well, a link
 * between two nodes dies though both are up and both reach everything
 * else. Relays of the cluster's own, somewhere else, are the way round.
 *
 * A node can't double as one. A host is made a relay when it's
 * created and can't be turned into one after, and a relay doesn't use
 * relays itself, so a node that relayed would lose its own way round a
 * dead link. So relays are small machines of their own, with a public
 * address and one UDP port open, and nothing of the cluster on them:
 * no K3s, no role on the mesh, and not the cluster's tag.
 *
 * Everything else in the installer works on the configuration's
 * nodes. Rather than teach every part of a run about a second kind of
 * machine, the relays are presented as a configuration of their own
 * whose nodes they are: the same connections, the same lock step and
 * the same reporting, with only the bundle differing. A bundle says
 * it's for relays (bundles.ts), and a run of it is given this
 * configuration in place of the cluster's.
 *
 * Lighthouses of the cluster's own are here too, for the same reason
 * and by the same means. A lighthouse is where hosts ask how to find
 * each other, and a node that can't reach one can't make a new link
 * to anything. The managed one being in a single place, a node cut
 * off from that place is cut off from all of them. Unlike a relay, a
 * lighthouse has to be told where it can be found, since it's what
 * the others would have asked. By default a network's lighthouses
 * relay as well ("Use lighthouses as relays" in its settings), so one
 * machine made a lighthouse does both jobs until there are relays
 * enough to turn that off. A host can't be registered as both.
 */
import CloudConfig from "./CloudConfig.ts";

// Nebula's usual port, and the one Defined Networking suggests for a
// relay. One number to open on every relay's firewall.
export const DEFAULT_RELAY_PORT = 4242;

// The UDP ports there are
const HIGHEST_PORT = 65535;

/**
 * A relay or a lighthouse, as the configuration writes it under
 * "network.nebula.relays" or "network.nebula.lighthouses".
 *
 * - name: what to call it, and the host it's registered as
 * - address, username, keyFile, port: how to reach it over SSH, as for
 *   a node
 * - listenPort: the UDP port it listens on
 * - staticAddresses: where other hosts find it, as host:port. For a
 *   relay, when the lighthouses shouldn't be left to say; for a
 *   lighthouse, when it isn't "address" on its port
 */
export interface RelayConfig {
  name: string;
  address: string;
  username?: string;
  keyFile?: string;
  port?: number;
  listenPort?: number;
  staticAddresses?: string[];
}

/**
 * The two kinds of machine the mesh has that aren't nodes.
 */
export type MeshMachineKind = "relay" | "lighthouse";

// Where each kind is listed under "network.nebula"
const LISTS: Record<MeshMachineKind, string> = { relay: "relays", lighthouse: "lighthouses" };

/**
 * One kind's list as the configuration has it, or none.
 *
 * @param config
 * @param kind
 * @returns
 */
function readList(config: CloudConfig, kind: MeshMachineKind): RelayConfig[] {
  const list = config.getNetworkSection("nebula")[LISTS[kind]];

  if (list === undefined || list === null) {
    return [];
  }

  if (!Array.isArray(list)) {
    throw new Error(`"network.nebula.${LISTS[kind]}" has to be a list of machines, each with a "name" and an "address".`);
  }

  return list;
}

/**
 * The machines of one kind a configuration names, checked against the
 * nodes and against the machines of both kinds.
 *
 * @param config
 * @param kind
 * @returns
 */
function getMeshMachines(config: CloudConfig, kind: MeshMachineKind): RelayConfig[] {
  const nodes = config.getConfig().nodes;
  const taken = new Set<string>(
    (Array.isArray(nodes) ? nodes : []).map((node: any) => String(node?.name).toLowerCase()),
  );

  // Both lists are read whichever was asked for: a name is one host
  // on the network, so it can't be a relay and a lighthouse as well
  for (const each of ["relay", "lighthouse"] as MeshMachineKind[]) {
    for (const machine of readList(config, each)) {
      const name = machine?.name;

      if (typeof name !== "string" || name === "" || typeof machine.address !== "string" || machine.address === "") {
        throw new Error(`Every machine under "network.nebula.${LISTS[each]}" needs a "name" and an "address".`);
      }

      // A relay doesn't use relays, so a node that became one would
      // lose its own way round a dead link, and the host a node is
      // registered as can't be turned into either kind anyway
      if (taken.has(name.toLowerCase())) {
        throw new Error(
          `"${name}" is under "network.nebula.${LISTS[each]}" and is also a node, or listed twice among the relays and lighthouses. A ${each} has to be a machine of its own, registered once: a node that relayed would have no relay to fall back on itself.`,
        );
      }
      taken.add(name.toLowerCase());

      const port = machine.listenPort;
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > HIGHEST_PORT)) {
        throw new Error(`The ${each} "${name}" has "listenPort" ${JSON.stringify(port)}, which isn't a UDP port. Leave it out for ${DEFAULT_RELAY_PORT}.`);
      }

      const found = machine.staticAddresses;
      if (found !== undefined && (!Array.isArray(found) || found.some((address) => typeof address !== "string" || address === ""))) {
        throw new Error(`The ${each} "${name}" has "staticAddresses" that isn't a list of addresses, each as host:port.`);
      }
    }
  }

  return readList(config, kind);
}

/**
 * The relays a configuration names, checked.
 *
 * @param config
 * @returns
 */
export function getRelays(config: CloudConfig): RelayConfig[] {
  return getMeshMachines(config, "relay");
}

/**
 * The lighthouses a configuration names, checked.
 *
 * @param config
 * @returns
 */
export function getLighthouses(config: CloudConfig): RelayConfig[] {
  return getMeshMachines(config, "lighthouse");
}

/**
 * The cluster's configuration with its relays standing where its
 * nodes were, for running a relay bundle on them.
 *
 * Each relay becomes a node that asks the mesh to register it as a
 * relay on its port. It's marked as one, which is what the relay
 * bundle's steps look for before doing anything, so they can't run on
 * a node of the cluster by mistake.
 *
 * @param config
 * @returns
 */
export function asRelayFleet(config: CloudConfig): CloudConfig {
  return asMeshFleet(config, "relay");
}

/**
 * The cluster's configuration with its lighthouses standing where its
 * nodes were, for running the lighthouse bundle on them.
 *
 * A lighthouse has to say where it's found, and the others can't ask
 * a lighthouse where a lighthouse is. Left out, it's the address the
 * installer reaches the machine at, on its port: a lighthouse needs a
 * public address, and that's the one the configuration already has.
 *
 * @param config
 * @returns
 */
export function asLighthouseFleet(config: CloudConfig): CloudConfig {
  return asMeshFleet(config, "lighthouse");
}

/**
 * The cluster's configuration with one kind of mesh machine standing
 * where its nodes were.
 *
 * @param config
 * @param kind
 * @returns
 */
export function asMeshFleet(config: CloudConfig, kind: MeshMachineKind): CloudConfig {
  const machines = getMeshMachines(config, kind);

  if (machines.length === 0) {
    throw new Error(
      `This configuration names no ${LISTS[kind]}. List them under "network.nebula.${LISTS[kind]}", each with a "name" and an "address".`,
    );
  }

  return new CloudConfig({
    ...config.getConfig(),
    nodes: machines.map((machine) => {
      const listenPort = machine.listenPort ?? DEFAULT_RELAY_PORT;
      const staticAddresses =
        machine.staticAddresses ?? (kind === "lighthouse" ? [`${machine.address}:${listenPort}`] : undefined);

      return {
        name: machine.name,
        address: machine.address,
        ...(machine.username !== undefined ? { username: machine.username } : {}),
        ...(machine.keyFile !== undefined ? { keyFile: machine.keyFile } : {}),
        ...(machine.port !== undefined ? { port: machine.port } : {}),
        meshMachine: kind,
        nebula: {
          ...(kind === "relay" ? { isRelay: true } : { isLighthouse: true }),
          listenPort,
          ...(staticAddresses !== undefined ? { staticAddresses } : {}),
        },
      };
    }),
  });
}

/**
 * Which kind of mesh machine is being worked on, or neither for a
 * node of the cluster.
 *
 * @param context
 * @returns
 */
export function getMeshMachineKind(context: any): MeshMachineKind | undefined {
  const kind = context?.node?.meshMachine;
  return kind === "relay" || kind === "lighthouse" ? kind : undefined;
}

/**
 * Whether the machine being worked on is one of the relays.
 *
 * @param context
 * @returns
 */
export function isRelay(context: any): boolean {
  return getMeshMachineKind(context) === "relay";
}
