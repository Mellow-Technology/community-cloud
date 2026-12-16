/**
 * @file
 * Storage's Users tab: SeaweedFS's S3 users, from S3Identities, across
 * namespaces or in one.
 */
import type { Metadata } from "next";
import { Button } from "gui-mellow/Button";

import { StorageShell } from "@/components/StorageShell";
import { UserList } from "@/components/UserList";
import { getKube } from "@/lib/kube";

import { namespacesAllowing } from "@/lib/namespace/access";
import { getNamespaces, getStorageNamespaces } from "@/lib/reach";
import { BUCKET_GROUP } from "@/lib/storage/types";

export const metadata: Metadata = { title: "Storage users" };

/**
 * @param props
 * @param props.searchParams
 * @returns
 */
export default async function StorageUsersPage({ searchParams }: { searchParams: Promise<{ namespace?: string }> }) {
  const { namespace } = await searchParams;
  const kube = await getKube();
  const [namespaces, offered] = await Promise.all([getNamespaces(), getStorageNamespaces()]);
  const creatable = await namespacesAllowing(
    kube,
    { verb: "create", resource: "s3identities", group: BUCKET_GROUP },
    offered.map((ns) => ns.metadata.name).filter((name) => namespace === undefined || name === namespace),
  );

  return (
    <StorageShell
      tab="users"
      namespace={namespace}
      namespaces={namespaces}
      offered={offered}
      actions={
        creatable.size > 0 ? (
          <Button
            href={namespace ? `/storage/users/new?namespace=${encodeURIComponent(namespace)}` : "/storage/users/new"}
          >
            New user
          </Button>
        ) : undefined
      }
    >
      <UserList
        namespace={namespace}
        namespaces={offered}
        reached={namespaces.ok ? namespaces.value : []}
        canCreate={creatable.size > 0}
      />
    </StorageShell>
  );
}
