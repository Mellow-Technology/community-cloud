/**
 * @file
 * A namespace's Storage tab: its buckets and S3 users, as Storage lists
 * them, without the namespace column. Its own route, as Applications
 * is, since it's those lists rather than part of the namespace's page.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { BucketList } from "@/components/BucketList";
import { ErrorNotice } from "@/components/ErrorNotice";
import { NamespaceHeader } from "@/components/NamespaceHeader";
import { NamespaceTabs } from "@/components/NamespaceTabs";
import { NoStorage } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { UserList } from "@/components/UserList";
import { storageNamespaces } from "@/lib/storage/namespaces";
import { getKube } from "@/lib/kube";
import { isNotFound, settle } from "@/lib/kube/client";
import { namespacesAllowing } from "@/lib/namespace/access";
import { getNamespaces } from "@/lib/reach";
import { storageTabHref } from "@/lib/storage/tabs";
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
 * @returns
 */
export default async function NamespaceStoragePage({ params }: { params: Promise<{ name: string }> }) {
  const name = decodeURIComponent((await params).name);
  const kube = await getKube();
  const [found, deploying, makingBuckets, addingUsers, reached] = await Promise.all([
    settle(() => kube.getNamespace(name)),
    namespacesAllowing(kube, { verb: "create", resource: PLURAL, group: GROUP }, [name]),
    namespacesAllowing(kube, { verb: "create", resource: BUCKET_PLURAL, group: BUCKET_GROUP }, [name]),
    namespacesAllowing(kube, { verb: "create", resource: "s3identities", group: BUCKET_GROUP }, [name]),
    // Users can be given buckets in any namespace, so the users list
    // reads buckets across those the person can see
    getNamespaces(),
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
        <section className={styles.section}>
          <div className={styles.headingRow}>
            <h2 className={styles.heading}>Buckets</h2>
            <Link href={storageTabHref("buckets", name)}>In Storage →</Link>
          </div>
          <Suspense fallback={<p className={styles.empty}>Reading buckets…</p>}>
            <BucketList namespace={name} canCreate={makingBuckets.size > 0} showNamespace={false} />
          </Suspense>
        </section>
        <section className={styles.section}>
          <div className={styles.headingRow}>
            <h2 className={styles.heading}>Users</h2>
            <Link href={storageTabHref("users", name)}>In Storage →</Link>
          </div>
          <Suspense fallback={<p className={styles.empty}>Reading users…</p>}>
            <UserList namespace={name} reached={reached.ok ? reached.value : []} canCreate={addingUsers.size > 0} />
          </Suspense>
        </section>
      </NamespaceTabs>
    </>
  );
}
