import { describe, expect, test } from "bun:test";

import {
  countryOf,
  LATITUDE_ANNOTATION,
  LONGITUDE_ANNOTATION,
  SITE_NAME_ANNOTATION,
  sitesOf,
  type MapNode,
} from "./sites";

/**
 * @param name
 * @param zone
 * @param changes
 * @returns
 */
function node(name: string, zone: string | undefined, changes: Partial<MapNode> = {}): MapNode {
  return { name, zone, ready: true, roles: [], annotations: {}, addresses: [], podCidrs: [], ...changes };
}

describe("sites", () => {
  test("are zones, with their nodes", () => {
    const sites = sitesOf([node("b", "sea-th-1"), node("a", "sea-th-1"), node("c", "eur-de-1")]);
    expect(sites.map((site) => [site.id, site.nodes.map((each) => each.name)])).toEqual([
      ["eur-de-1", ["c"]],
      ["sea-th-1", ["a", "b"]],
    ]);
  });

  test("are placed by their country when nobody says where, and say so", () => {
    const [site] = sitesOf([node("a", "sea-th-1")]);
    expect(site?.coordinates).toEqual({ lat: 15.9, lng: 100.9 });
    expect(site?.approximate).toBe(true);
    expect(site?.name).toBe("Thailand (sea-th-1)");
    expect(countryOf("nam-us-1")).toBe("us");
    expect(countryOf("mob")).toBeUndefined();
  });

  test("are placed by their annotations, rounded to about 10 km", () => {
    const [site] = sitesOf([
      node("a", "sea-th-1", {
        annotations: {
          [LATITUDE_ANNOTATION]: "13.7563",
          [LONGITUDE_ANNOTATION]: "100.5018",
          [SITE_NAME_ANNOTATION]: "Bangkok",
        },
      }),
    ]);
    expect(site).toMatchObject({ name: "Bangkok", coordinates: { lat: 13.8, lng: 100.5 }, approximate: false });
  });

  test("ignore coordinates that aren't places", () => {
    const [site] = sitesOf([
      node("a", "sea-th-1", { annotations: { [LATITUDE_ANNOTATION]: "95", [LONGITUDE_ANNOTATION]: "1" } }),
    ]);
    expect(site?.approximate).toBe(true);
  });

  test("can't be placed without a zone or coordinates", () => {
    const [site] = sitesOf([node("lonely", undefined)]);
    expect(site).toMatchObject({ id: "lonely", name: "lonely", coordinates: undefined });
  });
});
