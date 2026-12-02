/**
 * @file
 * What the status bar holds (components/StatusBar.tsx), and the order
 * it shows it in.
 */

export type StatusTone = "primary" | "accent" | "success" | "warning" | "danger" | "neutral";

/**
 * Where an entry goes in the bar, left to right: what just happened,
 * then what's under way, then whether the page is live, which is the
 * quietest and always last.
 */
export type StatusKind = "message" | "activity" | "connection";

const KIND_ORDER: StatusKind[] = ["message", "activity", "connection"];

export interface StatusEntry {
  id: string;
  kind: StatusKind;
  tone: StatusTone;
  label: string;
  // More, on hover
  detail?: string;
  pulse?: boolean;
  href?: string;
  // A button after the label, such as "Reload"
  action?: { label: string; onSelect: () => void };
}

/**
 * The entries in the order they're shown, newest message first.
 *
 * @param entries in the order they arrived
 * @returns
 */
export function ordered(entries: StatusEntry[]): StatusEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const byKind = KIND_ORDER.indexOf(a.entry.kind) - KIND_ORDER.indexOf(b.entry.kind);
      if (byKind !== 0) return byKind;
      return a.entry.kind === "message" ? b.index - a.index : a.index - b.index;
    })
    .map(({ entry }) => entry);
}
