/**
 * @file
 * The Storage page's tabs, each a route of its own (RouteTabs).
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import { STORAGE_TABS, STORAGE_TAB_LABELS, storageTabHref, type StorageTab } from "@/lib/storage/tabs";

/**
 * @param props
 * @param props.selected the tab this page is
 * @param props.namespace the namespace being shown, to keep
 * @param props.children this tab's content
 * @returns
 */
export function StorageTabs({
  selected,
  namespace,
  children,
}: {
  selected: StorageTab;
  namespace?: string;
  children: ReactNode;
}) {
  return (
    <RouteTabs
      label="Storage"
      selected={selected}
      tabs={STORAGE_TABS.map((tab) => ({
        value: tab,
        label: STORAGE_TAB_LABELS[tab],
        href: storageTabHref(tab, namespace),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
