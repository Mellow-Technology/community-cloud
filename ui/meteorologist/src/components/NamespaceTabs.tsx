/**
 * @file
 * A namespace's page's tabs, each an address of its own (RouteTabs):
 * most are ?tab= on the namespace's page, and Applications and Storage
 * routes of their own (lib/namespace/tabs.ts).
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import { NAMESPACE_TABS, TAB_LABELS, namespaceTabHref, type NamespaceTab } from "@/lib/namespace/tabs";

/**
 * @param props
 * @param props.namespace
 * @param props.selected the tab this page is
 * @param props.children its content
 * @returns
 */
export function NamespaceTabs({
  namespace,
  selected,
  children,
}: {
  namespace: string;
  selected: NamespaceTab;
  children: ReactNode;
}) {
  return (
    <RouteTabs
      label="Namespace"
      selected={selected}
      tabs={NAMESPACE_TABS.map((tab) => ({
        value: tab,
        label: TAB_LABELS[tab],
        href: namespaceTabHref(namespace, tab),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
