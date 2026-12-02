/**
 * @file
 * What's under way across the applications someone can see, for the
 * status bar on every page: rollouts, volume moves and deletions, and
 * what's just finished or gone wrong.
 *
 * The live stream (./live.ts) sends a summary of each application as it
 * changes, which is just enough for this: its health and its volume
 * moves. The browser keeps the latest of each, shows what's under way
 * from them, and compares each new summary with the last to say what
 * happened, such as "Rolled out shop".
 *
 * It's a line in a bar, not a report, so several applications doing
 * the same thing are counted rather than named. Each line links to
 * where the detail is: the one application, or the applications list
 * when it's several.
 */
import { appHealth, type HealthState } from "./health";
import type { WebApplication } from "./types";

/**
 * An application, as much of it as the status bar needs.
 */
export interface AppSummary {
  namespace: string;
  name: string;
  health: HealthState;
  // Why, from Cirrus
  message?: string;
  // Volumes moving to another node, under way or failed
  moves: Array<{ volume: string; to: string; failed: boolean; message?: string }>;
}

export interface Activity {
  // Stable across updates, so the bar keeps its place
  id: string;
  label: string;
  // The longer reason, on hover
  detail?: string;
  href?: string;
}

export type AnnouncementTone = "success" | "danger";

export interface Announcement {
  label: string;
  tone: AnnouncementTone;
  href: string;
}

/**
 * @param app
 * @returns
 */
export function summarize(app: WebApplication): AppSummary {
  const health = appHealth(app);
  return {
    namespace: app.metadata.namespace ?? "",
    name: app.metadata.name,
    health: health.state,
    ...(health.message ? { message: health.message } : {}),
    moves: (app.status?.volumes ?? []).flatMap((volume) =>
      volume.moving
        ? [
            {
              volume: volume.name,
              to: volume.moving.to,
              failed: volume.moving.phase === "Failed",
              ...(volume.moving.message ? { message: volume.moving.message } : {}),
            },
          ]
        : [],
    ),
  };
}

/**
 * Where an application's page is.
 *
 * @param app
 * @returns
 */
export function summaryHref(app: Pick<AppSummary, "namespace" | "name">): string {
  return `/apps/${encodeURIComponent(app.namespace)}/${encodeURIComponent(app.name)}`;
}

/**
 * A line for some applications doing the same thing.
 *
 * @param id
 * @param apps
 * @param one what it says of a single application
 * @param many what it says of several
 * @returns nothing when there are none
 */
function line(
  id: string,
  apps: AppSummary[],
  one: (name: string) => string,
  many: (count: number) => string,
): Activity[] {
  const [first] = apps;
  if (first === undefined) return [];
  if (apps.length === 1) {
    return [{ id, label: one(first.name), detail: first.message, href: summaryHref(first) }];
  }
  return [{ id, label: many(apps.length), detail: apps.map((app) => app.name).join(", "), href: "/apps" }];
}

/**
 * Whether it's on its way: rolling out, or waiting on Cirrus.
 *
 * @param app
 * @returns
 */
const rolling = (app: AppSummary) => app.health === "progressing" || app.health === "pending";

/**
 * What's under way.
 *
 * @param apps
 * @returns rollouts, then volume moves, then deletions
 */
export function activityOf(apps: AppSummary[]): Activity[] {
  const sorted = apps.toSorted((a, b) => a.name.localeCompare(b.name));
  const moving = sorted.flatMap((app) => app.moves.filter((move) => !move.failed).map((move) => ({ app, move })));
  const [onlyMove] = moving;

  return [
    ...line(
      "rollouts",
      sorted.filter(rolling),
      (name) => `Rolling out ${name}`,
      (count) => `Rolling out ${count} applications`,
    ),
    ...(moving.length === 1 && onlyMove
      ? [
          {
            id: "moves",
            label: `Moving ${onlyMove.app.name}'s ${onlyMove.move.volume} to ${onlyMove.move.to}`,
            detail: onlyMove.move.message,
            href: summaryHref(onlyMove.app),
          },
        ]
      : moving.length > 1
        ? [
            {
              id: "moves",
              label: `Moving ${moving.length} volumes`,
              detail: moving.map(({ app, move }) => `${app.name}'s ${move.volume}`).join(", "),
              href: "/apps",
            },
          ]
        : []),
    ...line(
      "deletions",
      sorted.filter((app) => app.health === "deleting"),
      (name) => `Deleting ${name}`,
      (count) => `Deleting ${count} applications`,
    ),
  ];
}

/**
 * What happened to an application between two summaries, if it's worth
 * saying: a rollout finishing or failing, and a move finishing or
 * failing. Only changes are said, so an application already failing
 * when the page opened isn't announced; its page says so.
 *
 * @param before
 * @param after
 * @returns
 */
export function announcementsFor(before: AppSummary, after: AppSummary): Announcement[] {
  const href = summaryHref(after);
  const said: Announcement[] = [];

  if (rolling(before) && after.health === "healthy") {
    said.push({ label: `Rolled out ${after.name}`, tone: "success", href });
  }
  if (before.health !== "failing" && after.health === "failing") {
    said.push({ label: `${after.name} is failing${after.message ? `: ${after.message}` : ""}`, tone: "danger", href });
  }
  for (const move of before.moves.filter((each) => !each.failed)) {
    const now = after.moves.find((each) => each.volume === move.volume);
    if (now === undefined) {
      said.push({ label: `Moved ${after.name}'s ${move.volume} to ${move.to}`, tone: "success", href });
    } else if (now.failed) {
      said.push({ label: `Moving ${after.name}'s ${move.volume} to ${now.to} failed`, tone: "danger", href });
    }
  }
  return said;
}
