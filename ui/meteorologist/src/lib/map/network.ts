/**
 * @file
 * The network map's data: the sites, and the traffic between them and
 * their nodes over the last minute.
 *
 * Only for people who can list nodes, which listMapNodes asks the
 * cluster as them, so the traffic, counted for the whole process, goes
 * only where the nodes it's matched to could be seen anyway. The
 * traffic comes from Hubble Relay (./hubble.ts), from made-up rates in
 * fixtures mode, or from nowhere when no relay is set, when the map
 * shows only where the nodes are.
 */
import "server-only";

import { getHubbleRelay, getKubeMode } from "../config";
import type { KubeClient } from "../kube/client";
import { hubbleTraffic, type StreamState } from "./hubble";
import { sitesOf, type Site } from "./sites";
import {
  nodeLinks,
  nodeResolver,
  siteLinks,
  WINDOW_SECONDS,
  type FlowRecord,
  type NodeLink,
  type SiteLink,
} from "./traffic";

/**
 * Everything the map draws.
 */
export interface NetworkMap {
  sites: Site[];
  siteLinks: SiteLink[];
  nodeLinks: NodeLink[];
  traffic: {
    // Where it comes from: nowhere when no relay is set
    source: "hubble" | "fixtures" | "none";
    // How many seconds the rates are over: less than a minute while the
    // stream is new
    seconds: number;
    state?: StreamState;
  };
  // When it was put together, milliseconds since the epoch
  at: number;
}

// Each fixture node's address, and the rates between them: a base and
// how far it swings, so the map moves
const FIXTURE_RATES: Array<[from: string, to: string, base: number, swing: number]> = [
  ["fra-1", "10.42.1.9", 18, 8],
  ["sea-1", "10.42.0.7", 9, 4],
  ["sea-1", "10.42.2.3", 30, 12],
  ["sea-2", "10.42.1.4", 22, 10],
  ["nyc-1", "10.42.0.5", 6, 3],
  ["fra-1", "10.42.3.2", 4, 2],
  ["fra-1", "203.0.113.10", 12, 6],
  ["nyc-1", "198.51.100.7", 3, 2],
  ["sea-2", "10.42.2.8", 6, 3],
  ["sea-1", "203.0.113.40", 2, 1],
];

// Traffic entering the cluster at each fixture gateway: a base and swing
const FIXTURE_ENTERING: Array<[node: string, base: number, swing: number]> = [
  ["fra-1", 14, 6],
  ["nyc-1", 5, 3],
];

/**
 * A minute of made-up flows, changing with the time.
 *
 * @param now
 * @returns
 */
function fixtureTotals(now: number): Array<FlowRecord & { count: number }> {
  const phase = now / 20_000;
  return FIXTURE_RATES.flatMap(([node, destination, base, swing], index) => {
    const rate = Math.max(0, base + swing * Math.sin(phase + index));
    const flows: Array<FlowRecord & { count: number }> = [
      { node, destination, verdict: "forwarded", count: Math.round(rate * WINDOW_SECONDS) },
    ];
    // One link with something dropped, to show what that looks like
    if (index === 3) flows.push({ node, destination, verdict: "dropped", count: 18 });
    return flows;
  }).concat(
    FIXTURE_ENTERING.map(([node, base, swing], index) => ({
      node,
      destination: "",
      verdict: "forwarded" as const,
      entering: true,
      count: Math.round(Math.max(0, base + swing * Math.sin(phase + index * 2)) * WINDOW_SECONDS),
    })),
  );
}

/**
 * The map, as the person asking may see it.
 *
 * @param kube their client: a 403 listing nodes is theirs to have
 * @returns
 */
export async function getNetworkMap(kube: KubeClient): Promise<NetworkMap> {
  const nodes = await kube.listMapNodes();
  const sites = sitesOf(nodes);
  const now = Date.now();

  let totals: Array<FlowRecord & { count: number }> = [];
  let traffic: NetworkMap["traffic"] = { source: "none", seconds: WINDOW_SECONDS };
  const relay = getHubbleRelay();
  if (getKubeMode() === "fixtures") {
    totals = fixtureTotals(now);
    traffic = { source: "fixtures", seconds: WINDOW_SECONDS };
  } else if (relay !== undefined) {
    const { window, state } = hubbleTraffic(relay);
    totals = window.totals(now);
    // A stream opened a moment ago has less than a minute to go on
    const seconds =
      state.since === undefined ? WINDOW_SECONDS : Math.min(WINDOW_SECONDS, Math.max(1, (now - state.since) / 1000));
    traffic = { source: "hubble", seconds, state };
  }

  const links = nodeLinks(totals, nodeResolver(nodes), traffic.seconds);
  return { sites, siteLinks: siteLinks(links, sites), nodeLinks: links, traffic, at: now };
}
