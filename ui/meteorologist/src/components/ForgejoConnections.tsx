"use client";

/**
 * @file
 * A namespace's Forgejo: the cluster's own, which Cirrus sets up when
 * the namespace has the Forgejo capability, and connections to any
 * other Forgejo, added from a token.
 *
 * The cluster's own needs nothing pasted. Turning Forgejo on has
 * Cirrus make the namespace an organization there, a bot with a token,
 * a pull Secret for the registry and a hook on the organization, and
 * what it says about that comes from its capabilities report.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";
import { Table } from "gui-mellow/Table";

import { CapabilitySwitch } from "@/components/CapabilitySwitch";
import { createForgejoConnection, deleteForgejoConnection } from "@/lib/actions";
import { tokenPage, type ForgejoConnection } from "@/lib/forgejo/connections";
import type { ForgeReport } from "@/lib/mcp/capabilities";
import pageStyles from "./page.module.scss";
import styles from "./WebApplicationForm.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.builtin the cluster's own Forgejo's address, when it has one
 * @param props.enabled whether the namespace has the Forgejo capability
 * @param props.canEnable whether the person may turn it on or off
 * @param props.report what Cirrus says about setting it up
 * @param props.connections the namespace's Forgejo connections
 * @param props.usedBy the applications updating through each, by connection
 * @returns
 */
export function ForgejoConnections({
  namespace,
  builtin,
  enabled,
  canEnable,
  report,
  connections,
  usedBy,
}: {
  namespace: string;
  builtin?: string;
  enabled: boolean;
  canEnable: boolean;
  report?: ForgeReport;
  connections: ForgejoConnection[];
  usedBy: Record<string, string[]>;
}) {
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [adding, startAdding] = useTransition();
  const [removing, startRemoving] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const others = connections.filter((each) => !each.builtin);
  const own = connections.find((each) => each.builtin);
  const host =
    url
      .trim()
      .replace(/^https?:\/\//, "")
      .split(/[/:]/)[0] ?? "";
  const connectionName = name.trim() || (host ? host.replace(/[^a-z0-9]+/gi, "-").toLowerCase() : "forgejo");

  const add = () =>
    startAdding(async () => {
      setResult(undefined);
      const created = await createForgejoConnection(namespace, connectionName, url, token);
      if (created.ok) {
        setToken("");
        setName("");
        setResult({ ok: true, message: `Added ${connectionName}, for ${created.value.login}.` });
        router.refresh();
      } else {
        setResult({ ok: false, message: created.error });
      }
    });

  const remove = (connection: string) =>
    startRemoving(async () => {
      setResult(undefined);
      const removed = await deleteForgejoConnection(namespace, connection);
      setResult(removed.ok ? { ok: true, message: `Removed ${connection}.` } : { ok: false, message: removed.error });
      router.refresh();
    });

  return (
    <div className={styles.form}>
      {builtin !== undefined && (
        <section className={pageStyles.section}>
          <h2 className={pageStyles.heading}>The cluster&apos;s Forgejo</h2>
          <div className={styles.fields}>
            <CapabilitySwitch
              namespace={namespace}
              capability="forgejo"
              enabled={enabled}
              readOnly={!canEnable}
              label={enabled ? "On" : "Off"}
            />
            {!enabled ? (
              <p className={styles.note}>
                Turned on, Cirrus gives {namespace} an organization of its own on{" "}
                <a href={builtin}>{builtin.replace(/^https?:\/\//, "")}</a>, named after it, and everything its
                applications need to deploy from it: a bot that can write there, its token, a pull Secret for the
                registry, and a hook that tells Cirrus when an image is pushed. Nothing to paste.
              </p>
            ) : report?.ready && own ? (
              <Alert tone="success" title={`Ready: ${report.organization}`}>
                Repositories made in{" "}
                <a href={`${report.url}/${encodeURIComponent(report.organization)}`}>
                  {report.organization} on {report.url.replace(/^https?:\/\//, "")}
                </a>{" "}
                can be chosen when making an application here, and images pushed to{" "}
                <code>
                  {report.registry}/{report.organization}/…
                </code>{" "}
                are rolled out. Cirrus keeps the token in <code>{report.connection}</code>
                {(usedBy[own.name] ?? []).length > 0 ? `, used by ${(usedBy[own.name] ?? []).join(", ")}` : ""}.
                <br />
                {report.builds === undefined
                  ? "Its builder isn't set up yet."
                  : report.builds.problem
                    ? `Its builder isn't set up: ${report.builds.problem}`
                    : `Builds run on ${namespace}'s builder${report.builds.ready ? "" : " (starting)"}, ${
                        report.builds.placement === "build-node"
                          ? `on the cluster's build node${report.builds.apparmor === "cc-buildkit" ? ", under its cc-buildkit AppArmor profile" : ", with AppArmor off until the build-node bundle loads its profile"}`
                          : "sharing nodes with everything else, with AppArmor off (see docs/builds.md)"
                      }.`}
              </Alert>
            ) : report?.problem ? (
              <Alert tone="danger" title="Cirrus couldn't set it up yet">
                {report.problem} It tries again every few minutes.
              </Alert>
            ) : (
              <Alert tone="primary" title="Setting up">
                Cirrus is making {namespace}&apos;s organization, bot and token. This takes a moment.
              </Alert>
            )}
          </div>
        </section>
      )}

      <section className={pageStyles.section}>
        <h2 className={pageStyles.heading}>
          {builtin !== undefined ? "Other Forgejo connections" : "Forgejo connections"}
        </h2>
        {others.length === 0 ? (
          <p className={pageStyles.empty}>None. Add one below to deploy from another Forgejo, such as Codeberg.</p>
        ) : (
          <Table
            columns={["Connection", "Forgejo", "Used by", ""]}
            rows={others.map((connection) => [
              <code key="name">{connection.name}</code>,
              connection.url,
              (usedBy[connection.name] ?? []).join(", ") || "Nothing yet",
              <Button
                key="remove"
                size="sm"
                variant="ghost"
                loading={removing}
                disabled={(usedBy[connection.name] ?? []).length > 0}
                title={(usedBy[connection.name] ?? []).length > 0 ? "Applications still update through it" : undefined}
                onClick={() => remove(connection.name)}
              >
                Remove
              </Button>,
            ])}
          />
        )}
      </section>

      <section className={pageStyles.section}>
        <h2 className={pageStyles.heading}>Add a Forgejo connection</h2>
        <div className={styles.fields}>
          <p className={`${styles.note} ${styles.noteBlock}`}>
            An access token from the Forgejo&apos;s Settings → Applications
            {url.trim() !== "" && /^https?:\/\//.test(url.trim()) ? (
              <>
                {" "}
                (<a href={tokenPage(url)}>here</a>)
              </>
            ) : null}
            , with <code>read:repository</code> and <code>read:user</code> to choose repositories, and{" "}
            <code>write:repository</code> for Cirrus to add a hook to each application&apos;s repository. Pulling its
            images needs <code>read:package</code> in a pull Secret too, in the namespace&apos;s settings.
          </p>
          <div className={styles.row}>
            <TextField
              label="Forgejo"
              placeholder="https://codeberg.org"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
            <TextField
              label="Name"
              placeholder={connectionName}
              hint="The Secret it's kept in."
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <TextField
            label="Access token"
            type="password"
            autoComplete="off"
            hint={`Checked with Forgejo, then kept in a Secret in ${namespace} and nowhere else.`}
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <div>
            <Button loading={adding} disabled={token.trim() === "" || url.trim() === ""} onClick={add}>
              Add connection
            </Button>
          </div>
          {result && (
            <Alert tone={result.ok ? "success" : "danger"} role="status">
              {result.message}
            </Alert>
          )}
        </div>
      </section>
    </div>
  );
}
