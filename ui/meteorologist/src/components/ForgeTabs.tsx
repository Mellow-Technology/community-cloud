/**
 * @file
 * The Forges tab's own tabs, Forgejo, GitLab and GitHub, each an address of its
 * own (RouteTabs): ?forge= on the Forges tab (lib/namespace/tabs.ts).
 * Nested ones, so they read as inside Forges.
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import { FORGE_TABS, FORGE_TAB_LABELS, forgeTabHref, type ForgeTab } from "@/lib/namespace/tabs";

/**
 * @param props
 * @param props.namespace
 * @param props.selected the forge this page is
 * @param props.children its content
 * @returns
 */
export function ForgeTabs({
  namespace,
  selected,
  children,
}: {
  namespace: string;
  selected: ForgeTab;
  children: ReactNode;
}) {
  return (
    <RouteTabs
      level="nested"
      label="Forges"
      selected={selected}
      tabs={FORGE_TABS.map((forge) => ({
        value: forge,
        label: FORGE_TAB_LABELS[forge],
        href: forgeTabHref(namespace, forge),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
