/**
 * @file
 * The office applications: where each one is, whether it's up, how
 * people sign in, and how an administrator gets in.
 *
 * Made from the records the installer leaves of each package it
 * installs (see src/lib/office.ts), so it lists what was installed,
 * not what happens to be running. A password is never part of the
 * page; AdminCredential reads it on request, as whoever asks.
 *
 * A table, a row to an application, so a dozen of them can be looked
 * down at once. What's read rarely is behind the information icon
 * beside each name, in a drawer (InfoDrawer): the note, how people
 * sign in, and signing in as an administrator, set out step by step
 * since it's done rarely and has to be got right.
 */
import type { Metadata } from "next";
import { Table } from "gui-mellow/Table";

import { AdminCredential } from "@/components/AdminCredential";
import { CopyableCode } from "@/components/CopyableCode";
import { ErrorNotice } from "@/components/ErrorNotice";
import { HealthBadge } from "@/components/HealthBadge";
import { InfoDrawer, InfoDrawerEntry } from "@/components/InfoDrawer";
import { PageHeader } from "@/components/PageHeader";
import pageStyles from "@/components/page.module.scss";
import styles from "./office.module.scss";
import { getKube } from "@/lib/kube";
import { isForbidden, settle } from "@/lib/kube/client";
import { getIsAdmin } from "@/lib/reach";
import { HEALTH_ORDER } from "@/lib/webapp/health";
import {
  RECORD_NAMESPACE,
  SIGN_IN_LABELS,
  officeApps,
  officeHealth,
  readPackageRecords,
  type OfficeRecord,
} from "@/lib/office";

export const metadata: Metadata = { title: "Office" };

/**
 * How an administrator gets in, step by step: where to go, the name to
 * sign in with, and the password, shown on request. One that's made
 * some other way, such as the first to sign up, is said in words.
 *
 * @param props
 * @param props.record
 * @returns
 */
function Administrator({ record }: { record: OfficeRecord }) {
  const { admin, url, signIn } = record.app;
  if (admin === undefined) return null;
  if ("how" in admin) {
    return <p className={styles.adminHow}>{admin.how}</p>;
  }
  const credential = admin.login !== undefined ? "password" : "token";
  return (
    <ol className={styles.steps}>
      <li>
        Open{" "}
        <a href={url} target="_blank" rel="noreferrer">
          {url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
        </a>
        {signIn === "gate"
          ? ", getting past the gate in front of it by signing in through Authentik"
          : signIn === "authentik" && admin.login !== undefined
            ? ", and choose to sign in with its own account rather than through Authentik"
            : ""}
        .
      </li>
      {admin.login !== undefined && (
        <li>
          Sign in as <CopyableCode text={admin.login} />.
        </li>
      )}
      <li>
        {admin.login !== undefined ? "With the password:" : "With this token:"}
        <div className={styles.stepValue}>
          <AdminCredential packageName={record.name} label={credential} />
        </div>
      </li>
    </ol>
  );
}

/**
 * @returns
 */
export default async function OfficePage() {
  if (!(await getIsAdmin())) {
    return (
      <>
        <PageHeader eyebrow="Community Cloud" title="Office" />
        <p className={pageStyles.empty}>Office is for cluster admins.</p>
      </>
    );
  }
  const kube = await getKube();
  const records = await settle(() => readPackageRecords(kube));
  const apps = records.ok ? officeApps(records.value) : [];

  // Each namespace's workloads once, however many applications are in it
  const namespaces = [...new Set(apps.map((record) => record.namespace))];
  const workloads = new Map(
    await Promise.all(
      namespaces.map(async (namespace) => [namespace, await settle(() => kube.listWorkloads(namespace))] as const),
    ),
  );
  const healthOf = (record: OfficeRecord) => {
    const found = workloads.get(record.namespace);
    return found?.ok ? officeHealth(record, found.value) : undefined;
  };

  return (
    <>
      <PageHeader
        eyebrow="Community Cloud"
        title="Office"
        description="The applications this cluster runs for its people, and how to get into each one."
      />

      {!records.ok ? (
        isForbidden(records.error) ? (
          <p className={pageStyles.empty}>
            What&apos;s installed is recorded in the {RECORD_NAMESPACE} namespace, which only cluster admins can read.
          </p>
        ) : (
          <ErrorNotice error={records.error} title="Couldn't read what's installed" />
        )
      ) : apps.length === 0 ? (
        <p className={pageStyles.empty}>
          No office applications are on record. Each one&apos;s install records it; for a cluster installed before that,
          run{" "}
          <code className={pageStyles.mono}>
            community-cloud run-bundle package-records &lt;server&gt; cc.config.json
          </code>
          .
        </p>
      ) : (
        <Table
          columns={[
            { label: "Application", sortable: true },
            "Address",
            { label: "Health", sortable: true },
            "Version",
            { label: "Recorded", sortable: true },
          ]}
          rows={apps.map((record) => {
            const health = healthOf(record);
            const { title, url, signIn, note, admin } = record.app;
            return [
              {
                value: title,
                // Its drawer opens from beside its name, not from a
                // column of icons with nothing to head it
                display: (
                  <span className={styles.name}>
                    {title}
                    <InfoDrawer title={title} label={`Notes and signing in to ${title}`}>
                      {note && (
                        <InfoDrawerEntry title="Note">
                          <p>{note}</p>
                        </InfoDrawerEntry>
                      )}
                      <InfoDrawerEntry title="Signing in">
                        <p>{SIGN_IN_LABELS[signIn]}.</p>
                      </InfoDrawerEntry>
                      {admin && (
                        <InfoDrawerEntry title="Signing in as its administrator">
                          <Administrator record={record} />
                        </InfoDrawerEntry>
                      )}
                    </InfoDrawer>
                  </span>
                ),
              },
              <a key="address" href={url} target="_blank" rel="noreferrer">
                {url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              </a>,
              {
                // Applications whose health couldn't be read sort last
                value: health ? HEALTH_ORDER.indexOf(health.state) : HEALTH_ORDER.length,
                display: health ? <HealthBadge health={health} showMessage /> : "",
              },
              record.chartVersion ?? "",
              {
                value: record.updated ?? "",
                display: record.updated
                  ? new Date(record.updated).toLocaleDateString("en", { dateStyle: "medium" })
                  : "",
              },
            ];
          })}
        />
      )}
    </>
  );
}
