"use client";

/**
 * @file
 * Closes a namespace to the others, or leaves it open, for a cluster
 * admin.
 *
 * Both ways ask first, unlike a capability's switch, since both can do
 * harm: opening one lets every pod in the cluster at its databases, and
 * closing one that's in use stops whatever was connecting to it. For
 * the second, the dialog says who has been, from Hubble, so the
 * answer isn't found out from a broken application.
 */
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { Dialog } from "gui-mellow/Dialog";
import { Switch } from "gui-mellow/Switch";

import { findNamespaceCallers, setNamespaceIsolation, type ActionResult } from "@/lib/actions";
import type { Caller } from "@/lib/namespace/callerSummary";
import type { Callers } from "@/lib/namespace/callers";
import confirmStyles from "./ConfirmDelete.module.scss";
import styles from "./CapabilitySwitch.module.scss";

/**
 * A caller, in words.
 *
 * @param caller
 * @returns
 */
function describe({ namespace, workloads }: Caller): string {
  if (namespace === undefined) return "Something outside the cluster, connecting without the Gateway";
  return workloads.length > 0 ? `${namespace} (${workloads.join(", ")})` : namespace;
}

/**
 * Who has been connecting, for the closing dialog.
 *
 * @param props
 * @param props.found missing while it's being looked up
 * @returns
 */
function CallerList({ found }: { found?: ActionResult<Callers> }) {
  if (found === undefined) return <p>Looking at who has been connecting…</p>;
  if (!found.ok || found.value.source === "none") {
    return (
      <Alert tone="warning" title="Couldn't see who connects to it">
        {found.ok ? "Meteorologist has no Hubble Relay to ask on this cluster." : found.error} Check what uses this
        namespace before closing it.
      </Alert>
    );
  }
  const refused = found.value.callers.filter((caller) => caller.standing === "refused");
  const kept = found.value.callers.filter((caller) => caller.standing !== "refused");
  return (
    <>
      {refused.length > 0 ? (
        <Alert tone="danger" title="These have just been connecting, and will be cut off">
          <ul className={confirmStyles.list}>
            {refused.map((caller) => (
              <li key={caller.namespace ?? ""}>{describe(caller)}</li>
            ))}
          </ul>
          <p>Unless a network policy of its own already lets one of them in.</p>
        </Alert>
      ) : (
        <p>Nothing that would be refused has connected just now.</p>
      )}
      {kept.length > 0 && (
        <div>
          <h3 className={confirmStyles.heading}>Connecting, and still let in</h3>
          <ul className={confirmStyles.list}>
            {kept.map((caller) => (
              <li key={caller.namespace}>
                {describe(caller)}
                {caller.standing === "shared" && ", but only to what's shared with it"}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p>
        This only covers the last minute or two, which is all Hubble keeps. Something that connects now and then, such
        as a nightly job, may not be listed.
      </p>
    </>
  );
}

/**
 * @param props
 * @param props.namespace
 * @param props.closed whether it's closed, or on its way to being
 * @returns
 */
export function IsolationSwitch({ namespace, closed }: { namespace: string; closed: boolean }) {
  const router = useRouter();
  const bodyId = useId();
  const [pending, startTransition] = useTransition();
  const [asking, setAsking] = useState<"close" | "open">();
  const [found, setFound] = useState<ActionResult<Callers>>();
  const [error, setError] = useState<string>();

  const ask = (close: boolean) => {
    setError(undefined);
    setAsking(close ? "close" : "open");
    if (close) {
      setFound(undefined);
      void findNamespaceCallers(namespace).then(setFound, () =>
        setFound({ ok: false, error: "Meteorologist didn't answer." }),
      );
    }
  };

  const apply = () =>
    startTransition(async () => {
      const result = await setNamespaceIsolation(namespace, asking === "close");
      setAsking(undefined);
      if (result.ok) router.refresh();
      else setError(result.error);
    });

  const closing = asking === "close";
  return (
    <div className={styles.wrapper}>
      <Switch
        label="Closed to other namespaces"
        checked={closed}
        disabled={pending}
        onChange={(event) => ask(event.target.checked)}
      />
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <Dialog
        open={asking !== undefined}
        onClose={pending ? () => {} : () => setAsking(undefined)}
        title={closing ? `Close ${namespace} to other namespaces?` : `Open ${namespace} to every namespace?`}
        size="sm"
        role="alertdialog"
        aria-describedby={bodyId}
        actions={
          <>
            <Button variant="secondary" onClick={() => setAsking(undefined)} disabled={pending}>
              Cancel
            </Button>
            <Button variant={closing ? "primary" : "danger"} onClick={apply} loading={pending}>
              {closing ? "Close it" : "Open it"}
            </Button>
          </>
        }
      >
        <div id={bodyId} className={confirmStyles.body}>
          {closing ? (
            <>
              <p>
                Pods in other namespaces won&apos;t be able to connect to anything here unless it&apos;s shared with
                them. Applications stay reachable on their own hostnames.
              </p>
              <CallerList found={found} />
            </>
          ) : (
            <p>
              Any pod in the cluster, in anyone&apos;s namespace, will be able to connect to everything here: its
              applications, its databases and its internal tools. To let in one namespace instead, share an offering
              with it.
            </p>
          )}
        </div>
      </Dialog>
    </div>
  );
}
