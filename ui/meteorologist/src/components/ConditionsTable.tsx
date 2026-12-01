/**
 * @file
 * A resource's status conditions, as a table: what each says, whether
 * it holds, why, and since when. An application's, from Cirrus, and a
 * bucket's, from SeaweedFS's operator.
 */
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import styles from "@/components/page.module.scss";
import { when } from "@/lib/format";
import type { Condition } from "@/lib/kube/types";

/**
 * @param props
 * @param props.conditions
 * @param props.reporter who reports them, for when there are none yet:
 *   "Cirrus"
 * @returns
 */
export function ConditionsTable({ conditions, reporter }: { conditions: Condition[] | undefined; reporter: string }) {
  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>Conditions</h2>
      {conditions?.length ? (
        <Table
          columns={["Condition", "Status", "Reason", "Message", "Since"]}
          rows={conditions.map((condition) => [
            condition.type,
            <StatusDot
              key="status"
              tone={condition.status === "True" ? "success" : condition.status === "False" ? "danger" : "neutral"}
            >
              {condition.status}
            </StatusDot>,
            condition.reason ?? "",
            condition.message ?? "",
            when(condition.lastTransitionTime) ?? "",
          ])}
        />
      ) : (
        <p className={styles.empty}>{reporter} hasn&apos;t reported any conditions yet.</p>
      )}
    </section>
  );
}
