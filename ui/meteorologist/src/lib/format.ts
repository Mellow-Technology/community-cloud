/**
 * @file
 * How times are written across Meteorologist: one way, in UTC, so a
 * time on one page reads the same as on another, and the same on the
 * server as in the browser.
 */

/**
 * A timestamp, readably: "1 Dec 2026, 07:39 UTC". Nothing for nothing.
 *
 * @param iso
 * @returns
 */
export function when(iso: string | undefined): string | undefined {
  return iso
    ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC"
    : undefined;
}
