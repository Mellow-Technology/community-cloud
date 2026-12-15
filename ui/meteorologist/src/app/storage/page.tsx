/**
 * @file
 * Storage's Buckets tab: every SeaweedFS Bucket, across namespaces or
 * in one, with an overview of how they're doing and how full they are.
 */
import type { Metadata } from "next";
import { Button } from "gui-mellow/Button";

import { BucketList } from "@/components/BucketList";
import { StorageShell } from "@/components/StorageShell";
import { getKube } from "@/lib/kube";

import { namespacesAllowing } from "@/lib/namespace/access";
import { getNamespaces, getStorageNamespaces } from "@/lib/reach";
import { BUCKET_GROUP, BUCKET_PLURAL } from "@/lib/storage/types";

export const metadata: Metadata = { title: "Storage" };

/**
 * @param props
 * @param props.searchParams
 * @returns
 */
export default async function StoragePage({ searchParams }: { searchParams: Promise<{ namespace?: string }> }) {
  const { namespace } = await searchParams;
  const kube = await getKube();
  const [namespaces, offered] = await Promise.all([getNamespaces(), getStorageNamespaces()]);
  const creatable = await namespacesAllowing(
    kube,
    { verb: "create", resource: BUCKET_PLURAL, group: BUCKET_GROUP },
    offered.map((ns) => ns.metadata.name).filter((name) => namespace === undefined || name === namespace),
  );

  return (
    <StorageShell
      tab="buckets"
      namespace={namespace}
      namespaces={namespaces}
      offered={offered}
      actions={
        creatable.size > 0 ? (
          <Button href={namespace ? `/storage/new?namespace=${encodeURIComponent(namespace)}` : "/storage/new"}>
            New bucket
          </Button>
        ) : undefined
      }
    >
      <BucketList namespace={namespace} namespaces={offered} canCreate={creatable.size > 0} />
    </StorageShell>
  );
}
