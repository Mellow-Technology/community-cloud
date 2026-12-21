/**
 * @file
 * The landing page: how the cluster and the applications are doing, each of them
 * worst first, under the network map for those who may see it. The
 * header's links are the way to everything else.
 */
import Link from "next/link";
import { Badge } from "gui-mellow/Badge";
import { Button } from "gui-mellow/Button";
import { Grid } from "gui-mellow/Grid";
import { Stat } from "gui-mellow/Stat";
import { Table } from "gui-mellow/Table";

import { ErrorNotice } from "@/components/ErrorNotice";
import { NetworkMap } from "@/components/NetworkMap";
import { certificateCell } from "@/components/CertificateBadge";
import { ClusterPanel } from "@/components/ClusterPanel";
import { HealthBadge } from "@/components/HealthBadge";
import { LiveRefresh } from "@/components/LiveRefresh";
import { NoNamespaces } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";

import { getKube } from "@/lib/kube";
import { settle } from "@/lib/kube/client";
import { worldPaths } from "@/lib/map/geography";
import { getNetworkMap } from "@/lib/map/network";
import { acrossNamespaces, namespacesAllowing } from "@/lib/namespace/access";
import { tenantNamespaces } from "@/lib/namespace/system";
import { getIsAdmin, getNamespaces } from "@/lib/reach";
import { HEALTH_ORDER, appHealth, countHealth, presentHealth } from "@/lib/webapp/health";
import { GROUP, PLURAL } from "@/lib/webapp/types";
import { appHref } from "@/lib/webapp/present";
import styles from "@/components/page.module.scss";

/**
 * @returns
 */
export default async function OverviewPage() {
  const kube = await getKube();
  const [namespaces, admin] = await Promise.all([getNamespaces(), getIsAdmin()]);
  const reached = namespaces.ok ? namespaces.value : [];
  const [apps, certificates, usage, deployable, map] = await Promise.all([
    settle(() => acrossNamespaces(reached, (namespace) => kube.listWebApplications(namespace))),
    settle(() => acrossNamespaces(reached, (namespace) => kube.listCertificates(namespace))),
    settle(() => kube.getClusterUsage()),
    namespacesAllowing(
      kube,
      { verb: "create", resource: PLURAL, group: GROUP },
      reached.map((ns) => ns.metadata.name),
    ),
    admin ? settle(() => getNetworkMap(kube)) : undefined,
  ]);

  const counts = apps.ok ? countHealth(apps.value) : undefined;
  const total = apps.ok ? apps.value.length : undefined;
  // Worst first, so what needs looking at is at the top
  const listed = apps.ok
    ? apps.value
        .map((app) => ({ app, health: appHealth(app) }))
        .sort((a, b) => HEALTH_ORDER.indexOf(a.health.state) - HEALTH_ORDER.indexOf(b.health.state))
    : [];

  return (
    <>
      <PageHeader
        eyebrow="Community Cloud"
        title="Overview"
        description="Your applications, and the namespaces they live in."
        actions={deployable.size > 0 ? <Button href="/apps/new">New application</Button> : undefined}
      />

      <LiveRefresh />

      {namespaces.ok && reached.length === 0 && <NoNamespaces />}

      {/* Only for cluster admins: for anyone else it isn't there */}
      {map?.ok && (
        <section className={styles.lead}>
          <div className={styles.headingRow}>
            <h2 className={styles.heading}>Network map</h2>
            <Link href="/map">Open the map →</Link>
          </div>
          <NetworkMap initial={map.value} {...worldPaths()} overview />
        </section>
      )}
      {map?.ok === false && <ErrorNotice error={map.error} title="Couldn't draw the network map" />}

      <section className={styles.stats}>
        <div className={styles.headingRow}>
          <h2 className={styles.heading}>Applications</h2>
          <Link href="/apps">All applications →</Link>
        </div>
        <Grid min="180px" gap={4}>
          <Stat label="Applications" value={total ?? "—"} />
          <Stat label="Healthy" value={counts?.healthy ?? "—"} total={total} separator="of" />
          <Stat
            label="Need attention"
            value={counts && total !== undefined ? total - counts.healthy - counts.deleting : "—"}
          />
          <Stat label="Namespaces" value={namespaces.ok ? tenantNamespaces(namespaces.value).length : "—"} />
        </Grid>
      </section>

      {!apps.ok && <ErrorNotice error={apps.error} title="Couldn't list applications" />}

      <ClusterPanel usage={usage} />

      {counts && (
        <section className={styles.section}>
          <h2 className={styles.heading}>Health</h2>
          <ul className={styles.healthRow}>
            {/* Healthy leads the counts, being most of them and what's
                looked for first; the rest follow worst first, as the
                table under them sorts */}
            {[
              "healthy" as const,
              ...HEALTH_ORDER.filter((state) => state !== "healthy" && (state !== "deleting" || counts.deleting > 0)),
            ].map((state) => {
              const { tone, label } = presentHealth(state);
              return (
                <li key={state}>
                  <Badge tone={tone} dot uppercase={false}>
                    {label} <span className={styles.count}>{counts[state]}</span>
                  </Badge>
                </li>
              );
            })}
          </ul>

          {listed.length === 0 ? (
            <p className={styles.empty}>
              No applications yet.{" "}
              {deployable.size > 0 && (
                <>
                  <Link href="/apps/new">Create one</Link>.
                </>
              )}
            </p>
          ) : (
            <Table
              columns={[
                { label: "Application", sortable: true },
                { label: "Namespace", sortable: true },
                { label: "Health", sortable: true },
                ...(certificates.ok ? [{ label: "Certificate", sortable: true }] : []),
              ]}
              rows={listed.map(({ app, health }) => [
                { value: app.metadata.name, display: <Link href={appHref(app)}>{app.metadata.name}</Link> },
                app.metadata.namespace ?? "",
                // Why it's in that state is on the badge, on hover, and
                // on the application's own page: a column for it sat
                // empty beside every healthy application
                { value: HEALTH_ORDER.indexOf(health.state), display: <HealthBadge health={health} /> },
                ...(certificates.ok ? [certificateCell(app, certificates.value)] : []),
              ])}
            />
          )}
        </section>
      )}

      {!namespaces.ok && <ErrorNotice error={namespaces.error} title="Couldn't list namespaces" />}
    </>
  );
}
