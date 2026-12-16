/**
 * @file
 * What every Storage tab has around it: the header, the namespace
 * filter (NamespaceFilter), and the tabs. Each tab's page reads what it needs and passes
 * its content in.
 */
import type { ReactNode } from "react";

import { ErrorNotice } from "@/components/ErrorNotice";
import { NamespaceFilter } from "@/components/NamespaceFilter";
import { NoNamespaces, NoStorage } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";
import { StorageTabs } from "@/components/StorageTabs";
import type { Settled } from "@/lib/kube/client";
import type { Namespace } from "@/lib/kube/types";
import type { StorageTab } from "@/lib/storage/tabs";

/**
 * @param props
 * @param props.tab
 * @param props.namespace the namespace being shown, if only one
 * @param props.namespaces the namespaces the person can see
 * @param props.offered the ones of those with buckets to show
 * @param props.actions what goes in the header for this tab
 * @param props.children the tab's content
 * @returns
 */
export function StorageShell({
  tab,
  namespace,
  namespaces,
  offered,
  actions,
  children,
}: {
  tab: StorageTab;
  namespace?: string;
  namespaces: Settled<Namespace[]>;
  offered: Namespace[];
  actions?: ReactNode;
  children: ReactNode;
}) {
  const reached = namespaces.ok ? namespaces.value : [];
  const elsewhere = namespace !== undefined && !offered.some((ns) => ns.metadata.name === namespace);
  return (
    <>
      <PageHeader
        eyebrow="SeaweedFS"
        title="Storage"
        description="S3 buckets in the cluster's SeaweedFS, and the users that may use them."
        actions={actions}
      />

      <NamespaceFilter namespaces={offered} selected={elsewhere ? undefined : namespace} />

      {!namespaces.ok && <ErrorNotice error={namespaces.error} title="Couldn't list namespaces" />}

      {namespaces.ok && reached.length === 0 ? (
        <NoNamespaces />
      ) : namespaces.ok && (offered.length === 0 || elsewhere) ? (
        <NoStorage namespace={namespace} />
      ) : (
        <StorageTabs selected={tab} namespace={namespace}>
          {children}
        </StorageTabs>
      )}
    </>
  );
}
