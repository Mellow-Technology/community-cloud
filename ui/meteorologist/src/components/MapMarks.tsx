/**
 * @file
 * What the network map and a site's diagram both draw: markers for
 * sites and nodes, dots for traffic leaving the cluster or entering it,
 * and how rates read and how wide they're drawn. One look for both, so
 * what's learned on the map reads the same in the diagram.
 *
 * Everything that ends up in the drawing is rounded, to a tenth or a
 * hundredth: the server draws it first and the browser again, and their
 * floating point doesn't agree in the last places.
 */
import type { CSSProperties } from "react";

import { pace } from "@/lib/map/pace";
import styles from "./NetworkMap.module.scss";

/**
 * Traffic a second, all of it and what of it was dropped.
 */
export interface Traffic {
  total: number;
  dropped: number;
}

/**
 * Add a link's rates to a running total.
 *
 * @param into the totals, by key
 * @param key
 * @param link
 * @param link.forwarded
 * @param link.dropped
 */
export function addTraffic(
  into: Map<string, Traffic>,
  key: string,
  { forwarded, dropped }: { forwarded: number; dropped: number },
): void {
  const traffic = into.get(key) ?? { total: 0, dropped: 0 };
  traffic.total += forwarded + dropped;
  traffic.dropped += dropped;
  into.set(key, traffic);
}

const round = (value: number) => Math.round(value * 10) / 10;

/**
 * A rate as people read it.
 *
 * @param perSecond
 * @returns
 */
export function rate(perSecond: number): string {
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
export function width(perSecond: number): number {
  return round(1 + 2.2 * Math.log10(1 + perSecond));
}

/**
 * How a rate's drops read, after the rate.
 *
 * @param traffic
 * @returns
 */
export function droppedNote(traffic: Traffic): string {
  return traffic.dropped > 0 ? `, ${rate(traffic.dropped)} dropped` : "";
}

// A gateway's diamond, half corner to corner, against a circle's radius:
// about the same area, so a gateway doesn't look bigger than it is
const DIAMOND = 1.3;

/**
 * How far a marker reaches from its middle: further for a diamond.
 *
 * @param radius the circle's
 * @param gateway
 * @returns
 */
export function markerReach(radius: number, gateway: boolean): number {
  return gateway ? round(radius * DIAMOND) : radius;
}

/**
 * A site's or a node's marker: a circle, or a diamond for one with a
 * gateway, where traffic can come into the cluster.
 *
 * @param props
 * @param props.at its middle
 * @param props.radius a circle's
 * @param props.gateway
 * @param props.className
 * @returns
 */
export function Marker({
  at: [x, y],
  radius,
  gateway,
  className,
}: {
  at: [number, number];
  radius: number;
  gateway: boolean;
  className?: string;
}) {
  if (!gateway) return <circle cx={x} cy={y} r={radius} className={className} />;
  const r = markerReach(radius, true);
  const points = [
    [x, y - r],
    [x + r, y],
    [x, y + r],
    [x - r, y],
  ].map(([px, py]) => `${round(px!)},${round(py!)}`);
  return <polygon points={points.join(" ")} className={className} />;
}

// Between one dot's direction and the next: the golden angle, so any
// number of them spread evenly round a marker
const GOLDEN_ANGLE = 137.5;

/**
 * Traffic leaving the cluster, as red dots moving away from a marker and
 * fading; or entering it, as blue dots fading in as they move toward it.
 * More dots the busier it is, paced as the links are; the dropped share
 * of them hollow.
 *
 * @param props
 * @param props.seed what the marker is, so neighbours' dots start at
 *   angles of their own rather than lining up
 * @param props.at the marker's middle
 * @param props.radius how far the marker reaches
 * @param props.reach how far the dots go beyond it
 * @param props.traffic
 * @param props.busiest the busiest rate drawn alongside
 * @param props.inward entering rather than leaving
 * @param props.title what hovering over them says
 * @returns
 */
export function Dots({
  seed,
  at: [x, y],
  radius,
  reach,
  traffic,
  busiest,
  inward,
  title,
}: {
  seed: string;
  at: [number, number];
  radius: number;
  reach: number;
  traffic: Traffic;
  busiest: number;
  inward: boolean;
  title: string;
}) {
  const count = Math.min(8, 2 + Math.round(Math.log2(1 + traffic.total)));
  const hollow = traffic.dropped > 0 ? Math.max(1, Math.round((count * traffic.dropped) / traffic.total)) : 0;
  // Twice a link's, as a dot crosses its whole way each cycle
  const duration = pace(traffic.total, busiest) * 2;
  // Entering's between leaving's
  const start = ([...seed].reduce((sum, char) => sum + char.charCodeAt(0), 0) * 37) % 360;
  return (
    <g className={inward ? styles.entering : styles.leaving}>
      <title>{title}</title>
      {Array.from({ length: count }, (_, index) => {
        const angle = ((start + index * GOLDEN_ANGLE + (inward ? GOLDEN_ANGLE / 2 : 0)) * Math.PI) / 180;
        const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
        const style = {
          "--near-x": `${round(cos * (radius + 2))}px`,
          "--near-y": `${round(sin * (radius + 2))}px`,
          "--far-x": `${round(cos * (radius + reach))}px`,
          "--far-y": `${round(sin * (radius + reach))}px`,
          animationDuration: `${round(duration)}s`,
          // Started part way through, so they're spread out from the first
          animationDelay: `${-Math.round((index / count) * duration * 100) / 100}s`,
        } as CSSProperties;
        return (
          <circle
            key={index}
            cx={x}
            cy={y}
            r={3}
            className={index < hollow ? `${styles.dot} ${styles.hollow}` : styles.dot}
            style={style}
          />
        );
      })}
    </g>
  );
}

/**
 * Traffic between the nodes of one place, as a dashed ring going round
 * it: as wide as the rate, and as fast as it is next to the rest.
 *
 * @param props
 * @param props.at the middle
 * @param props.radius the ring's
 * @param props.traffic
 * @param props.busiest the busiest rate drawn alongside
 * @param props.title what hovering over it says
 * @returns
 */
export function Ring({
  at: [x, y],
  radius,
  traffic,
  busiest,
  title,
}: {
  at: [number, number];
  radius: number;
  traffic: Traffic;
  busiest: number;
  title: string;
}) {
  return (
    <circle
      cx={x}
      cy={y}
      r={round(radius)}
      className={traffic.dropped > 0 ? `${styles.ring} ${styles.dropping}` : styles.ring}
      strokeWidth={width(traffic.total)}
      style={{ animationDuration: `${pace(traffic.total, busiest)}s` }}
    >
      <title>{title}</title>
    </circle>
  );
}
