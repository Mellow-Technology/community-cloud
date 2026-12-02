"use client";

/**
 * @file
 * Keeps a page up to date with its WebApplications.
 *
 * The tab's one live connection (LiveStatus.tsx) says when one of them
 * changed, and the page is redrawn the usual way, so there's only one
 * idea of how to show an application. Redrawing keeps what's open and
 * typed, such as a dialog. While a page has this, the status bar says
 * whether it's live.
 */
import { useRouter } from "next/navigation";
import { useEffect } from "react";

import { useLive } from "@/components/LiveStatus";

// Cirrus changes several things at once during a rollout, and a redraw
// makes several requests, so changes are gathered up for this long
const REDRAW_MS = 1000;

/**
 * @param props
 * @param props.namespace only this namespace's applications
 * @param props.name only this application
 * @returns
 */
export function LiveRefresh({ namespace, name }: { namespace?: string; name?: string }) {
  const router = useRouter();
  const { subscribe } = useLive();

  useEffect(() => {
    let redraw: ReturnType<typeof setTimeout> | undefined;
    const stop = subscribe({ namespace, name }, () => {
      redraw ??= setTimeout(() => {
        redraw = undefined;
        router.refresh();
      }, REDRAW_MS);
    });
    return () => {
      stop();
      clearTimeout(redraw);
    };
  }, [subscribe, router, namespace, name]);

  return null;
}
