/**
 * @file
 * Traffic between the cluster's nodes, from Hubble's flows, as rates
 * over the last minute.
 *
 * Each flow is counted once: as Hubble saw it leave, on the node it
 * left from, and not as a reply. Hubble sees a flow between two nodes
 * at both ends, and a connection's replies come back the other way, so
 * counting every sighting would double the first and blur which way
 * traffic goes.
 *
 * What's kept is a count per second for each (node it left, address it
 * went to, verdict). The address is matched to a node only when the map
 * is asked for, with the nodes the person asking can list: by the
 * node's own addresses, or the range its pods are given. One that
 * matches neither is outside the cluster. Nothing but these counts
 * leaves the server: no pod names, no addresses.
 *
 * Traffic entering the cluster is counted too, as a flow with no
 * address: where it came in, not where from. Visitors reach the cluster
 * through the Cilium Gateway's Envoy on a node, and what Hubble sees is
 * Envoy passing each request on to a pod, from the identity Cilium
 * keeps for that (./hubble.ts). Each such flow is both a link from that
 * node to the pod and traffic that entered the cluster at that node.
 *
 * These are flow events, not bytes. Hubble doesn't count bytes, so the
 * map shows how busy a link is, not how much it carries.
 */
import type { MapNode, Site } from "./sites";

export type Verdict = "forwarded" | "dropped";

/**
 * A flow as it's counted.
 */
export interface FlowRecord {
  // The node it left
  node: string;
  // The address it went to
  destination: string;
  verdict: Verdict;
  // That it came into the cluster at the node, rather than going to the
  // address: such a flow has no address
  entering?: boolean;
}

// What the map shows a minute of
export const WINDOW_SECONDS = 60;

// Distinct (node, address, verdict) kept a second, so a scan of a
// whole network can't grow this without end. The rest are counted
// together, as going outside the cluster.
const MAX_KEYS_PER_SECOND = 5000;
const OVERFLOW_ADDRESS = "";

// Between a key's parts: no node name or address has one
const SEPARATOR = "\u0000";

// A key's last part, for traffic entering the cluster
const ENTERING = "in";

/**
 * Counts of flows a second, over the last minute.
 */
export class TrafficWindow {
  private readonly seconds = new Map<number, Map<string, number>>();

  /**
   * @param length how many seconds it covers
   */
  constructor(private readonly length: number = WINDOW_SECONDS) {}

  /**
   * Count a flow.
   *
   * @param flow
   * @param at milliseconds since the epoch
   */
  add(flow: FlowRecord, at: number = Date.now()): void {
    const second = Math.floor(at / 1000);
    let bucket = this.seconds.get(second);
    if (bucket === undefined) {
      bucket = new Map();
      this.seconds.set(second, bucket);
      this.prune(second);
    }
    const entering = flow.entering ? ENTERING : "";
    let key = [flow.node, flow.destination, flow.verdict, entering].join(SEPARATOR);
    if (!bucket.has(key) && bucket.size >= MAX_KEYS_PER_SECOND) {
      key = [flow.node, OVERFLOW_ADDRESS, flow.verdict, entering].join(SEPARATOR);
    }
    bucket.set(key, (bucket.get(key) ?? 0) + 1);
  }

  /**
   * Every count in the window, added up.
   *
   * @param now milliseconds since the epoch
   * @returns
   */
  totals(now: number = Date.now()): Array<FlowRecord & { count: number }> {
    const second = Math.floor(now / 1000);
    this.prune(second);
    const totals = new Map<string, number>();
    for (const [at, bucket] of this.seconds) {
      if (at > second) continue;
      for (const [key, count] of bucket) {
        totals.set(key, (totals.get(key) ?? 0) + count);
      }
    }
    return [...totals].map(([key, count]) => {
      const [node = "", destination = "", verdict, entering] = key.split(SEPARATOR);
      return {
        node,
        destination,
        verdict: verdict as Verdict,
        ...(entering === ENTERING && { entering: true }),
        count,
      };
    });
  }

  private prune(second: number): void {
    for (const at of this.seconds.keys()) {
      if (at <= second - this.length) this.seconds.delete(at);
    }
  }
}

/**
 * An IPv4 address as a number, or nothing for anything else.
 *
 * @param address
 * @returns
 */
function ipv4(address: string): number | undefined {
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
 * Whether an address is in a CIDR range. IPv4 only; anything else
 * isn't.
 *
 * @param address
 * @param cidr
 * @returns
 */
export function inCidr(address: string, cidr: string): boolean {
  const [base = "", bits = ""] = cidr.split("/");
  const value = ipv4(address);
  const start = ipv4(base);
  const length = Number(bits);
  if (value === undefined || start === undefined || !Number.isInteger(length) || length < 0 || length > 32) {
    return false;
  }
  const size = 2 ** (32 - length);
  return Math.floor(value / size) === Math.floor(start / size);
}

/**
 * Which node an address is: one of its own, or in its pods' range.
 *
 * @param nodes
 * @returns a lookup, giving nothing for an address outside the cluster
 */
export function nodeResolver(nodes: MapNode[]): (address: string) => string | undefined {
  const own = new Map<string, string>();
  for (const node of nodes) {
    for (const address of node.addresses) own.set(address, node.name);
  }
  const cache = new Map<string, string | undefined>();
  return (address) => {
    if (own.has(address)) return own.get(address);
    if (cache.has(address)) return cache.get(address);
    const found = nodes.find((node) => node.podCidrs.some((cidr) => inCidr(address, cidr)))?.name;
    cache.set(address, found);
    return found;
  };
}

/**
 * Traffic from one node to another, out of the cluster, or into it, a
 * second.
 */
export interface NodeLink {
  // A node, or nothing for outside the cluster
  from?: string;
  // A node, or nothing for outside the cluster
  to?: string;
  forwarded: number;
  dropped: number;
}

/**
 * A link's ends, leaving out one that's outside the cluster.
 *
 * @param from
 * @param to
 * @returns
 */
function ends(from: string | undefined, to: string | undefined): { from?: string; to?: string } {
  return { ...(from !== undefined && { from }), ...(to !== undefined && { to }) };
}

/**
 * The window's counts as rates between nodes.
 *
 * @param totals
 * @param resolve
 * @param seconds what the totals are over
 * @returns largest first
 */
export function nodeLinks(
  totals: Array<FlowRecord & { count: number }>,
  resolve: (address: string) => string | undefined,
  seconds: number = WINDOW_SECONDS,
): NodeLink[] {
  const links = new Map<string, NodeLink>();
  for (const total of totals) {
    const [from, to] = total.entering
      ? [undefined, total.node]
      : [total.node, total.destination === OVERFLOW_ADDRESS ? undefined : resolve(total.destination)];
    const key = `${from ?? ""}${SEPARATOR}${to ?? ""}`;
    const link = links.get(key) ?? { ...ends(from, to), forwarded: 0, dropped: 0 };
    link[total.verdict] += total.count / seconds;
    links.set(key, link);
  }
  return [...links.values()].sort((a, b) => b.forwarded + b.dropped - (a.forwarded + a.dropped));
}

/**
 * Traffic between sites, within one, out of the cluster or into it.
 */
export interface SiteLink {
  // A site, or nothing for outside the cluster
  from?: string;
  // A site, or nothing for outside the cluster
  to?: string;
  forwarded: number;
  dropped: number;
}

/**
 * Node links added up by the sites the nodes are in. A node that isn't
 * in any site the person can see is left out.
 *
 * @param links
 * @param sites
 * @returns largest first
 */
export function siteLinks(links: NodeLink[], sites: Site[]): SiteLink[] {
  const siteOf = new Map<string, string>();
  for (const site of sites) {
    for (const node of site.nodes) siteOf.set(node.name, site.id);
  }
  const totals = new Map<string, SiteLink>();
  for (const link of links) {
    const from = link.from === undefined ? undefined : siteOf.get(link.from);
    const to = link.to === undefined ? undefined : siteOf.get(link.to);
    // An end that's a node in no site the person can see
    if ((link.from !== undefined && from === undefined) || (link.to !== undefined && to === undefined)) continue;
    const key = `${from ?? ""}${SEPARATOR}${to ?? ""}`;
    const total = totals.get(key) ?? { ...ends(from, to), forwarded: 0, dropped: 0 };
    total.forwarded += link.forwarded;
    total.dropped += link.dropped;
    totals.set(key, total);
  }
  return [...totals.values()].sort((a, b) => b.forwarded + b.dropped - (a.forwarded + a.dropped));
}
