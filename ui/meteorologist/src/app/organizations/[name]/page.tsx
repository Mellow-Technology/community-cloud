/**
 * @file
 * One organization: how it's doing, how much of its limits is used, its
 * namespaces, where each of its people has got to, and its agents.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Disclosure } from "gui-mellow/Accordion";
import { Alert } from "gui-mellow/Alert";
import { Card } from "gui-mellow/Card";
import { CodeBlock } from "gui-mellow/CodeBlock";
import { Grid } from "gui-mellow/Grid";
import { Meter } from "gui-mellow/Stat";
import { Table } from "gui-mellow/Table";
import { stringify } from "yaml";

import { ConditionsTable } from "@/components/ConditionsTable";
import { DetailList } from "@/components/DetailList";
import { ErrorNotice } from "@/components/ErrorNotice";
import { HealthBadge } from "@/components/HealthBadge";
import { OrganizationActions } from "@/components/OrganizationActions";
import { OrganizationAgentsSection } from "@/components/OrganizationAgentsSection";
import { PageHeader } from "@/components/PageHeader";
import { RefreshSoon } from "@/components/RefreshSoon";
import styles from "@/components/page.module.scss";
import { when } from "@/lib/format";
import { getKube } from "@/lib/kube";
import { isNotFound, settle } from "@/lib/kube/client";
import {
  MEMBER_BADGES,
  NAMESPACE_BADGES,
  isUnsettled,
  limitUse,
  organizationDeletion,
  organizationHealth,
  titleOf,
} from "@/lib/organizations/present";

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: decodeURIComponent((await params).name) };
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export default async function OrganizationPage({ params }: { params: Promise<{ name: string }> }) {
  const name = decodeURIComponent((await params).name);
  const kube = await getKube();
  const found = await settle(() => kube.getOrganization(name));
  const back = { href: "/organizations", label: "Organizations" };

  if (!found.ok) {
    if (isNotFound(found.error)) {
      notFound();
    }
    return (
      <>
        <PageHeader title={name} back={back} />
        <ErrorNotice error={found.error} title="Couldn't read this organization" />
      </>
    );
  }

  const organization = found.value;
  const { metadata, spec, status } = organization;
  const health = organizationHealth(organization);
  const use = limitUse(organization);
  // Before Cirrus has looked, what was asked for is all there is to show
  const namespaces = status?.namespaces ?? [];
  const people = (spec.members ?? []).map((member) => ({
    ...member,
    status: status?.members?.find(
      (each) => each.email === member.email.trim().toLowerCase() && each.role === member.role,
    ),
  }));
  // Only there to say what's wrong, which is mostly nothing
  const namespacesExplained = namespaces.some((each) => each.message);
  const peopleExplained = people.some(({ status: each }) => each?.message);
  const uninvited = people.some(({ status: each }) => each?.state === "Lapsed" || each?.state === "Gone");

  return (
    <>
      <PageHeader
        eyebrow="Organization"
        title={titleOf(organization)}
        back={back}
        actions={
          <OrganizationActions
            name={metadata.name}
            summary={organizationDeletion(organization)}
            deleting={health.state === "Deleting"}
          />
        }
      />
      {isUnsettled(organization) && <RefreshSoon />}

      <Alert tone={health.tone} title={<HealthBadge health={health} />} className={styles.stats}>
        {health.message ??
          (health.state === "Ready"
            ? "Its namespaces, limits and people are all in place."
            : health.state === "Deleting"
              ? "Cirrus is taking its groups out of Authentik."
              : "It's been saved, and Cirrus hasn't finished with it yet.")}
      </Alert>

      <Grid min="320px" gap={5}>
        <Card title="In use" level={2}>
          {use.length > 0 ? (
            <DetailList
              items={use.map((each) => ({
                label: each.label,
                value: (
                  <>
                    {each.used} of {each.limit}
                    {each.fraction !== undefined && (
                      <Meter value={each.fraction} label={`${each.label} used of the limit`} />
                    )}
                  </>
                ),
              }))}
            />
          ) : (
            <p className={styles.empty}>No limits are in force yet.</p>
          )}
        </Card>
        <Card title="Organization" level={2}>
          <DetailList
            items={[
              { label: "Name", value: <code>{metadata.name}</code> },
              {
                label: "Plan",
                value: spec.plan ? (
                  <Link href={`/organization-plans/${encodeURIComponent(spec.plan)}`}>{spec.plan}</Link>
                ) : (
                  "None: its limits are its own"
                ),
              },
              {
                label: "Instead of the plan's",
                value: spec.plan && spec.limits && Object.keys(spec.limits).length > 0 && (
                  <code>
                    {Object.entries(spec.limits)
                      .map(([key, value]) => `${key} ${value}`)
                      .join(", ")}
                  </code>
                ),
              },
              { label: "Made", value: when(metadata.creationTimestamp) },
            ]}
          />
        </Card>
      </Grid>

      <section className={styles.section}>
        <h2 className={styles.heading}>Namespaces</h2>
        {namespaces.length > 0 ? (
          <Table
            columns={["Namespace", "Status", ...(namespacesExplained ? ["Why"] : [])]}
            rows={namespaces.map((each) => [
              <Link key="name" href={`/namespaces/${encodeURIComponent(each.name)}`} className={styles.mono}>
                {each.name}
              </Link>,
              <HealthBadge key="state" health={{ state: each.state, ...NAMESPACE_BADGES[each.state] }} />,
              ...(namespacesExplained ? [each.message ?? ""] : []),
            ])}
          />
        ) : (
          <p className={styles.empty}>
            {spec.namespaces?.length ? `${spec.namespaces.join(", ")}: not made yet.` : "It has no namespaces."}
          </p>
        )}
      </section>

      <section className={styles.section}>
        <h2 className={styles.heading}>People</h2>
        {people.length > 0 ? (
          <Table
            columns={["Email address", "Role", "Status", "Invitation", ...(peopleExplained ? ["Why"] : [])]}
            rows={people.map(({ email, role, status: each }) => [
              email,
              role,
              each ? (
                <HealthBadge key="state" health={{ state: each.state, ...MEMBER_BADGES[each.state] }} />
              ) : (
                "Not looked at yet"
              ),
              each?.invitedUntil && each.state !== "Joined"
                ? `${each.state === "Lapsed" ? "Ended" : "Good until"} ${when(each.invitedUntil)}`
                : "",
              ...(peopleExplained ? [each?.message ?? ""] : []),
            ])}
          />
        ) : (
          <p className={styles.empty}>Nobody is listed, so nobody but cluster admins gets in.</p>
        )}
        {uninvited && (
          <p className={styles.note}>
            Nobody is emailed twice without being asked for. To invite someone again, take them off the list and save,
            then add them back once Cirrus is done with that.
          </p>
        )}
      </section>

      <OrganizationAgentsSection organization={metadata.name} />

      <ConditionsTable conditions={status?.conditions} reporter="Cirrus" />

      <section className={styles.section}>
        <Disclosure title="The resource, as stored">
          <CodeBlock
            code={stringify({
              apiVersion: organization.apiVersion,
              kind: organization.kind,
              metadata: { name: metadata.name },
              spec,
            })}
            language="yaml"
            title="Organization"
          />
        </Disclosure>
      </section>
    </>
  );
}
