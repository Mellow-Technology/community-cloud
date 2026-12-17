/**
 * @file
 * Whether a namespace is closed to the others on the network, who's
 * still let in, and, for a cluster admin, the switch. What's decided
 * is in src/lib/namespace/isolation.ts; this only says it.
 */
import { Alert } from "gui-mellow/Alert";
import { Card } from "gui-mellow/Card";
import { StatusDot } from "gui-mellow/StatusDot";

import type { Isolation } from "@/lib/namespace/isolation";
import { DetailList } from "./DetailList";
import { IsolationSwitch } from "./IsolationSwitch";
import { RefreshSoon } from "./RefreshSoon";
import styles from "./page.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.isolation
 * @param props.shared who its offerings are shared with; missing when
 *   they couldn't be read
 * @param props.trusted the namespaces labelled as trusted, of those the
 *   person can see
 * @param props.canChange whether the person may change the Namespace
 * @returns
 */
export function NamespaceNetwork({
  namespace,
  isolation,
  shared,
  trusted,
  canChange,
}: {
  namespace: string;
  isolation: Isolation;
  shared?: Array<{ namespace: string; offerings: string[] }>;
  trusted: string[];
  canChange: boolean;
}) {
  const others = trusted.filter((each) => each !== namespace);
  return (
    <Card title="Network" level={2}>
      {isolation.state === "failed" ? (
        <Alert tone="danger" title={isolation.label}>
          {isolation.message}
        </Alert>
      ) : (
        <>
          <StatusDot tone={isolation.tone} pulse={isolation.settling}>
            {isolation.label}
          </StatusDot>
          <p className={styles.empty}>{isolation.message}</p>
        </>
      )}
      {canChange && isolation.switchable && <IsolationSwitch namespace={namespace} closed={isolation.closed} />}
      {isolation.closed && isolation.state !== "failed" && (
        <>
          <p className={styles.note}>
            Still let in: its own pods, the Gateway, the cluster&apos;s nodes, and the cluster&apos;s monitoring and
            operators.
          </p>
          <DetailList
            items={[
              {
                label: "Shared with",
                value:
                  shared === undefined
                    ? "Couldn't be read"
                    : shared.length > 0
                      ? shared.map((each) => `${each.namespace}, to ${each.offerings.join(" and ")}`).join("; ")
                      : "No other namespace",
              },
              { label: "Trusted", value: others.join(", ") },
            ]}
          />
        </>
      )}
      {isolation.settling && <RefreshSoon />}
    </Card>
  );
}
