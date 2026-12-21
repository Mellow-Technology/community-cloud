/**
 * @file
 * A namespace's Storage tab's own tabs, Buckets and Users, each an
 * address of its own (RouteTabs): ?show= on the Storage tab
 * (lib/namespace/tabs.ts). Nested ones, so they read as inside Storage.
 *
 * They were two sections down one page, the users under however many
 * buckets there were. As tabs each list starts at the top, and they
 * match Storage's own Buckets and Users.
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import { namespaceStorageTabHref } from "@/lib/namespace/tabs";
import { STORAGE_TABS, STORAGE_TAB_LABELS, type StorageTab } from "@/lib/storage/tabs";

/**
 * @param props
 * @param props.namespace
 * @param props.selected which of them this page is
 * @param props.children its content
 * @returns
 */
export function NamespaceStorageTabs({
  namespace,
  selected,
  children,
}: {
  namespace: string;
  selected: StorageTab;
  children: ReactNode;
}) {
  return (
    <RouteTabs
      level="nested"
      label="Storage"
      selected={selected}
      tabs={STORAGE_TABS.map((tab) => ({
        value: tab,
        label: STORAGE_TAB_LABELS[tab],
        href: namespaceStorageTabHref(namespace, tab),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
