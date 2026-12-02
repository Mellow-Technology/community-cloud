/**
 * @file
 * Every namespace, and the Community Cloud capabilities each has.
 *
 * The capabilities are labels other manifests select on, so this page
 * explains each before listing them: someone toggling one should know
 * what it lets in, and what turning it off takes away.
 *
 * The cluster's own namespaces (kube-system, cert-manager and so on,
 * lib/namespace/system.ts) are left out unless asked for with
 * ?system=show: they're the cluster's machinery, not anyone's to use.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "gui-mellow/Button";
import { Card } from "gui-mellow/Card";
import { Grid } from "gui-mellow/Grid";
import { Table } from "gui-mellow/Table";

import { CapabilitySwitch } from "@/components/CapabilitySwitch";
import { ErrorNotice } from "@/components/ErrorNotice";
import { NoNamespaces } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { hasCapability, offeredCapabilities } from "@/lib/capabilities";
import { findBuiltinForgejo } from "@/lib/forgejo/builtin";

import { getKube } from "@/lib/kube";
import { settle } from "@/lib/kube/client";
import { acrossNamespaces, namespacesAllowing, reachableNamespaces } from "@/lib/namespace/access";
import { tenantNamespaces } from "@/lib/namespace/system";

export const metadata: Metadata = { title: "Namespaces" };

/**
 * @returns
 */
export default async function NamespacesPage({ searchParams }: { searchParams: Promise<{ system?: string }> }) {
  const showSystem = (await searchParams).system === "show";
  const kube = await getKube();
  // Only what this cluster can do: Forgejo only with its Forgejo
  const capabilities = offeredCapabilities({ forgejo: (await findBuiltinForgejo(kube)) !== undefined });
  const namespaces = await settle(() => reachableNamespaces(kube));
  const everything = namespaces.ok ? namespaces.value : [];
  const reached = showSystem ? everything : tenantNamespaces(everything);
  const hidden = everything.length - tenantNamespaces(everything).length;
  const [apps, changeable, canCreate] = await Promise.all([
    settle(() => acrossNamespaces(reached, (namespace) => kube.listWebApplications(namespace))),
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

  return (
    <>
      <PageHeader
        eyebrow="Cluster"
        title="Namespaces"
        description="What each namespace may use. Capabilities are labels on the namespace that the cluster's shared services look for."
        actions={canCreate ? <Button href="/namespaces/new">New namespace</Button> : undefined}
      />

      <Grid min="280px" gap={4}>
        {capabilities.map((capability) => (
          <Card key={capability.id} title={capability.title} level={2}>
            <p>{capability.explanation}</p>
            <p className={styles.code}>
              <code>
                {capability.label}={capability.value}
              </code>
            </p>
          </Card>
        ))}
      </Grid>

      <section className={styles.section}>
        {namespaces.ok && everything.length === 0 ? (
          <NoNamespaces />
        ) : namespaces.ok ? (
          <Table
            caption="Namespaces you can see"
            columns={[
              { label: "Namespace", sortable: true },
              ...capabilities.map((capability) => capability.title),
              { label: "Applications", numeric: true },
            ]}
            rows={reached
              .toSorted((a, b) => a.metadata.name.localeCompare(b.metadata.name))
              .map((ns) => {
                const name = ns.metadata.name;
                const count = appCounts.get(name) ?? 0;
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
        {hidden > 0 && (
          <p className={styles.note}>
            {showSystem ? (
              <>
                Showing the cluster&apos;s own namespaces too. <Link href="/namespaces">Hide them</Link>
              </>
            ) : (
              <>
                {hidden === 1 ? "One namespace is" : `${hidden} namespaces are`} the cluster&apos;s own, such as
                kube-system and cert-manager, and not shown.{" "}
                <Link href="/namespaces?system=show">Show {hidden === 1 ? "it" : "them"}</Link>
              </>
            )}
          </p>
        )}
      </section>
    </>
  );
}
