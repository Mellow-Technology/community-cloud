"use client";

/**
 * @file
 * The switch over the namespaces table that shows the cluster's own
 * namespaces as well, or hides them again.
 *
 * Whether they're shown is in the address (?system=show), so the page
 * is still read on the server and a link to it shows the same rows.
 * The switch only goes to the other address. It replaces a sentence
 * with a link under the table, which sat below every row and didn't
 * look like something to press.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Switch } from "gui-mellow/Switch";

/**
 * @param props
 * @param props.shown whether the page is showing them
 * @param props.count how many there are
 * @returns
 */
export function SystemNamespacesSwitch({ shown, count }: { shown: boolean; count: number }) {
  const router = useRouter();
  // Where the switch was put, shown until the page for it arrives
  const [going, setGoing] = useState(shown);
  const [pending, startGoing] = useTransition();

  return (
    <Switch
      label="Show system namespaces"
      description={`${count === 1 ? "One is" : `${count} are`} the cluster's own, such as kube-system and cert-manager.`}
      checked={pending ? going : shown}
      onChange={(event) => {
        const show = event.target.checked;
        setGoing(show);
        startGoing(() => router.replace(show ? "/namespaces?system=show" : "/namespaces", { scroll: false }));
      }}
    />
  );
}
