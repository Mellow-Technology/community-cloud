/**
 * @file
 * What's happened to an application lately, as a table: when, what,
 * and the detail Cirrus gave. Beside the conditions, which only say
 * how it stands now.
 */
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import { ErrorNotice } from "@/components/ErrorNotice";
import styles from "@/components/page.module.scss";
import { when } from "@/lib/format";
import { isForbidden, type Settled } from "@/lib/kube/client";
import { history, type KubeEvent } from "@/lib/webapp/events";

/**
 * @param props
 * @param props.events the application's Events, or why they couldn't
 *   be read
 * @returns
 */
export function AppHistory({ events }: { events: Settled<KubeEvent[]> }) {
  const happened = events.ok ? history(events.value) : [];
  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>History</h2>
      {!events.ok ? (
        isForbidden(events.error) ? (
          <p className={styles.empty}>
            You can&apos;t read events in this namespace, which is where its history is kept. The &quot;view&quot; role
            there is enough.
          </p>
        ) : (
          <ErrorNotice error={events.error} title="Couldn't read this application's history" />
        )
      ) : happened.length ? (
        <Table
          columns={["When", "What", "About", "Detail"]}
          rows={happened.map((each) => [
            when(each.at) ?? "",
            <StatusDot key="what" tone={each.warning ? "danger" : "success"}>
              {each.count > 1 ? `${each.reason} (${each.count} times)` : each.reason}
            </StatusDot>,
            each.about ?? "",
            each.detail ?? "",
          ])}
        />
      ) : (
        <p className={styles.empty}>
          Nothing has happened to it lately. Cirrus records each rollout, migration and problem as it happens, and the
          cluster keeps them for a day unless it&apos;s set otherwise.
        </p>
      )}
    </section>
  );
}
