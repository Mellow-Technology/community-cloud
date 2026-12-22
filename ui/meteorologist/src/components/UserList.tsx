/**
 * @file
 * SeaweedFS's S3 users, across namespaces or in one: how many, and a
 * table of each with where its keys are and which buckets it may use.
 */
import Link from "next/link";
import { Grid } from "gui-mellow/Grid";
import { Stat } from "gui-mellow/Stat";
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import { ManagedBy } from "@/components/ManagedBy";
import { ErrorNotice } from "@/components/ErrorNotice";
import { HealthBadge } from "@/components/HealthBadge";
import styles from "@/components/page.module.scss";
import { getKube } from "@/lib/kube";
import { settle } from "@/lib/kube/client";
import type { Namespace } from "@/lib/kube/types";
import { acrossNamespaces, withinNamespaces } from "@/lib/namespace/access";
import { BUCKET_PHASE_ORDER, bucketHealth, bucketHref, bucketManager, bucketName } from "@/lib/storage/present";
import { bucketsFor, identityName, isDisabled, keysFor, userEditHref } from "@/lib/storage/users";
import { secretLabel } from "@/lib/storage/types";

/**
 * @param props
 * @param props.namespace only this namespace's users, read in one
 * @param props.namespaces otherwise, the namespaces whose users to list
 * @param props.reached every namespace the person can see
 * @param props.canCreate whether to offer adding one when there are none
 * @returns
 */
export async function UserList({
  namespace,
  namespaces = [],
  reached,
  canCreate = false,
}: {
  namespace?: string;
  namespaces?: Namespace[];
  reached: Namespace[];
  canCreate?: boolean;
}) {
  const kube = await getKube();
  // Buckets from every namespace the person can see, and not only the
  // ones listed, since a user may be given access to a bucket in any
  // of them, and what a user can reach shouldn't be left out
  const [identities, credentials, buckets] = await Promise.all([
    settle(() =>
      namespace
        ? kube.listS3Identities(namespace)
        : withinNamespaces(namespaces, (each) => kube.listS3Identities(each)),
    ),
    settle(() =>
      namespace
        ? kube.listS3Credentials(namespace)
        : acrossNamespaces(namespaces, (each) => kube.listS3Credentials(each)),
    ),
    settle(() => acrossNamespaces(reached, (each) => kube.listBuckets(each))),
  ]);

  if (!identities.ok) {
    return <ErrorNotice error={identities.error} title="Couldn't list users" />;
  }
  if (identities.value.length === 0) {
    const newHref = namespace ? `/storage/users/new?namespace=${encodeURIComponent(namespace)}` : "/storage/users/new";
    return (
      <p className={styles.empty}>
        No users {namespace ? `in ${namespace}` : "yet"}.{" "}
        {canCreate && (
          <>
            <Link href={newHref}>Create one</Link>.
          </>
        )}
      </p>
    );
  }

  const users = identities.value.toSorted(
    (a, b) =>
      (a.metadata.namespace ?? "").localeCompare(b.metadata.namespace ?? "") ||
      a.metadata.name.localeCompare(b.metadata.name),
  );
  const disabled = users.filter(isDisabled).length;
  const withKeys = credentials.ok
    ? users.filter((user) => keysFor(user, credentials.value).length > 0).length
    : undefined;

  return (
    <>
      <div className={styles.stats}>
        <Grid min="180px" gap={4}>
          <Stat label="Users" value={users.length} />
          {withKeys !== undefined && <Stat label="With keys" value={withKeys} total={users.length} meter={false} />}
          <Stat label="Disabled" value={disabled} />
        </Grid>
      </div>

      {!credentials.ok && <ErrorNotice error={credentials.error} title="Couldn't list users' keys" />}
      {!buckets.ok && <ErrorNotice error={buckets.error} title="Couldn't list buckets" />}

      {/* The last thing in its tab, so it takes the panel's edges
          (RouteTabs.module.scss) */}
      <div data-panel-end>
        <Table
          columns={[
            { label: "Name", sortable: true },
            ...(namespace ? [] : [{ label: "Namespace", sortable: true }]),
            { label: "Status", sortable: true },
            "Keys",
            "Buckets",
            "Looked after by",
          ]}
          rows={users.map((user) => {
            const health = bucketHealth(user);
            const name = identityName(user);
            const keys = credentials.ok ? keysFor(user, credentials.value) : [];
            const usable = buckets.ok ? bucketsFor(user, buckets.value) : [];
            const manager = bucketManager(user);
            const account = user.spec.account;
            return [
              {
                value: user.metadata.name,
                display: (
                  <>
                    <Link href={userEditHref(user)}>{user.metadata.name}</Link>
                    {name !== user.metadata.name && <span className={styles.detail}>{name} in SeaweedFS</span>}
                    {account?.displayName && <span className={styles.detail}>{account.displayName}</span>}
                  </>
                ),
              },
              ...(namespace ? [] : [user.metadata.namespace ?? ""]),
              isDisabled(user)
                ? { value: -1, display: <StatusDot tone="neutral">Disabled</StatusDot> }
                : { value: BUCKET_PHASE_ORDER.indexOf(health.state), display: <HealthBadge health={health} /> },
              keys.length === 0 ? (
                <span key="keys" className={styles.detail}>
                  None
                </span>
              ) : (
                <span key="keys">
                  {keys.map((each) => (
                    <code key={each.name} className={styles.code}>
                      {secretLabel(each)}
                    </code>
                  ))}
                </span>
              ),
              usable.length === 0 ? (
                ""
              ) : (
                <span key="buckets">
                  {usable.map(({ bucket, actions }) => (
                    <span key={`${bucket.metadata.namespace}/${bucket.metadata.name}`} className={styles.detail}>
                      <Link href={bucketHref(bucket)}>{bucketName(bucket)}</Link>: {actions.join(", ")}
                    </span>
                  ))}
                </span>
              ),
              <ManagedBy key="manager" manager={manager} />,
            ];
          })}
        />
      </div>
    </>
  );
}
