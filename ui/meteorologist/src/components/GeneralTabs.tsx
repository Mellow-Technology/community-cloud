/**
 * @file
 * A namespace's General tab's own tabs, Overview and Settings, each an
 * address of its own (RouteTabs): ?show= on the namespace's page
 * (lib/namespace/tabs.ts). Nested ones, so they read as inside General.
 *
 * The settings form used to sit under everything the tab reports, a
 * long way down a page mostly opened to read. Apart, what the
 * namespace is and what can be changed about it each start at the top.
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import { GENERAL_TABS, GENERAL_TAB_LABELS, generalTabHref, type GeneralTab } from "@/lib/namespace/tabs";

/**
 * @param props
 * @param props.namespace
 * @param props.selected which of them this page is
 * @param props.children its content
 * @returns
 */
export function GeneralTabs({
  namespace,
  selected,
  children,
}: {
  namespace: string;
  selected: GeneralTab;
  children: ReactNode;
}) {
  return (
    <RouteTabs
      level="nested"
      label="General"
      selected={selected}
      tabs={GENERAL_TABS.map((tab) => ({
        value: tab,
        label: GENERAL_TAB_LABELS[tab],
        href: generalTabHref(namespace, tab),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
