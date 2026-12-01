/**
 * @file
 * A user's page's tabs, each a route of its own (RouteTabs).
 */
import type { ReactNode } from "react";

import { RouteTabs } from "@/components/RouteTabs";
import { USER_TABS, USER_TAB_LABELS, userTabHref, type UserTab } from "@/lib/storage/userTabs";

/**
 * @param props
 * @param props.namespace
 * @param props.name the S3Identity's resource name
 * @param props.selected the tab this page is
 * @param props.children this tab's content
 * @returns
 */
export function UserTabs({
  namespace,
  name,
  selected,
  children,
}: {
  namespace: string;
  name: string;
  selected: UserTab;
  children: ReactNode;
}) {
  return (
    <RouteTabs
      label="User"
      selected={selected}
      tabs={USER_TABS.map((tab) => ({
        value: tab,
        label: USER_TAB_LABELS[tab],
        href: userTabHref(namespace, name, tab),
      }))}
    >
      {children}
    </RouteTabs>
  );
}
