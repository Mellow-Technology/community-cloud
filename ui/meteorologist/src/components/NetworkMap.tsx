"use client";

/**
 * @file
 * The network map: the cluster's sites where they are, and the traffic
 * between them over the last minute, drawn over land the server has
 * already drawn (src/lib/map/geography.ts).
 *
 * A site is a marker, larger with more nodes, coloured by how many of
 * them are ready, a diamond where one of its nodes is a gateway, and
 * paler where it's placed by its country rather than by anyone saying
 * where it is. A legend under the map says what each mark means.
 *
 * Traffic between two sites is a curve, both directions together, as
 * wide as the rate on a log scale and moving faster the busier it is
 * next to the busiest traffic on the map (src/lib/map/pace.ts); amber
 * where some of it is dropped. Traffic between a site's nodes is a
 * dashed ring going round it, paced the same way. Traffic leaving the
 * cluster is red dots moving away from the site it left at, fading as
 * they go; traffic entering it is blue dots fading in as they move
 * toward the site it came in at; hollow dots are the share that was
 * dropped (./MapMarks.tsx).
 *
 * Curves rather than great circles: between America and Asia a great
 * circle runs over the pole and off the edge of a flat map, which reads
 * as broken. Choosing a site shows its nodes and the traffic between
 * them (./SiteDiagram.tsx), too close together to see at this scale.
 *
 * On the overview page it's the map alone: no tables of flows, and
 * choosing a site opens it on the map's own page.
 *
 * It asks for fresh data every ten seconds, and stops while the tab
 * isn't being looked at.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert } from "gui-mellow/Alert";
import { Badge } from "gui-mellow/Badge";
import { Card } from "gui-mellow/Card";
import { Table } from "gui-mellow/Table";

import type { NetworkMap as MapData } from "@/lib/map/network";
import { pace } from "@/lib/map/pace";
import { MAP_HEIGHT, MAP_WIDTH, mapProjection } from "@/lib/map/projection";
import type { Site } from "@/lib/map/sites";
import { addTraffic, droppedNote, Dots, Marker, markerReach, rate, Ring, width, type Traffic } from "./MapMarks";
import styles from "./NetworkMap.module.scss";
import { SiteDiagram } from "./SiteDiagram";

const REFRESH_MS = 10_000;

// How far traffic's dots go beyond a site's marker
const DOT_REACH = 40;

/**
 * A curve between two points on the map, bowed upward by how far
 * apart they are.
 *
 * @param from
 * @param to
 * @returns an SVG path
 */
function curve([x1, y1]: [number, number], [x2, y2]: [number, number]): string {
  const [mx, my] = [(x1 + x2) / 2, (y1 + y2) / 2];
  const length = Math.hypot(x2 - x1, y2 - y1);
  // The perpendicular pointing up the map
  let [nx, ny] = [-(y2 - y1) / (length || 1), (x2 - x1) / (length || 1)];
  if (ny > 0) [nx, ny] = [-nx, -ny];
  const bow = length * 0.22;
  const round = (value: number) => Math.round(value * 10) / 10;
  return `M${x1},${y1} Q${round(mx + nx * bow)},${round(my + ny * bow)} ${x2},${y2}`;
}

/**
 * How large a site's marker is: larger with more nodes.
 *
 * @param site
 * @returns
 */
function markerRadius(site: Site): number {
  return 5 + 3 * Math.sqrt(site.nodes.length);
}

/**
 * Whether traffic can come into the cluster at a site: one of its nodes
 * is a gateway.
 *
 * @param site
 * @returns
 */
function hasGateway(site: Site): boolean {
  return site.nodes.some((node) => node.roles.includes("gateway"));
}

/**
 * How a site's nodes are doing, as a tone.
 *
 * @param site
 * @returns
 */
function siteTone(site: Site): "success" | "warning" | "danger" {
  const ready = site.nodes.filter((node) => node.ready).length;
  return ready === site.nodes.length ? "success" : ready === 0 ? "danger" : "warning";
}

/**
 * @param props
 * @param props.initial the map as the page was drawn
 * @param props.land the land, as an SVG path
 * @param props.sphere the Earth's outline, as an SVG path
 * @param props.site the site chosen to begin with, by its id
 * @param props.overview the map alone, its sites links to the map's page
 * @returns
 */
export function NetworkMap({
  initial,
  land,
  sphere,
  site: initialSite,
  overview = false,
}: {
  initial: MapData;
  land: string;
  sphere: string;
  site?: string;
  overview?: boolean;
}) {
  const [data, setData] = useState(initial);
  const [problem, setProblem] = useState<string>();
  const [selected, setSelected] = useState(initialSite);

  useEffect(() => {
    let stopped = false;
    const refresh = async () => {
      if (document.hidden) return;
      try {
        const response = await fetch("/map/data", { cache: "no-store" });
        const body = (await response.json()) as MapData | { error: string };
        if (stopped) return;
        if ("error" in body) {
          setProblem(body.error);
        } else {
          setData(body);
          setProblem(undefined);
        }
      } catch (error) {
        if (!stopped) setProblem(error instanceof Error ? error.message : String(error));
      }
    };
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  const projection = useMemo(() => mapProjection(), []);
  const byId = new Map(data.sites.map((site) => [site.id, site]));
  const nodeSite = new Map(data.sites.flatMap((each) => each.nodes.map((node) => [node.name, each.id] as const)));
  const placed = data.sites.filter((site) => site.coordinates !== undefined);
  const unplaced = data.sites.filter((site) => site.coordinates === undefined);
  // Rounded, so the server's drawing and the browser's agree to the
  // digit: their floating point doesn't, in the last places
  const point = (site: Site): [number, number] => {
    const [x, y] = projection([site.coordinates!.lng, site.coordinates!.lat]) ?? [0, 0];
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  };

  // Both directions between two sites as one arc; out of the cluster or
  // into it, dots
  const arcs = new Map<string, { a: Site; b: Site; traffic: Traffic }>();
  const leaving = new Map<string, Traffic>();
  const entering = new Map<string, Traffic>();
  for (const link of data.siteLinks) {
    if (link.to === undefined && link.from !== undefined) addTraffic(leaving, link.from, link);
    if (link.from === undefined && link.to !== undefined) addTraffic(entering, link.to, link);
    const from = link.from === undefined ? undefined : byId.get(link.from);
    const to = link.to === undefined ? undefined : byId.get(link.to);
    if (from?.coordinates === undefined || to?.coordinates === undefined || from.id === to.id) continue;
    const [a, b] = [from, to].sort((x, y) => x.id.localeCompare(y.id)) as [Site, Site];
    const key = `${a.id}\u0000${b.id}`;
    const arc = arcs.get(key) ?? { a, b, traffic: { total: 0, dropped: 0 } };
    arc.traffic.total += link.forwarded + link.dropped;
    arc.traffic.dropped += link.dropped;
    arcs.set(key, arc);
  }
  // Within a site, only between its nodes: pods on one node talking to
  // each other aren't the site's network
  const within = new Map<string, Traffic>();
  for (const link of data.nodeLinks) {
    if (link.from === undefined || link.to === undefined || link.from === link.to) continue;
    const siteId = nodeSite.get(link.from);
    if (siteId !== undefined && siteId === nodeSite.get(link.to)) addTraffic(within, siteId, link);
  }

  // All of it paced against each other
  const busiest = Math.max(
    0,
    ...[
      ...[...arcs.values()].map((arc) => arc.traffic),
      ...within.values(),
      ...leaving.values(),
      ...entering.values(),
    ].map((traffic) => traffic.total),
  );

  const site = selected === undefined ? undefined : byId.get(selected);
  const siteNodes = new Set(site?.nodes.map((node) => node.name) ?? []);
  const shownLinks = data.siteLinks.slice(0, 12);

  return (
    <div className={styles.layout}>
      {problem && (
        <Alert tone="warning" title="Couldn't refresh the map">
          {problem} It shows what it had last.
        </Alert>
      )}
      <TrafficStatus traffic={data.traffic} />

      <figure className={styles.figure}>
        <svg
          viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`}
          className={styles.map}
          role="img"
          aria-label={`Map of ${data.sites.length} sites and the traffic between them`}
        >
          <path d={sphere} className={styles.sphere} />
          <path d={land} className={styles.land} />
          {[...arcs.values()].map(({ a, b, traffic }) => (
            <path
              key={`${a.id}-${b.id}`}
              d={curve(point(a), point(b))}
              className={traffic.dropped > 0 ? `${styles.arc} ${styles.dropping}` : styles.arc}
              strokeWidth={width(traffic.total)}
              style={{ animationDuration: `${pace(traffic.total, busiest)}s` }}
            >
              {/* One string: React 19 treats a title of several pieces as a document title */}
              <title>{`${a.name} ↔ ${b.name}: ${rate(traffic.total)} flows/s${droppedNote(traffic)}`}</title>
            </path>
          ))}
          {placed.flatMap((each) =>
            (
              [
                [leaving.get(each.id), false],
                [entering.get(each.id), true],
              ] as const
            ).map(
              ([traffic, inward]) =>
                traffic !== undefined &&
                traffic.total > 0 && (
                  <Dots
                    key={`${each.id}-${inward ? "in" : "out"}`}
                    seed={each.id}
                    at={point(each)}
                    radius={markerReach(markerRadius(each), hasGateway(each))}
                    reach={DOT_REACH}
                    traffic={traffic}
                    busiest={busiest}
                    inward={inward}
                    title={`${each.name}: ${rate(traffic.total)} flows/s ${inward ? "entering" : "leaving"} the cluster${droppedNote(traffic)}`}
                  />
                ),
            ),
          )}
          {placed.map((each) => {
            const [x, y] = point(each);
            const gateway = hasGateway(each);
            const radius = markerRadius(each);
            const reach = markerReach(radius, gateway);
            const between = within.get(each.id);
            const out = leaving.get(each.id)?.total ?? 0;
            const into = entering.get(each.id)?.total ?? 0;
            const label = `${each.name}, ${each.nodes.length} nodes${gateway ? ", with a gateway" : ""}`;
            const marks = (
              <>
                {between !== undefined && between.total > 0 && (
                  <Ring
                    at={[x, y]}
                    radius={reach + 5}
                    traffic={between}
                    busiest={busiest}
                    title={`Between ${each.name}'s nodes: ${rate(between.total)} flows/s${droppedNote(between)}`}
                  />
                )}
                <Marker
                  at={[x, y]}
                  radius={radius}
                  gateway={gateway}
                  className={each.approximate ? `${styles.marker} ${styles.approximate}` : styles.marker}
                />
                <text x={x} y={y - reach - 8} className={styles.label}>
                  {each.name}
                </text>
                <title>{`${each.name}: ${each.nodes.filter((node) => node.ready).length} of ${each.nodes.length} nodes ready${gateway ? ", with a gateway" : ""}${each.approximate ? ", placed by its country" : ""}${out > 0 || into > 0 ? `; ${rate(out)} flows/s out of the cluster, ${rate(into)} in` : ""}`}</title>
              </>
            );
            // On the overview, a link to the site on the map's page
            return overview ? (
              <a
                key={each.id}
                href={`/map?site=${encodeURIComponent(each.id)}`}
                className={styles.site}
                data-tone={siteTone(each)}
                aria-label={label}
              >
                {marks}
              </a>
            ) : (
              <g
                key={each.id}
                className={styles.site}
                data-tone={siteTone(each)}
                data-selected={each.id === selected || undefined}
                onClick={() => setSelected(each.id === selected ? undefined : each.id)}
                role="button"
                tabIndex={0}
                aria-label={label}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") setSelected(each.id);
                }}
              >
                {marks}
              </g>
            );
          })}
        </svg>
        <Legend seconds={data.traffic.seconds} overview={overview} />
      </figure>

      {unplaced.length > 0 && (
        <p className={styles.note}>
          Not on the map, with no zone or coordinates to place them by: {unplaced.map((each) => each.name).join(", ")}.
        </p>
      )}

      {!overview && (
        <div className={styles.panels}>
          {site !== undefined && (
            <Card title={site.name} level={2}>
              <SiteDiagram site={site} links={data.nodeLinks} />
              <p className={styles.note}>
                Lines are flows between its nodes, and a ring round a node is flows between pods on it; paced against
                the busiest in the site.
              </p>
              <Table
                columns={["Node", "State", "Roles"]}
                rows={site.nodes.map((node) => [
                  node.name,
                  <Badge key="state" tone={node.ready ? "success" : "danger"}>
                    {node.ready ? "Ready" : "Not ready"}
                  </Badge>,
                  node.roles.join(", ") || "—",
                ])}
              />
              <h3 className={styles.subheading}>Traffic from its nodes, and into the cluster through them</h3>
              <Table
                columns={["From", "To", "Flows/s", "Dropped/s"]}
                rows={data.nodeLinks
                  .filter((link) => (link.from === undefined ? siteNodes.has(link.to ?? "") : siteNodes.has(link.from)))
                  .slice(0, 15)
                  .map((link) => [
                    link.from ?? "Outside the cluster",
                    link.to === undefined
                      ? "Outside the cluster"
                      : `${link.to}${nodeSite.get(link.to) === site.id ? "" : ` (${byId.get(nodeSite.get(link.to) ?? "")?.name ?? "elsewhere"})`}`,
                    rate(link.forwarded),
                    link.dropped > 0 ? rate(link.dropped) : "—",
                  ])}
              />
            </Card>
          )}
          <Card title="Busiest links" level={2}>
            {shownLinks.length === 0 ? (
              <p className={styles.note}>No traffic to show yet.</p>
            ) : (
              <Table
                columns={["From", "To", "Flows/s", "Dropped/s"]}
                rows={shownLinks.map((link) => [
                  link.from === undefined ? "Outside the cluster" : (byId.get(link.from)?.name ?? link.from),
                  link.to === undefined
                    ? "Outside the cluster"
                    : link.to === link.from
                      ? "Within the site"
                      : (byId.get(link.to)?.name ?? link.to),
                  rate(link.forwarded),
                  link.dropped > 0 ? rate(link.dropped) : "—",
                ])}
              />
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

/**
 * One of the legend's entries: a still drawing of a mark, and what it
 * means.
 *
 * @param props
 * @param props.label
 * @param props.wide room for a few marks side by side
 * @param props.children the drawing, in a 28 by 16 box, or 44 wide
 * @returns
 */
function LegendItem({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <li className={styles.legendItem}>
      <svg
        className={styles.swatch}
        viewBox={`0 0 ${wide ? 44 : 28} 16`}
        style={wide ? { width: 44 } : undefined}
        aria-hidden="true"
      >
        {children}
      </svg>
      {label}
    </li>
  );
}

/**
 * What the map's marks mean, drawn with the classes the map draws them
 * with, so they can't drift apart.
 *
 * @param props
 * @param props.seconds what the rates are over
 * @param props.overview its sites open the map's page
 * @returns
 */
function Legend({ seconds, overview }: { seconds: number; overview: boolean }) {
  return (
    <figcaption className={styles.legend}>
      <p className={styles.trafficTitle}>
        {/* Less than a minute while the stream is new */}
        Traffic flows – {seconds >= 59 ? "Last minute" : `Last ${Math.round(seconds)} seconds`}
      </p>
      <ul className={styles.legendGroup}>
        <LegendItem label="Between sites: wider and faster is busier">
          <path d="M2,12 Q14,0 26,12" className={styles.arc} strokeWidth={2.5} />
        </LegendItem>
        <LegendItem label="Between a site's nodes">
          <circle cx={14} cy={8} r={6} className={styles.ring} strokeWidth={2} />
        </LegendItem>
        <LegendItem label="Leaving the cluster">
          <g className={styles.leaving}>
            <circle cx={8} cy={8} r={3} className={styles.dot} />
            <circle cx={20} cy={8} r={3} className={styles.dot} />
          </g>
        </LegendItem>
        <LegendItem label="Entering it, through a gateway">
          <g className={styles.entering}>
            <circle cx={8} cy={8} r={3} className={styles.dot} />
            <circle cx={20} cy={8} r={3} className={styles.dot} />
          </g>
        </LegendItem>
        <LegendItem label="Dropped" wide>
          <path d="M2,12 Q12,2 22,12" className={`${styles.arc} ${styles.dropping}`} strokeWidth={2.5} />
          <g className={styles.leaving}>
            <circle cx={30} cy={8} r={3} className={`${styles.dot} ${styles.hollow}`} />
          </g>
          <g className={styles.entering}>
            <circle cx={39} cy={8} r={3} className={`${styles.dot} ${styles.hollow}`} />
          </g>
        </LegendItem>
      </ul>
      <ul className={styles.legendGroup}>
        <li className={styles.legendTitle}>Sites</li>
        <LegendItem label="All, some or none of its nodes ready" wide>
          <circle cx={8} cy={8} r={5.5} className={styles.marker} data-tone="success" />
          <circle cx={22} cy={8} r={5.5} className={styles.marker} data-tone="warning" />
          <circle cx={36} cy={8} r={5.5} className={styles.marker} data-tone="danger" />
        </LegendItem>
        <LegendItem label="Has a gateway">
          <g className={styles.node} data-tone="success">
            <Marker at={[14, 8]} radius={5.5} gateway className={styles.marker} />
          </g>
        </LegendItem>
        <LegendItem label="Placed by its country">
          <circle cx={14} cy={8} r={5.5} className={`${styles.marker} ${styles.approximate}`} data-tone="success" />
        </LegendItem>
        <li>{overview ? "Choose a site to open it on the map." : "Choose a site for its nodes."}</li>
      </ul>
    </figcaption>
  );
}

/**
 * Why there's no traffic on the map, when there isn't any: nothing
 * while it's flowing, or with the made-up traffic.
 *
 * @param props
 * @param props.traffic
 * @returns
 */
function TrafficStatus({ traffic }: { traffic: MapData["traffic"] }) {
  if (traffic.source === "none") {
    return (
      <p className={styles.note}>
        Traffic isn&apos;t shown: Meteorologist has no Hubble Relay to read it from. Set METEOROLOGIST_HUBBLE_RELAY.
      </p>
    );
  }
  if (traffic.source === "hubble" && traffic.state?.connected !== true) {
    return (
      <p className={styles.note}>
        {traffic.state?.problem ? `Not receiving flows: ${traffic.state.problem}` : "Connecting to Hubble Relay…"}
      </p>
    );
  }
  return null;
}
