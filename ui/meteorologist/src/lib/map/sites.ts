/**
 * @file
 * Where the cluster's nodes are, as sites on a map.
 *
 * A site is a zone: every node has topology.kubernetes.io/zone from its
 * "zone" in the installer's configuration, such as sea-th-1, so nodes
 * in one place share one. Where a site is comes from its nodes'
 * location annotations, when someone has put them there, and otherwise
 * from the country in the zone's name (th, de, us), which is marked
 * approximate: the middle of a country, not the building.
 *
 * Coordinates are rounded to a tenth of a degree, about 10 km, either
 * way. Plenty of these machines are in people's homes, and a map of
 * where their owners live isn't what anyone asked for.
 */

// Kubernetes' own labels for where a node is
export const REGION_LABEL = "topology.kubernetes.io/region";
export const ZONE_LABEL = "topology.kubernetes.io/zone";

// Where a node is, when someone has said, in degrees
export const LATITUDE_ANNOTATION = "location.community-cloud.technology/latitude";
export const LONGITUDE_ANNOTATION = "location.community-cloud.technology/longitude";
// What the site is called, such as Bangkok
export const SITE_NAME_ANNOTATION = "location.community-cloud.technology/site";

// About 10 km: enough to tell sites apart on a world map, and no closer
const PRECISION = 10;

/**
 * A node, as the map needs it. Addresses are what traffic is matched
 * to it by: its own, and the range its pods are given.
 */
export interface MapNode {
  name: string;
  zone?: string;
  region?: string;
  ready: boolean;
  roles: string[];
  annotations: Record<string, string>;
  addresses: string[];
  podCidrs: string[];
}

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * A place nodes are, and what's known about where it is.
 */
export interface Site {
  // The zone, or the node's own name for one without a zone
  id: string;
  name: string;
  region?: string;
  // Nothing when it can't be placed at all
  coordinates?: Coordinates;
  // Placed by its country rather than by anyone saying where it is
  approximate: boolean;
  nodes: Array<{ name: string; ready: boolean; roles: string[] }>;
}

// The middle of each country a zone's name may give, near enough to
// put a site in the right place on a world map. ISO 3166 codes.
const COUNTRIES: Record<string, Coordinates & { name: string }> = {
  ar: { lat: -34.6, lng: -64.0, name: "Argentina" },
  at: { lat: 47.6, lng: 14.1, name: "Austria" },
  au: { lat: -25.3, lng: 133.8, name: "Australia" },
  be: { lat: 50.6, lng: 4.6, name: "Belgium" },
  br: { lat: -10.8, lng: -52.9, name: "Brazil" },
  ca: { lat: 56.1, lng: -106.3, name: "Canada" },
  ch: { lat: 46.8, lng: 8.2, name: "Switzerland" },
  cl: { lat: -35.7, lng: -71.5, name: "Chile" },
  cn: { lat: 35.9, lng: 104.2, name: "China" },
  co: { lat: 4.6, lng: -74.3, name: "Colombia" },
  cz: { lat: 49.8, lng: 15.5, name: "Czechia" },
  de: { lat: 51.2, lng: 10.5, name: "Germany" },
  dk: { lat: 56.3, lng: 9.5, name: "Denmark" },
  eg: { lat: 26.8, lng: 30.8, name: "Egypt" },
  es: { lat: 40.5, lng: -3.7, name: "Spain" },
  fi: { lat: 61.9, lng: 25.7, name: "Finland" },
  fr: { lat: 46.2, lng: 2.2, name: "France" },
  gb: { lat: 55.4, lng: -3.4, name: "United Kingdom" },
  gh: { lat: 7.9, lng: -1.0, name: "Ghana" },
  gr: { lat: 39.1, lng: 21.8, name: "Greece" },
  hk: { lat: 22.4, lng: 114.1, name: "Hong Kong" },
  id: { lat: -0.8, lng: 113.9, name: "Indonesia" },
  ie: { lat: 53.4, lng: -8.2, name: "Ireland" },
  il: { lat: 31.0, lng: 34.9, name: "Israel" },
  in: { lat: 20.6, lng: 79.0, name: "India" },
  it: { lat: 41.9, lng: 12.6, name: "Italy" },
  jp: { lat: 36.2, lng: 138.3, name: "Japan" },
  ke: { lat: -0.0, lng: 37.9, name: "Kenya" },
  kh: { lat: 12.6, lng: 105.0, name: "Cambodia" },
  kr: { lat: 35.9, lng: 127.8, name: "South Korea" },
  la: { lat: 19.9, lng: 102.5, name: "Laos" },
  mm: { lat: 21.9, lng: 95.9, name: "Myanmar" },
  mx: { lat: 23.6, lng: -102.6, name: "Mexico" },
  my: { lat: 4.2, lng: 102.0, name: "Malaysia" },
  ng: { lat: 9.1, lng: 8.7, name: "Nigeria" },
  nl: { lat: 52.1, lng: 5.3, name: "Netherlands" },
  no: { lat: 60.5, lng: 8.5, name: "Norway" },
  nz: { lat: -40.9, lng: 174.9, name: "New Zealand" },
  pe: { lat: -9.2, lng: -75.0, name: "Peru" },
  ph: { lat: 12.9, lng: 121.8, name: "Philippines" },
  pl: { lat: 51.9, lng: 19.1, name: "Poland" },
  pt: { lat: 39.4, lng: -8.2, name: "Portugal" },
  ro: { lat: 45.9, lng: 25.0, name: "Romania" },
  ru: { lat: 61.5, lng: 105.3, name: "Russia" },
  sa: { lat: 23.9, lng: 45.1, name: "Saudi Arabia" },
  se: { lat: 60.1, lng: 18.6, name: "Sweden" },
  sg: { lat: 1.4, lng: 103.8, name: "Singapore" },
  th: { lat: 15.9, lng: 100.9, name: "Thailand" },
  tr: { lat: 39.0, lng: 35.2, name: "Türkiye" },
  tw: { lat: 23.7, lng: 121.0, name: "Taiwan" },
  ua: { lat: 48.4, lng: 31.2, name: "Ukraine" },
  ae: { lat: 23.4, lng: 53.8, name: "United Arab Emirates" },
  us: { lat: 39.8, lng: -98.6, name: "United States" },
  vn: { lat: 14.1, lng: 108.3, name: "Vietnam" },
  za: { lat: -30.6, lng: 22.9, name: "South Africa" },
};

/**
 * A coordinate rounded to the map's precision.
 *
 * @param degrees
 * @returns
 */
function round(degrees: number): number {
  return Math.round(degrees * PRECISION) / PRECISION;
}

/**
 * The country a zone's name gives: the part after the region, as the
 * installer names them (sea-th-1 is in th).
 *
 * @param zone
 * @returns
 */
export function countryOf(zone: string | undefined): string | undefined {
  const parts = zone?.toLowerCase().split("-") ?? [];
  return parts.length >= 2 && parts[1] !== undefined && parts[1] in COUNTRIES ? parts[1] : undefined;
}

/**
 * Coordinates from a node's annotations, when both are there and are
 * places on Earth.
 *
 * @param annotations
 * @returns
 */
function annotated(annotations: Record<string, string>): Coordinates | undefined {
  const lat = Number(annotations[LATITUDE_ANNOTATION]);
  const lng = Number(annotations[LONGITUDE_ANNOTATION]);
  const given = annotations[LATITUDE_ANNOTATION] !== undefined && annotations[LONGITUDE_ANNOTATION] !== undefined;
  if (!given || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return undefined;
  }
  return { lat: round(lat), lng: round(lng) };
}

/**
 * The nodes as sites, in the order of the zones' names.
 *
 * @param nodes
 * @returns
 */
export function sitesOf(nodes: MapNode[]): Site[] {
  const byId = new Map<string, MapNode[]>();
  for (const node of nodes) {
    const id = node.zone ?? node.name;
    byId.set(id, [...(byId.get(id) ?? []), node]);
  }

  return [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, members]): Site => {
      const placed = members.map((node) => annotated(node.annotations)).find((each) => each !== undefined);
      const named = members.map((node) => node.annotations[SITE_NAME_ANNOTATION]).find(Boolean);
      const country = countryOf(members[0]?.zone);
      const fallback = country === undefined ? undefined : COUNTRIES[country];
      return {
        id,
        name: named ?? (fallback ? `${fallback.name} (${id})` : id),
        region: members.find((node) => node.region !== undefined)?.region,
        coordinates: placed ?? (fallback ? { lat: fallback.lat, lng: fallback.lng } : undefined),
        approximate: placed === undefined,
        nodes: members
          .map((node) => ({ name: node.name, ready: node.ready, roles: node.roles }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    });
}
