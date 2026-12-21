"use client";

/**
 * @file
 * Tabs that are addresses: each tab is a link of its own, and choosing
 * one goes there, so a tab can be linked to, survives a reload, and
 * back and forward step through them like any other page. The page
 * renders only the tab it's on, as its children. A namespace's page,
 * Storage and a user's page all have their tabs this way.
 *
 * The tab chosen shows as chosen straight away; its content follows
 * when the page for it arrives.
 *
 * Two levels, so tabs inside a tab read as inside it: a page's own tabs
 * are folder tabs opening onto a panel that holds their content, and
 * tabs within that panel (a namespace's Forges) are the plainer
 * underlined ones.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { Tabs } from "gui-mellow/Tabs";

import styles from "./RouteTabs.module.scss";

export type RouteTabsLevel = "page" | "nested";

export interface RouteTab<T extends string> {
  value: T;
  label: string;
  href: string;
}

/**
 * @param props
 * @param props.label names the tab list, for assistive technology
 * @param props.tabs each tab, and where it is
 * @param props.selected the tab this page is
 * @param props.children its content
 * @param props.level "page" for a page's own tabs, "nested" for tabs
 *   inside one of them
 * @param props.fill for a tab that is one table and nothing else: the
 *   table takes the whole panel, to its edges, in place of sitting
 *   inside it as a box in a box
 * @returns
 */
export function RouteTabs<T extends string>({
  label,
  tabs,
  selected,
  children,
  level = "page",
  fill = false,
}: {
  label: string;
  tabs: Array<RouteTab<T>>;
  selected: T;
  children: ReactNode;
  level?: RouteTabsLevel;
  fill?: boolean;
}) {
  const router = useRouter();
  // The tab being gone to, shown as chosen until its page arrives;
  // otherwise, and after back or forward, the page's own
  const [going, setGoing] = useState<T>();
  const [pending, startGoing] = useTransition();
  const chosen = pending && going !== undefined ? going : selected;

  return (
    <Tabs<T>
      className={[level === "page" ? styles.page : styles.nested, fill && styles.fill].filter(Boolean).join(" ")}
      label={label}
      value={chosen}
      onChange={(tab) => {
        const to = tabs.find((each) => each.value === tab);
        if (to === undefined || tab === chosen) return;
        setGoing(tab);
        startGoing(() => router.push(to.href, { scroll: false }));
      }}
      tabs={tabs.map((tab) => ({
        value: tab.value,
        label: tab.label,
        content:
          tab.value === selected && tab.value === chosen ? <div className={styles.content}>{children}</div> : null,
      }))}
    />
  );
}
