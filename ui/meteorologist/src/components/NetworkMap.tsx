"use client";

/**
 * @file
 * The network map: the cluster's sites where they are, and the traffic
 * between them over the last minute, drawn over land the server has
 * already drawn (src/lib/map/geography.ts).
 *
 * A site is a marker, larger with more nodes, coloured by how many of
 * them are ready, and dashed where it's placed by its country rather
 * than by anyone saying where it is. Traffic between two sites is a
 * curve, both directions together, as wide as the rate on a log scale;
 * traffic within a site is a ring around it. Curves rather than great
 * circles: between America and Asia a great circle runs over the pole
 * and off the edge of a flat map, which reads as broken. Choosing a site
 * lists its nodes and their traffic.
 *
 * It asks for fresh data every ten seconds, and stops while the tab
 * isn't being looked at.
 */
import { useEffect, useMemo, useState } from "react";
import { Alert } from "gui-mellow/Alert";
import { Badge } from "gui-mellow/Badge";
import { Card } from "gui-mellow/Card";
import { Table } from "gui-mellow/Table";

import type { NetworkMap as MapData } from "@/lib/map/network";
import { MAP_HEIGHT, MAP_WIDTH, mapProjection } from "@/lib/map/projection";
import type { Site } from "@/lib/map/sites";
import styles from "./NetworkMap.module.scss";

const REFRESH_MS = 10_000;

/**
 * A rate as people read it.
 *
 * @param perSecond
 * @returns
 */
function rate(perSecond: number): string {
  if (perSecond === 0) return "0";
  if (perSecond < 0.1) return "<0.1";
  return perSecond < 10 ? perSecond.toFixed(1) : Math.round(perSecond).toString();
}

/**
 * How wide a link this busy is drawn.
 *
 * @param perSecond
 * @returns
 */
function width(perSecond: number): number {
  // Rounded, as the coordinates are, so server and browser agree
  return Math.round((1 + 2.2 * Math.log10(1 + perSecond)) * 10) / 10;
}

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
 * @returns
 */
export function NetworkMap({ initial, land, sphere }: { initial: MapData; land: string; sphere: string }) {
  const [data, setData] = useState(initial);
  const [problem, setProblem] = useState<string>();
  const [selected, setSelected] = useState<string>();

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
  const placed = data.sites.filter((site) => site.coordinates !== undefined);
  const unplaced = data.sites.filter((site) => site.coordinates === undefined);
  // Rounded, so the server's drawing and the browser's agree to the
  // digit: their floating point doesn't, in the last places
  const point = (site: Site): [number, number] => {
    const [x, y] = projection([site.coordinates!.lng, site.coordinates!.lat]) ?? [0, 0];
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  };

  // Both directions between two sites as one arc; within a site, a ring
  const arcs = new Map<string, { a: Site; b: Site; total: number; dropped: number }>();
  const rings = new Map<string, number>();
  for (const link of data.siteLinks) {
    const from = byId.get(link.from);
    const to = link.to === undefined ? undefined : byId.get(link.to);
    if (from?.coordinates === undefined || to?.coordinates === undefined) continue;
    if (from.id === to.id) {
      rings.set(from.id, (rings.get(from.id) ?? 0) + link.forwarded + link.dropped);
      continue;
    }
    const [a, b] = [from, to].sort((x, y) => x.id.localeCompare(y.id)) as [Site, Site];
    const key = `${a.id}\u0000${b.id}`;
    const arc = arcs.get(key) ?? { a, b, total: 0, dropped: 0 };
    arc.total += link.forwarded + link.dropped;
    arc.dropped += link.dropped;
    arcs.set(key, arc);
  }

  const site = selected === undefined ? undefined : byId.get(selected);
  const siteNodes = new Set(site?.nodes.map((node) => node.name) ?? []);
  const nodeSite = new Map(data.sites.flatMap((each) => each.nodes.map((node) => [node.name, each.id] as const)));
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
          {[...arcs.values()].map(({ a, b, total, dropped }) => (
            <path
              key={`${a.id}-${b.id}`}
              d={curve(point(a), point(b))}
              className={dropped > 0 ? `${styles.arc} ${styles.dropping}` : styles.arc}
              strokeWidth={width(total)}
              style={{ animationDuration: `${Math.max(0.6, Math.round(60 / Math.log2(2 + total)) / 10)}s` }}
            >
              {/* One string: React 19 treats a title of several pieces as a document title */}
              <title>{`${a.name} ↔ ${b.name}: ${rate(total)} flows/s${dropped > 0 ? `, ${rate(dropped)} dropped` : ""}`}</title>
            </path>
          ))}
          {placed.map((each) => {
            const [x, y] = point(each);
            const radius = 5 + 3 * Math.sqrt(each.nodes.length);
            const ring = rings.get(each.id) ?? 0;
            return (
              <g
                key={each.id}
                className={styles.site}
                data-tone={siteTone(each)}
                data-selected={each.id === selected || undefined}
                onClick={() => setSelected(each.id === selected ? undefined : each.id)}
                role="button"
                tabIndex={0}
                aria-label={`${each.name}, ${each.nodes.length} nodes`}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") setSelected(each.id);
                }}
              >
                {ring > 0 && <circle cx={x} cy={y} r={radius + 4} className={styles.ring} strokeWidth={width(ring)} />}
                <circle
                  cx={x}
                  cy={y}
                  r={radius}
                  className={each.approximate ? `${styles.marker} ${styles.approximate}` : styles.marker}
                />
                <text x={x} y={y - radius - 8} className={styles.label}>
                  {each.name}
                </text>
                <title>{`${each.name}: ${each.nodes.filter((node) => node.ready).length} of ${each.nodes.length} nodes ready${each.approximate ? ", placed by its country" : ""}`}</title>
              </g>
            );
          })}
        </svg>
        <figcaption className={styles.caption}>
          Arcs are flows between sites, both ways, over the last {Math.round(data.traffic.seconds)} seconds; a ring is
          traffic within a site. A dashed site is placed by its country. Choose one for its nodes.
        </figcaption>
      </figure>

      {unplaced.length > 0 && (
        <p className={styles.note}>
          Not on the map, with no zone or coordinates to place them by: {unplaced.map((each) => each.name).join(", ")}.
        </p>
      )}

      <div className={styles.panels}>
        {site !== undefined && (
          <Card title={site.name} level={2}>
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
            <h3 className={styles.subheading}>Traffic from its nodes</h3>
            <Table
              columns={["From", "To", "Flows/s", "Dropped/s"]}
              rows={data.nodeLinks
                .filter((link) => siteNodes.has(link.from))
                .slice(0, 15)
                .map((link) => [
                  link.from,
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
                byId.get(link.from)?.name ?? link.from,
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
    </div>
  );
}

/**
 * Where the traffic comes from, and whether it's flowing.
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
  if (traffic.source === "fixtures") {
    return <p className={styles.note}>Made-up traffic, for the pretend cluster.</p>;
  }
  if (traffic.state?.connected !== true) {
    return (
      <p className={styles.note}>
        {traffic.state?.problem ? `Not receiving flows: ${traffic.state.problem}` : "Connecting to Hubble Relay…"}
      </p>
    );
  }
  return (
    <p className={styles.note}>
      Flows from Hubble, counted once each as they leave a node
      {traffic.seconds < 59 ? `, over the ${Math.round(traffic.seconds)} seconds since it started listening` : ""}.
      These are flows, not bytes: how busy a link is, not how much it carries.
    </p>
  );
}
