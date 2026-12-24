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
 */
import CloudConfig from "./CloudConfig.ts";

// Nebula's usual port, and the one Defined Networking suggests for a
// relay. One number to open on every relay's firewall.
export const DEFAULT_RELAY_PORT = 4242;

// The UDP ports there are
const HIGHEST_PORT = 65535;

/**
 * A relay, as the configuration writes it under
 * "network.nebula.relays".
 *
 * - name: what to call it, and the host it's registered as
 * - address, username, keyFile, port: how to reach it over SSH, as for
 *   a node
 * - listenPort: the UDP port it relays on
 * - staticAddresses: where other hosts find it, as host:port, when the
 *   lighthouse shouldn't be left to say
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
 * The relays a configuration names, checked.
 *
 * @param config
 * @returns
 */
export function getRelays(config: CloudConfig): RelayConfig[] {
  const { relays } = config.getNetworkSection("nebula");

  if (relays === undefined || relays === null) {
    return [];
  }

  if (!Array.isArray(relays)) {
    throw new Error('"network.nebula.relays" has to be a list of machines, each with a "name" and an "address".');
  }

  const nodes = config.getConfig().nodes;
  const taken = new Set<string>(
    (Array.isArray(nodes) ? nodes : []).map((node: any) => String(node?.name).toLowerCase()),
  );

  for (const relay of relays) {
    const name = relay?.name;

    if (typeof name !== "string" || name === "" || typeof relay.address !== "string" || relay.address === "") {
      throw new Error('Every machine under "network.nebula.relays" needs a "name" and an "address".');
    }

    // A relay doesn't use relays, so a node that became one would lose
    // its own way round a dead link, and the host a node is registered
    // as can't be turned into a relay anyway
    if (taken.has(name.toLowerCase())) {
      throw new Error(
        `"${name}" is under "network.nebula.relays" and is also a node, or another relay. A relay has to be a machine of its own: a node that relayed would have no relay to fall back on itself.`,
      );
    }
    taken.add(name.toLowerCase());

    const port = relay.listenPort;
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > HIGHEST_PORT)) {
      throw new Error(`The relay "${name}" has "listenPort" ${JSON.stringify(port)}, which isn't a UDP port. Leave it out for ${DEFAULT_RELAY_PORT}.`);
    }
  }

  return relays;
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
  const relays = getRelays(config);

  if (relays.length === 0) {
    throw new Error(
      'This configuration names no relays. List them under "network.nebula.relays", each with a "name" and an "address".',
    );
  }

  return new CloudConfig({
    ...config.getConfig(),
    nodes: relays.map((relay) => ({
      name: relay.name,
      address: relay.address,
      ...(relay.username !== undefined ? { username: relay.username } : {}),
      ...(relay.keyFile !== undefined ? { keyFile: relay.keyFile } : {}),
      ...(relay.port !== undefined ? { port: relay.port } : {}),
      relay: true,
      nebula: {
        isRelay: true,
        listenPort: relay.listenPort ?? DEFAULT_RELAY_PORT,
        ...(relay.staticAddresses !== undefined ? { staticAddresses: relay.staticAddresses } : {}),
      },
    })),
  });
}

/**
 * Whether the machine being worked on is one of the relays.
 *
 * @param context
 * @returns
 */
export function isRelay(context: any): boolean {
  return context?.node?.relay === true;
}
