"use client";

/**
 * @file
 * The bar floating at the bottom of every page: whether the page is
 * updating live, what's under way (rollouts, volume moves, deletions),
 * and what just happened ("Saved shop").
 *
 * It's in the root layout, so it outlives the pages: a message from an
 * action that then goes to another page, such as deleting an
 * application and landing on the list, is still there when it arrives.
 *
 * Pages put things in it in two ways:
 * - StatusItem, for something that's true while it's shown, such as a
 *   rollout. A server page can render it, and it goes when the page
 *   stops rendering it, after a live redraw or a navigation;
 * - useAnnounce, for something that happened, which goes by itself.
 *
 * With nothing to say it isn't there at all.
 */
import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { StatusDot } from "gui-mellow/StatusDot";

import { ordered, type StatusEntry, type StatusKind, type StatusTone } from "@/lib/statusBar";
import styles from "./StatusBar.module.scss";

export type { StatusTone };

// How long a message stays. Something that went wrong stays until it's
// dismissed, so it isn't missed.
const MESSAGE_MS = 6000;

interface StatusBarContext {
  set: (entry: StatusEntry) => void;
  remove: (id: string) => void;
}

const Context = createContext<StatusBarContext | undefined>(undefined);

/**
 * Holds what the bar shows, and shows it.
 *
 * @param props
 * @param props.children
 * @returns
 */
export function StatusBarProvider({ children }: { children: React.ReactNode }) {
  const [entries, setEntries] = useState<StatusEntry[]>([]);

  const set = useCallback((entry: StatusEntry) => {
    setEntries((current) => {
      const at = current.findIndex((each) => each.id === entry.id);
      if (at === -1) return [...current, entry];
      // In place, so an update doesn't move it
      return current.map((each, index) => (index === at ? entry : each));
    });
  }, []);
  const remove = useCallback((id: string) => {
    setEntries((current) => current.filter((each) => each.id !== id));
  }, []);
  const context = useMemo(() => ({ set, remove }), [set, remove]);

  const shown = ordered(entries);

  return (
    <Context.Provider value={context}>
      {children}
      {/* Always there and empty when quiet, so a screen reader hears what's added */}
      <div className={styles.dock} role="status" aria-live="polite">
        {shown.length > 0 && (
          <ul className={styles.bar}>
            {shown.map((entry) => (
              <li key={entry.id} className={styles.entry} data-kind={entry.kind}>
                <StatusDot tone={entry.tone} pulse={entry.pulse} title={entry.detail}>
                  {entry.href ? (
                    <Link href={entry.href} className={styles.link}>
                      {entry.label}
                    </Link>
                  ) : (
                    entry.label
                  )}
                </StatusDot>
                {entry.action && (
                  <button type="button" className={styles.action} onClick={entry.action.onSelect}>
                    {entry.action.label}
                  </button>
                )}
                {entry.kind === "message" && (
                  <button
                    type="button"
                    className={styles.dismiss}
                    aria-label={`Dismiss "${entry.label}"`}
                    onClick={() => remove(entry.id)}
                  >
                    ×
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Context.Provider>
  );
}

/**
 * The bar, from a component inside it.
 *
 * @returns
 */
function useStatusBar(): StatusBarContext {
  const context = useContext(Context);
  if (context === undefined) {
    throw new Error("A status item needs StatusBarProvider above it, in the root layout.");
  }
  return context;
}

/**
 * Puts an entry in the bar while this is rendered.
 *
 * @param props the entry; kind is "activity" unless said
 * @returns nothing in place: it's shown in the bar
 */
export function StatusItem(props: Omit<StatusEntry, "kind"> & { kind?: StatusKind }) {
  const { set, remove } = useStatusBar();
  const { id, kind = "activity", tone, label, detail, pulse, href, action } = props;

  useEffect(() => {
    set({ id, kind, tone, label, detail, pulse, href, action });
  }, [set, id, kind, tone, label, detail, pulse, href, action]);
  // Separately, so an update doesn't take it out and put it back
  useEffect(() => () => remove(id), [remove, id]);

  return null;
}

/**
 * Says something happened, for a few seconds, or until it's dismissed
 * when it's a problem.
 *
 * @returns
 */
export function useAnnounce(): (label: string, options?: { tone?: StatusTone; href?: string }) => void {
  const { set, remove } = useStatusBar();
  const count = useRef(0);

  return useCallback(
    (label, options = {}) => {
      count.current += 1;
      const id = `message:${Date.now()}:${count.current}`;
      const tone = options.tone ?? "success";
      set({ id, kind: "message", tone, label, href: options.href });
      if (tone !== "danger") {
        setTimeout(() => remove(id), MESSAGE_MS);
      }
    },
    [set, remove],
  );
}
