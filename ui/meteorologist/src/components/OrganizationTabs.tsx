/**
 * @file
 * The Organizations page's tabs, Organizations and Plans, each an
 * address of its own (RouteTabs): ?show= on the page
 * (lib/organizations/tabs.ts).
 *
 * Plans were a second table under the organizations, further down the
 * more organizations there were. Each tab is one table, so it fills
 * the tab's panel.
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import {
  ORGANIZATION_TABS,
  ORGANIZATION_TAB_LABELS,
  organizationTabHref,
  type OrganizationTab,
} from "@/lib/organizations/tabs";

/**
 * @param props
 * @param props.selected the tab this page is
 * @param props.children its content
 * @returns
 */
export function OrganizationTabs({ selected, children }: { selected: OrganizationTab; children: ReactNode }) {
  return (
    <RouteTabs
      label="Organizations"
      selected={selected}
      fill
      tabs={ORGANIZATION_TABS.map((tab) => ({
        value: tab,
        label: ORGANIZATION_TAB_LABELS[tab],
        href: organizationTabHref(tab),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
