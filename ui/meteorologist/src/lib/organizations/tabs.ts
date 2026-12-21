/**
 * @file
 * The Organizations page's tabs: the organizations, and the plans
 * their limits come from, picked by ?show=. Apart from the tabs
 * component so the server and the plan pages' way back can use them.
 *
 * One page with two addresses, not two routes: both tabs are drawn
 * from the same two lists, since an organization names its plan and a
 * plan counts its organizations.
 */
export const ORGANIZATION_TABS = ["organizations", "plans"] as const;
export type OrganizationTab = (typeof ORGANIZATION_TABS)[number];

export const ORGANIZATION_TAB_LABELS: Record<OrganizationTab, string> = {
  organizations: "Organizations",
  plans: "Plans",
};

/**
 * The tab a ?show= value means, Organizations for anything else.
 *
 * @param value
 * @returns
 */
export function organizationTab(value: string | undefined): OrganizationTab {
  return ORGANIZATION_TABS.find((each) => each === value) ?? "organizations";
}

/**
 * Where a tab is, Organizations being the page itself.
 *
 * @param tab
 * @returns
 */
export function organizationTabHref(tab: OrganizationTab): string {
  return tab === "organizations" ? "/organizations" : `/organizations?show=${tab}`;
}
