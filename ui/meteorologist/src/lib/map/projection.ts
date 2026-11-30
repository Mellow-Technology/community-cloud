/**
 * @file
 * The map's projection, shared by the server, which draws the land,
 * and the browser, which draws the sites and traffic over it.
 *
 * Equal Earth, flat: a globe can't show Thailand, Germany and the
 * United States at once, and a cluster spanning them is the point.
 */
import { geoEqualEarth, type GeoProjection } from "d3-geo";

// The SVG's own units; it scales to fit the page
export const MAP_WIDTH = 960;
export const MAP_HEIGHT = 470;

/**
 * @returns the projection, fitted to the map
 */
export function mapProjection(): GeoProjection {
  return geoEqualEarth().fitExtent(
    [
      [4, 4],
      [MAP_WIDTH - 4, MAP_HEIGHT - 4],
    ],
    { type: "Sphere" },
  );
}
