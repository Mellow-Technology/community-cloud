/**
 * @file
 * The world's land and outline as SVG paths, drawn once on the server.
 *
 * Natural Earth's 1:110m land, from world-atlas, which is public
 * domain: no tile server, no API key, and only two path strings reach
 * the browser rather than the atlas.
 */
import "server-only";

import { geoPath } from "d3-geo";
import { feature } from "topojson-client";
import type { GeometryCollection, Topology } from "topojson-specification";
import land from "world-atlas/land-110m.json";

import { mapProjection } from "./projection";

let drawn: { land: string; sphere: string } | undefined = undefined;

/**
 * @returns the land, and the outline of the Earth, as SVG paths
 */
export function worldPaths(): { land: string; sphere: string } {
  if (drawn === undefined) {
    const topology = land as unknown as Topology<{ land: GeometryCollection }>;
    const path = geoPath(mapProjection());
    drawn = {
      land: path(feature(topology, topology.objects.land)) ?? "",
      sphere: path({ type: "Sphere" }) ?? "",
    };
  }
  return drawn;
}
