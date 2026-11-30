import { describe, expect, test } from "bun:test";

import { sitesOf, type MapNode } from "./sites";
import { inCidr, nodeLinks, nodeResolver, siteLinks, TrafficWindow } from "./traffic";

const NODES: MapNode[] = [
  {
    name: "a",
    zone: "sea-th-1",
    ready: true,
    roles: [],
    annotations: {},
    addresses: ["100.100.0.1"],
    podCidrs: ["10.42.0.0/24"],
  },
  {
    name: "b",
    zone: "sea-th-1",
    ready: true,
    roles: [],
    annotations: {},
    addresses: ["100.100.0.2"],
    podCidrs: ["10.42.1.0/24"],
  },
  {
    name: "c",
    zone: "eur-de-1",
    ready: true,
    roles: [],
    annotations: {},
    addresses: ["100.100.0.3"],
    podCidrs: ["10.42.2.0/24"],
  },
];

describe("the traffic window", () => {
  test("adds up the last minute, and forgets what's older", () => {
    const window = new TrafficWindow(60);
    const start = 1_000_000_000;
    window.add({ node: "a", destination: "10.42.2.5", verdict: "forwarded" }, start);
    window.add({ node: "a", destination: "10.42.2.5", verdict: "forwarded" }, start + 30_000);
    window.add({ node: "a", destination: "10.42.2.5", verdict: "dropped" }, start + 30_000);
    expect(window.totals(start + 59_000)).toEqual([
      { node: "a", destination: "10.42.2.5", verdict: "forwarded", count: 2 },
      { node: "a", destination: "10.42.2.5", verdict: "dropped", count: 1 },
    ]);
    expect(window.totals(start + 61_000)).toEqual([
      { node: "a", destination: "10.42.2.5", verdict: "forwarded", count: 1 },
      { node: "a", destination: "10.42.2.5", verdict: "dropped", count: 1 },
    ]);
  });
});

describe("addresses", () => {
  test("are matched to nodes by their own and their pods'", () => {
    const resolve = nodeResolver(NODES);
    expect(resolve("100.100.0.2")).toBe("b");
    expect(resolve("10.42.2.77")).toBe("c");
    expect(resolve("203.0.113.9")).toBeUndefined();
    expect(resolve("fd00::1")).toBeUndefined();
  });

  test("are in a range or not", () => {
    expect(inCidr("10.42.0.255", "10.42.0.0/24")).toBe(true);
    expect(inCidr("10.42.1.0", "10.42.0.0/24")).toBe(false);
    expect(inCidr("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(inCidr("10.1.2.3", "nonsense")).toBe(false);
  });
});

describe("links", () => {
  const totals = [
    { node: "a", destination: "10.42.2.5", verdict: "forwarded" as const, count: 120 },
    { node: "a", destination: "100.100.0.3", verdict: "dropped" as const, count: 6 },
    { node: "a", destination: "10.42.1.9", verdict: "forwarded" as const, count: 60 },
    { node: "c", destination: "198.51.100.1", verdict: "forwarded" as const, count: 30 },
    { node: "b", destination: "", verdict: "forwarded" as const, entering: true, count: 12 },
  ];

  test("between nodes are rates, busiest first", () => {
    expect(nodeLinks(totals, nodeResolver(NODES), 60)).toEqual([
      { from: "a", to: "c", forwarded: 2, dropped: 0.1 },
      { from: "a", to: "b", forwarded: 1, dropped: 0 },
      { from: "c", forwarded: 0.5, dropped: 0 },
      { to: "b", forwarded: 0.2, dropped: 0 },
    ]);
  });

  test("entering the cluster is kept apart from going to an address", () => {
    const window = new TrafficWindow();
    window.add({ node: "a", destination: "", verdict: "forwarded" }, 1_000);
    window.add({ node: "a", destination: "", verdict: "forwarded", entering: true }, 1_000);
    window.add({ node: "a", destination: "", verdict: "forwarded", entering: true }, 1_500);
    expect(window.totals(2_000)).toEqual([
      { node: "a", destination: "", verdict: "forwarded", count: 1 },
      { node: "a", destination: "", verdict: "forwarded", entering: true, count: 2 },
    ]);
  });

  test("between sites add their nodes' up, within a site included", () => {
    const links = siteLinks(nodeLinks(totals, nodeResolver(NODES), 60), sitesOf(NODES));
    expect(links).toEqual([
      { from: "sea-th-1", to: "eur-de-1", forwarded: 2, dropped: 0.1 },
      { from: "sea-th-1", to: "sea-th-1", forwarded: 1, dropped: 0 },
      { from: "eur-de-1", forwarded: 0.5, dropped: 0 },
      { to: "sea-th-1", forwarded: 0.2, dropped: 0 },
    ]);
  });
});
