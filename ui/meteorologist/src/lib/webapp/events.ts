/**
 * @file
 * What's happened to an application lately, from the Events Cirrus
 * writes on it.
 *
 * An application's conditions say where it stands now and nothing of
 * how it got there. Cirrus writes an Event each time one changes
 * (operators/cirrus/src/reconcile/events.rs): a migration starting, a
 * rollout finishing, pods beginning to crash loop. Read back in order,
 * they're the application's recent history.
 *
 * Recent, because the API server drops an Event once it's as old as
 * its `--event-ttl`: a day on a cluster the installer set up
 * (EVENT_TTL in installer/src/cli/commands/K3s.ts), an hour on one
 * that sets nothing. Nothing here keeps them longer.
 *
 * They're read through Kubernetes' older Events API, in the core
 * group, although Cirrus writes them through the newer one. Both show
 * the same Events, and the older can be asked for those about one
 * object by name. The built-in `view` role, which is what most people
 * here hold in a namespace, reads it.
 */

// Who Cirrus says an Event is from, as REPORTER in
// operators/cirrus/src/reconcile/events.rs. Kept by a test.
export const CIRRUS_REPORTER = "cirrus";

/**
 * An Event, as much of one as the core API returns and this reads.
 * Times are RFC 3339.
 */
export interface KubeEvent {
  type?: string;
  reason?: string;
  // What an Event written through the newer API calls its note
  message?: string;
  // Which condition it's about, from Cirrus
  action?: string;
  // Set on an Event written through the newer API, as Cirrus's are
  eventTime?: string;
  // Set on one written through the older, as kubectl's own are
  lastTimestamp?: string;
  firstTimestamp?: string;
  creationTimestamp?: string;
  count?: number;
  reportingComponent?: string;
}

/**
 * Something that happened to an application.
 */
export interface Happening {
  // RFC 3339; missing only when the Event carried no time at all
  at?: string;
  // Went wrong, as opposed to went as it should
  warning: boolean;
  // The condition's reason, such as MigrationFailed
  reason: string;
  // The condition it's about, such as RolledOut
  about?: string;
  detail?: string;
  // How many times, when the same thing was reported more than once
  count: number;
}

// The most shown on a page. A day of an application flapping could be
// hundreds, and the newest are the ones that explain how it is now.
export const MOST_SHOWN = 50;

/**
 * When an Event happened: the last time it was seen, whichever API
 * wrote it.
 *
 * @param event
 * @returns
 */
export function happenedAt(event: KubeEvent): string | undefined {
  return event.lastTimestamp ?? event.eventTime ?? event.firstTimestamp ?? event.creationTimestamp;
}

/**
 * An application's Events as its history: newest first, and no more
 * than a page should hold.
 *
 * @param events
 * @param most
 * @returns
 */
export function history(events: KubeEvent[], most: number = MOST_SHOWN): Happening[] {
  return events
    .map((event): Happening => ({
      at: happenedAt(event),
      warning: event.type === "Warning",
      reason: event.reason ?? "",
      about: event.action || undefined,
      detail: event.message || undefined,
      count: event.count !== undefined && event.count > 1 ? event.count : 1,
    }))
    .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
    .slice(0, most);
}
