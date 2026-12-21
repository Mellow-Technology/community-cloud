/**
 * @file
 * A namespace's Storage tab: its buckets and S3 users, as Storage lists
 * them, without the namespace column, each under a tab of its own
 * (?show=). Its own route, as Applications is, since it's those lists
 * rather than part of the namespace's page.
 *
 * Only the list being shown is read, and only what it needs is asked
 * of the API server.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { BucketList } from "@/components/BucketList";
import { ErrorNotice } from "@/components/ErrorNotice";
import { NamespaceHeader } from "@/components/NamespaceHeader";
import { NamespaceStorageTabs } from "@/components/NamespaceStorageTabs";
import { NamespaceTabs } from "@/components/NamespaceTabs";
import { NoStorage } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { UserList } from "@/components/UserList";
import { storageNamespaces } from "@/lib/storage/namespaces";
import { getKube } from "@/lib/kube";
import { isNotFound, settle } from "@/lib/kube/client";
import { namespacesAllowing } from "@/lib/namespace/access";
import { namespaceStorageTab } from "@/lib/namespace/tabs";
import { getNamespaces } from "@/lib/reach";
import { STORAGE_TAB_LABELS, storageTabHref } from "@/lib/storage/tabs";
import { BUCKET_GROUP, BUCKET_PLURAL } from "@/lib/storage/types";
import { GROUP, PLURAL } from "@/lib/webapp/types";

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: `Storage in ${decodeURIComponent((await params).name)}` };
}

/**
 * @param props
 * @param props.params
 * @param props.searchParams
 * @returns
 */
export default async function NamespaceStoragePage({
  params,
  searchParams,
}: {
  params: Promise<{ name: string }>;
  searchParams: Promise<{ show?: string }>;
}) {
  const name = decodeURIComponent((await params).name);
  const show = namespaceStorageTab((await searchParams).show);
  const kube = await getKube();
  const [found, deploying, creating, reached] = await Promise.all([
    settle(() => kube.getNamespace(name)),
    namespacesAllowing(kube, { verb: "create", resource: PLURAL, group: GROUP }, [name]),
    namespacesAllowing(
      kube,
      { verb: "create", resource: show === "buckets" ? BUCKET_PLURAL : "s3identities", group: BUCKET_GROUP },
      [name],
    ),
    // Users can be given buckets in any namespace, so the users list
    // reads buckets across those the person can see
    show === "users" ? getNamespaces() : undefined,
  ]);

  if (!found.ok) {
    if (isNotFound(found.error)) {
      notFound();
    }
    return (
      <>
        <PageHeader title={name} back={{ href: "/namespaces", label: "Namespaces" }} />
        <ErrorNotice error={found.error} title="Couldn't read this namespace" />
      </>
    );
  }

  const storage = await storageNamespaces(kube, [found.value]);
  if (storage.length === 0) {
    return (
      <>
        <NamespaceHeader name={name} canDeploy={deploying.size > 0} />
        <NamespaceTabs namespace={name} selected="storage" storage>
          <NoStorage namespace={name} />
        </NamespaceTabs>
      </>
    );
  }

  return (
    <>
      <NamespaceHeader name={name} canDeploy={deploying.size > 0} />
      <NamespaceTabs namespace={name} selected="storage" storage>
        <NamespaceStorageTabs namespace={name} selected={show}>
          <div className={styles.headingRow}>
            <h2 className={styles.heading}>{STORAGE_TAB_LABELS[show]}</h2>
            <Link href={storageTabHref(show, name)}>In Storage →</Link>
          </div>
          {show === "buckets" ? (
            <Suspense key="buckets" fallback={<p className={styles.empty}>Reading buckets…</p>}>
              <BucketList namespace={name} canCreate={creating.size > 0} showNamespace={false} />
            </Suspense>
          ) : (
            <Suspense key="users" fallback={<p className={styles.empty}>Reading users…</p>}>
              <UserList namespace={name} reached={reached?.ok ? reached.value : []} canCreate={creating.size > 0} />
            </Suspense>
          )}
        </NamespaceStorageTabs>
      </NamespaceTabs>
    </>
  );
}
