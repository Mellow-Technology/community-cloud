"use client";

/**
 * @file
 * Redraws a page every few seconds while it's shown, for one waiting on
 * Cirrus to act on something just saved. The page leaves it out once
 * there's nothing to wait for. Applications have a live connection
 * instead (LiveRefresh.tsx); this is for what changes too seldom to be
 * worth one.
 */
import { useRouter } from "next/navigation";
import { useEffect } from "react";

// Cirrus takes a second or two over an organization, most of it asking
// Authentik
const REDRAW_MS = 3000;

/**
 * @returns
 */
export function RefreshSoon() {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => {
      // Nobody's looking, and a tab left open would ask all night
      if (document.visibilityState === "visible") router.refresh();
    }, REDRAW_MS);
    return () => clearInterval(timer);
  }, [router]);
  return null;
}
