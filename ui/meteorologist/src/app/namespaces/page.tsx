/**
 * @file
 * Every namespace, and the Community Cloud capabilities each has.
 *
 * The capabilities are labels other manifests select on, so this page
 * explains each: someone toggling one should know what it lets in, and
 * what turning it off takes away. The explanations are behind the
 * information icon in the table's heading (InfoDrawer), not above the
 * table, where they pushed it down the page on every visit.
 *
 * The cluster's own namespaces (kube-system, cert-manager and so on,
 * lib/namespace/system.ts) are left out unless asked for with
 * ?system=show, which the switch over the table goes to: they're the
 * cluster's machinery, not anyone's to use.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "gui-mellow/Button";
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import { CapabilitySwitch } from "@/components/CapabilitySwitch";
import { ErrorNotice } from "@/components/ErrorNotice";
import { InfoDrawer, InfoDrawerEntry } from "@/components/InfoDrawer";
import { NoNamespaces } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";
import { SystemNamespacesSwitch } from "@/components/SystemNamespacesSwitch";
import styles from "@/components/page.module.scss";
import { hasCapability, offeredCapabilities } from "@/lib/capabilities";
import { findBuiltinForgejo } from "@/lib/forgejo/builtin";

import { getKube } from "@/lib/kube";
import { CAPABILITIES_CONFIG_MAP, parseCapabilities } from "@/lib/mcp/capabilities";
import { settle } from "@/lib/kube/client";
import { acrossNamespaces, namespacesAllowing } from "@/lib/namespace/access";
import { isolationOf } from "@/lib/namespace/isolation";
import { tenantNamespaces } from "@/lib/namespace/system";
import { getNamespaces } from "@/lib/reach";

export const metadata: Metadata = { title: "Namespaces" };

/**
 * @returns
 */
export default async function NamespacesPage({ searchParams }: { searchParams: Promise<{ system?: string }> }) {
  const showSystem = (await searchParams).system === "show";
  const kube = await getKube();
  // Only what this cluster can do: Forgejo only with its Forgejo
  const capabilities = offeredCapabilities({ forgejo: (await findBuiltinForgejo(kube)) !== undefined });
  const namespaces = await getNamespaces();
  const everything = namespaces.ok ? namespaces.value : [];
  const reached = showSystem ? everything : tenantNamespaces(everything);
  const hidden = everything.length - tenantNamespaces(everything).length;
  const [apps, reports, changeable, canCreate] = await Promise.all([
    settle(() => acrossNamespaces(reached, (namespace) => kube.listWebApplications(namespace))),
    // Cirrus's word on each, for whether it's closed. Unreadable ones
    // are shown as not reported rather than failing the page.
    settle(() =>
      acrossNamespaces(reached, (namespace) => kube.listConfigMapsNamed(CAPABILITIES_CONFIG_MAP, namespace)),
    ),
    namespacesAllowing(
      kube,
      { verb: "patch", resource: "namespaces" },
      reached.map((ns) => ns.metadata.name),
    ),
    kube.canI({ verb: "create", resource: "namespaces" }).catch(() => false),
  ]);

  const appCounts = new Map<string, number>();
  if (apps.ok) {
    for (const app of apps.value) {
      const namespace = app.metadata.namespace ?? "";
      appCounts.set(namespace, (appCounts.get(namespace) ?? 0) + 1);
    }
  }

  const isolation = new Map(
    (reports.ok ? reports.value : []).map((report) => [
      report.metadata.namespace ?? "",
      parseCapabilities(report)?.isolation,
    ]),
  );
  // The worst first when sorted by it
  const URGENCY = { danger: 0, warning: 1, neutral: 2, success: 3 };

  return (
    <>
      <PageHeader
        eyebrow="Cluster"
        title="Namespaces"
        description="What each namespace may use. Capabilities are labels on the namespace that the cluster's shared services look for."
        actions={canCreate ? <Button href="/namespaces/new">New namespace</Button> : undefined}
      />

      <section className={styles.section}>
        {/* With the table it changes, as the filters over other lists are */}
        {hidden > 0 && (
          <div className={styles.filters}>
            <SystemNamespacesSwitch shown={showSystem} count={hidden} />
          </div>
        )}
        {namespaces.ok && everything.length === 0 ? (
          <NoNamespaces />
        ) : namespaces.ok ? (
          <Table
            caption={
              <>
                Namespaces you can see{" "}
                <InfoDrawer title="What the columns mean" label="What the columns mean">
                  {capabilities.map((capability) => (
                    <InfoDrawerEntry key={capability.id} title={capability.title}>
                      <p>{capability.explanation}</p>
                      <p className={styles.code}>
                        <code>
                          {capability.label}={capability.value}
                        </code>
                      </p>
                    </InfoDrawerEntry>
                  ))}
                  <InfoDrawerEntry title="Network">
                    <p>
                      A closed namespace takes connections only from its own pods, the Gateway, the cluster&apos;s own
                      services and namespaces something is shared with. An open one can be reached by any pod in the
                      cluster, its databases included. New ones are closed; a cluster admin changes it on the
                      namespace&apos;s page.
                    </p>
                  </InfoDrawerEntry>
                </InfoDrawer>
              </>
            }
            columns={[
              { label: "Namespace", sortable: true },
              ...capabilities.map((capability) => capability.title),
              { label: "Network", sortable: true },
              { label: "Applications", numeric: true },
            ]}
            rows={reached
              .toSorted((a, b) => a.metadata.name.localeCompare(b.metadata.name))
              .map((ns) => {
                const name = ns.metadata.name;
                const count = appCounts.get(name) ?? 0;
                const network = isolationOf(ns, isolation.get(name));
                return [
                  {
                    value: name,
                    display: (
                      <Link href={`/namespaces/${encodeURIComponent(name)}`} className={styles.mono}>
                        {name}
                      </Link>
                    ),
                  },
                  ...capabilities.map((capability) => ({
                    value: hasCapability(ns.metadata.labels, capability) ? 1 : 0,
                    display: (
                      <CapabilitySwitch
                        namespace={name}
                        capability={capability.id}
                        enabled={hasCapability(ns.metadata.labels, capability)}
                        readOnly={!changeable.has(name)}
                      />
                    ),
                  })),
                  {
                    value: URGENCY[network.tone],
                    display: (
                      <StatusDot tone={network.tone} pulse={network.settling} title={network.message}>
                        {network.label}
                      </StatusDot>
                    ),
                  },
                  {
                    value: count,
                    display:
                      count > 0 ? (
                        <Link href={`/namespaces/${encodeURIComponent(name)}/applications`}>{count}</Link>
                      ) : (
                        "0"
                      ),
                  },
                ];
              })}
          />
        ) : (
          <ErrorNotice error={namespaces.error} title="Couldn't list namespaces" />
        )}
      </section>
    </>
  );
}
