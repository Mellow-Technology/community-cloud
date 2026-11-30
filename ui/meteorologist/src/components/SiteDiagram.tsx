/**
 * @file
 * One site's nodes and the traffic between them, for the site chosen on
 * the network map: too small to tell apart at the scale of the world.
 *
 * The nodes sit on a circle, a diamond for a gateway. A line between two
 * is the traffic between them, both ways, drawn and paced as the map's
 * arcs are; a ring round one is traffic between pods on that node; red
 * dots leaving one are traffic leaving the cluster there, and blue dots
 * coming in are traffic entering it. Paced against the busiest traffic
 * in the site, not on the map, so a quiet site's nodes still compare.
 */
import type { Site } from "@/lib/map/sites";
import type { NodeLink } from "@/lib/map/traffic";
import { pace } from "@/lib/map/pace";
import { addTraffic, droppedNote, Dots, Marker, markerReach, rate, Ring, width, type Traffic } from "./MapMarks";
import styles from "./NetworkMap.module.scss";

const WIDTH = 420;
const HEIGHT = 260;
const NODE_RADIUS = 10;
// How far a node's traffic dots go
const DOT_REACH = 28;

const round = (value: number) => Math.round(value * 10) / 10;

/**
 * Where each node goes: on a circle, starting at the left, so two sit
 * side by side; one, in the middle.
 *
 * @param count
 * @returns
 */
function layout(count: number): Array<[number, number]> {
  const [cx, cy] = [WIDTH / 2, HEIGHT / 2];
  if (count === 1) return [[cx, cy]];
  const radius = Math.min(85, 40 + 12 * count);
  return Array.from({ length: count }, (_, index) => {
    const angle = Math.PI + (index * 2 * Math.PI) / count;
    return [round(cx + radius * Math.cos(angle)), round(cy + radius * Math.sin(angle))];
  });
}

/**
 * @param props
 * @param props.site
 * @param props.links every node's links: those of this site's nodes are
 *   drawn
 * @returns
 */
export function SiteDiagram({ site, links }: { site: Site; links: NodeLink[] }) {
  const here = new Set(site.nodes.map((node) => node.name));
  const between = new Map<string, Traffic>();
  const own = new Map<string, Traffic>();
  const leaving = new Map<string, Traffic>();
  const entering = new Map<string, Traffic>();
  const elsewhere = new Map<string, Traffic>();
  for (const link of links) {
    const [from, to] = [link.from, link.to];
    if (from === undefined) {
      if (to !== undefined && here.has(to)) addTraffic(entering, to, link);
    } else if (!here.has(from)) {
      continue;
    } else if (to === undefined) {
      addTraffic(leaving, from, link);
    } else if (to === from) {
      addTraffic(own, from, link);
    } else if (here.has(to)) {
      // Both directions as one line
      addTraffic(between, [from, to].sort().join("\u0000"), link);
    } else {
      addTraffic(elsewhere, from, link);
    }
  }
  const busiest = Math.max(
    0,
    ...[...between.values(), ...own.values(), ...leaving.values(), ...entering.values()].map((each) => each.total),
  );

  const points = layout(site.nodes.length);
  const at = new Map(site.nodes.map((node, index) => [node.name, points[index]!]));
  const gateway = (name: string) => site.nodes.some((node) => node.name === name && node.roles.includes("gateway"));

  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      className={styles.diagram}
      role="img"
      aria-label={`${site.name}'s ${site.nodes.length} nodes and the traffic between them`}
    >
      {[...between].map(([key, traffic]) => {
        const [a = "", b = ""] = key.split("\u0000");
        const [[x1, y1], [x2, y2]] = [at.get(a)!, at.get(b)!];
        return (
          <path
            key={key}
            d={`M${x1},${y1} L${x2},${y2}`}
            className={traffic.dropped > 0 ? `${styles.arc} ${styles.dropping}` : styles.arc}
            strokeWidth={width(traffic.total)}
            style={{ animationDuration: `${pace(traffic.total, busiest)}s` }}
          >
            <title>{`${a} ↔ ${b}: ${rate(traffic.total)} flows/s${droppedNote(traffic)}`}</title>
          </path>
        );
      })}
      {site.nodes.flatMap((node) => {
        const reach = markerReach(NODE_RADIUS, gateway(node.name));
        return (
          [
            [leaving.get(node.name), false],
            [entering.get(node.name), true],
          ] as const
        ).map(
          ([traffic, inward]) =>
            traffic !== undefined &&
            traffic.total > 0 && (
              <Dots
                key={`${node.name}-${inward ? "in" : "out"}`}
                seed={node.name}
                at={at.get(node.name)!}
                radius={reach}
                reach={DOT_REACH}
                traffic={traffic}
                busiest={busiest}
                inward={inward}
                title={`${node.name}: ${rate(traffic.total)} flows/s ${inward ? "entering" : "leaving"} the cluster${droppedNote(traffic)}`}
              />
            ),
        );
      })}
      {site.nodes.map((node) => {
        const [x, y] = at.get(node.name)!;
        const isGateway = gateway(node.name);
        const reach = markerReach(NODE_RADIUS, isGateway);
        const ownTraffic = own.get(node.name);
        const away = elsewhere.get(node.name);
        // Labels away from the middle: above the nodes in the top half
        const above = site.nodes.length > 1 && y < HEIGHT / 2 - 1;
        return (
          <g key={node.name} className={styles.node} data-tone={node.ready ? "success" : "danger"}>
            {ownTraffic !== undefined && ownTraffic.total > 0 && (
              <Ring
                at={[x, y]}
                radius={reach + 5}
                traffic={ownTraffic}
                busiest={busiest}
                title={`Between pods on ${node.name}: ${rate(ownTraffic.total)} flows/s${droppedNote(ownTraffic)}`}
              />
            )}
            <Marker at={[x, y]} radius={NODE_RADIUS} gateway={isGateway} className={styles.marker} />
            <text x={x} y={above ? y - reach - 9 : y + reach + 18} className={styles.label}>
              {node.name}
            </text>
            <title>{`${node.name}: ${node.ready ? "ready" : "not ready"}${isGateway ? ", a gateway" : ""}${away !== undefined ? `; ${rate(away.total)} flows/s to other sites` : ""}`}</title>
          </g>
        );
      })}
    </svg>
  );
}
