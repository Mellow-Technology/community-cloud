/**
 * @file
 * Every organization, how it's doing and how much of its limits it
 * uses, and the plans their limits come from, under a tab each
 * (?show=plans, lib/organizations/tabs.ts).
 */
import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "gui-mellow/Button";
import { Table } from "gui-mellow/Table";

import { ErrorNotice } from "@/components/ErrorNotice";
import { HealthBadge } from "@/components/HealthBadge";
import { InfoDrawer, InfoDrawerEntry } from "@/components/InfoDrawer";
import { OrganizationTabs } from "@/components/OrganizationTabs";
import { PageHeader } from "@/components/PageHeader";
import { RefreshSoon } from "@/components/RefreshSoon";
import styles from "@/components/page.module.scss";
import { getKube } from "@/lib/kube";
import { settle } from "@/lib/kube/client";
import {
  ORGANIZATION_STATES,
  describeLimits,
  isUnsettled,
  limitUse,
  organizationHealth,
  organizationHref,
  titleOf,
} from "@/lib/organizations/present";
import { organizationTab } from "@/lib/organizations/tabs";

export const metadata: Metadata = { title: "Organizations" };

/**
 * @param props
 * @param props.searchParams
 * @returns
 */
export default async function OrganizationsPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const selected = organizationTab((await searchParams).show);
  const kube = await getKube();
  const [organizations, plans] = await Promise.all([
    settle(() => kube.listOrganizations()),
    settle(() => kube.listOrganizationPlans()),
  ]);
  const planTitles = new Map(plans.ok ? plans.value.map((plan) => [plan.metadata.name, titleOf(plan)]) : []);
  const onPlan = (name: string) =>
    organizations.ok ? organizations.value.filter((each) => each.spec.plan === name).length : undefined;

  return (
    <>
      <PageHeader
        eyebrow="Cluster"
        title="Organizations"
        description="Customers, teams and clients: the namespaces each works in, how much it may use, and who gets in."
        actions={
          selected === "plans" ? (
            <Button href="/organization-plans/new">New plan</Button>
          ) : (
            <Button href="/organizations/new">New organization</Button>
          )
        }
      />

      <OrganizationTabs selected={selected}>
        {
          {
            organizations: !organizations.ok ? (
              <ErrorNotice error={organizations.error} title="Couldn't list organizations" />
            ) : organizations.value.length === 0 ? (
              <p className={styles.empty}>
                No organizations yet. <Link href="/organizations/new">Create one</Link>.
              </p>
            ) : (
              <Table
                columns={[
                  { label: "Organization", sortable: true },
                  { label: "Status", sortable: true },
                  "Plan",
                  "In use",
                  "Namespaces",
                  { label: "People", numeric: true },
                ]}
                rows={organizations.value
                  .toSorted((a, b) => titleOf(a).localeCompare(titleOf(b)))
                  .map((organization) => {
                    const { metadata, spec } = organization;
                    const health = organizationHealth(organization);
                    return [
                      {
                        value: titleOf(organization),
                        display: (
                          <>
                            <Link href={organizationHref(metadata.name)}>{titleOf(organization)}</Link>
                            {titleOf(organization) !== metadata.name && (
                              <span className={styles.detail}>{metadata.name}</span>
                            )}
                          </>
                        ),
                      },
                      {
                        value: (ORGANIZATION_STATES as readonly string[]).indexOf(health.state),
                        display: <HealthBadge health={health} />,
                      },
                      spec.plan ? (planTitles.get(spec.plan) ?? spec.plan) : "None",
                      <>
                        {limitUse(organization).map((use) => (
                          <div key={use.key}>
                            {use.label} {use.used} of {use.limit}
                          </div>
                        ))}
                      </>,
                      (spec.namespaces ?? []).join(", ") || "None",
                      spec.members?.length ?? 0,
                    ];
                  })}
              />
            ),
            plans: !plans.ok ? (
              <ErrorNotice error={plans.error} title="Couldn't list plans" />
            ) : plans.value.length === 0 ? (
              <p className={styles.empty}>
                No plans yet. One gives several organizations the same limits, changed in one place. An organization can
                have limits of its own instead.
              </p>
            ) : (
              <Table
                caption={
                  <>
                    Plans{" "}
                    <InfoDrawer title="Plans" label="About plans">
                      <InfoDrawerEntry title="What a plan is">
                        <p>
                          A plan gives several organizations the same limits, changed in one place. An organization can
                          have limits of its own instead.
                        </p>
                      </InfoDrawerEntry>
                    </InfoDrawer>
                  </>
                }
                columns={["Plan", "Limits", { label: "Organizations", numeric: true }]}
                rows={plans.value
                  .toSorted((a, b) => titleOf(a).localeCompare(titleOf(b)))
                  .map((plan) => [
                    <Link key="plan" href={`/organization-plans/${encodeURIComponent(plan.metadata.name)}`}>
                      {titleOf(plan)}
                    </Link>,
                    describeLimits(plan.spec.limits),
                    onPlan(plan.metadata.name) ?? "",
                  ])}
              />
            ),
          }[selected]
        }
      </OrganizationTabs>
      {organizations.ok && organizations.value.some(isUnsettled) && <RefreshSoon />}
    </>
  );
}
