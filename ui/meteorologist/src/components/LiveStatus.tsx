"use client";

/**
 * @file
 * The one live connection a tab holds, from the root layout, so it
 * lasts while someone moves between pages.
 *
 * The server sends a summary of each WebApplication the person can see
 * as it changes (/apps/live, lib/webapp/live.ts). From those this keeps
 * the status bar saying what's under way, such as "Rolling out shop",
 * and says what just happened, such as "Rolled out shop", on whatever
 * page they're on. Pages that show applications subscribe through
 * LiveRefresh and are redrawn when one of theirs changes.
 *
 * Nothing runs while the tab is hidden, since each open tab holds a
 * watch on the API server. Starting again catches up by itself: a
 * watch begins with everything already there, which is compared with
 * what was known before, so a rollout that finished while the tab was
 * hidden is still said when it's back.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { StatusItem, useAnnounce } from "@/components/StatusBar";
import type { WatchScope } from "@/lib/kube/client";
import { activityOf, announcementsFor, type AppSummary } from "@/lib/webapp/activity";
import type { LiveChange } from "@/lib/webapp/live";

// How long to wait after being turned away. EventSource only retries
// by itself after a dropped connection, not an error from the Gateway
// or a 204 from someone who can't watch.
const RETRY_MS = 30_000;

// A watch starts with every application at once, so the bar is
// redrawn at most this often rather than for each
const DRAW_MS = 250;

// After connecting, how long until an application not heard of again
// is taken to have gone while the tab was away
const SETTLE_MS = 10_000;

// The same one each time, so the bar isn't told about it on every render
const RELOAD = { label: "Reload", onSelect: () => window.location.reload() };

// The colour of each kind of line, matching the health badges
const TONES = { rollouts: "primary", moves: "accent", deletions: "neutral" } as const;

type Listener = { scope: WatchScope; onChange: () => void };

interface LiveContext {
  // Calls onChange when an application in scope changes; returns how
  // to stop
  subscribe: (scope: WatchScope, onChange: () => void) => () => void;
}

const Context = createContext<LiveContext | undefined>(undefined);

/**
 * @param app
 * @returns
 */
const keyOf = (app: Pick<AppSummary, "namespace" | "name">) => `${app.namespace}/${app.name}`;

/**
 * Whether a change is one a page asked about.
 *
 * @param scope
 * @param app
 * @returns
 */
const inScope = (scope: WatchScope, app: AppSummary) =>
  (scope.namespace === undefined || scope.namespace === app.namespace) &&
  (scope.name === undefined || scope.name === app.name);

/**
 * @param props
 * @param props.children
 * @returns
 */
export function LiveStatusProvider({ children }: { children: React.ReactNode }) {
  const announce = useAnnounce();
  const apps = useRef(new Map<string, AppSummary>());
  const listeners = useRef(new Set<Listener>());
  const [shown, setShown] = useState<AppSummary[]>([]);
  const [live, setLive] = useState<boolean>();
  // How many pages showing applications are open: whether the page is
  // live is only worth saying on those
  const [pages, setPages] = useState(0);

  const subscribe = useCallback((scope: WatchScope, onChange: () => void) => {
    const listener = { scope, onChange };
    listeners.current.add(listener);
    setPages((count) => count + 1);
    return () => {
      listeners.current.delete(listener);
      setPages((count) => count - 1);
    };
  }, []);
  const context = useMemo(() => ({ subscribe }), [subscribe]);

  useEffect(() => {
    let source: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let draw: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    // What's been heard of since connecting
    let heard = new Set<string>();

    const redraw = () => {
      draw ??= setTimeout(() => {
        draw = undefined;
        setShown([...apps.current.values()]);
      }, DRAW_MS);
    };
    const changed = (event: MessageEvent<string>) => {
      let change: LiveChange;
      try {
        change = JSON.parse(event.data) as LiveChange;
      } catch {
        return;
      }
      const key = keyOf(change.app);
      const before = apps.current.get(key);
      heard.add(key);
      if (change.type === "DELETED") {
        apps.current.delete(key);
      } else {
        apps.current.set(key, change.app);
        if (before !== undefined) {
          announcementsFor(before, change.app).forEach(({ label, tone, href }) => announce(label, { tone, href }));
        }
      }
      listeners.current.forEach((listener) => {
        if (inScope(listener.scope, change.app)) listener.onChange();
      });
      redraw();
    };
    const close = () => {
      clearTimeout(retry);
      clearTimeout(settle);
      source?.close();
      source = undefined;
    };
    const open = () => {
      close();
      const opened = new EventSource("/apps/live");
      source = opened;
      opened.onopen = () => {
        setLive(true);
        heard = new Set();
        settle = setTimeout(() => {
          for (const key of apps.current.keys()) {
            if (!heard.has(key)) apps.current.delete(key);
          }
          redraw();
        }, SETTLE_MS);
      };
      opened.addEventListener("changed", changed);
      opened.onerror = () => {
        setLive(false);
        if (opened.readyState === EventSource.CLOSED) {
          retry = setTimeout(open, RETRY_MS);
        }
      };
    };
    const visibility = () => (document.hidden ? close() : open());

    if (!document.hidden) {
      open();
    }
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      clearTimeout(draw);
      close();
    };
  }, [announce]);

  return (
    <Context.Provider value={context}>
      {children}
      {activityOf(shown).map((activity) => (
        <StatusItem
          key={activity.id}
          id={`activity:${activity.id}`}
          tone={TONES[activity.id as keyof typeof TONES] ?? "primary"}
          pulse
          label={activity.label}
          detail={activity.detail}
          href={activity.href}
        />
      ))}
      {pages > 0 && live !== undefined && (
        <StatusItem
          id="live"
          kind="connection"
          tone={live ? "success" : "neutral"}
          label={live ? "Live" : "Not updating"}
          detail={live ? "This page updates as things change." : "Reload for the latest."}
          action={live ? undefined : RELOAD}
        />
      )}
    </Context.Provider>
  );
}

/**
 * The live connection, for LiveRefresh.
 *
 * @returns
 */
export function useLive(): LiveContext {
  const context = useContext(Context);
  if (context === undefined) {
    throw new Error("LiveRefresh needs LiveStatusProvider above it, in the root layout.");
  }
  return context;
}
