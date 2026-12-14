"use client";

/**
 * @file
 * A namespace's GitHub connections: access tokens, each kept in a
 * Secret, through which its applications are rolled out from
 * repositories on GitHub.
 *
 * A token is asked for, classic or fine-grained, and what each needs
 * is said here, because the two differ in a way that matters: GitHub's
 * container registry only takes classic tokens, so a private image
 * needs one of those in a pull Secret whichever kind the connection
 * uses.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";
import { Table } from "gui-mellow/Table";

import { createGitHubConnection, deleteGitHubConnection } from "@/lib/actions";
import { DEFAULT_URL, tokenPage, type GitHubConnection } from "@/lib/github/connections";
import pageStyles from "./page.module.scss";
import styles from "./WebApplicationForm.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.connections the namespace's GitHub connections
 * @param props.usedBy the applications updating through each, by connection
 * @returns
 */
export function GitHubConnections({
  namespace,
  connections,
  usedBy,
}: {
  namespace: string;
  connections: GitHubConnection[];
  usedBy: Record<string, string[]>;
}) {
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [adding, startAdding] = useTransition();
  const [removing, startRemoving] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const instance = url.trim() === "" ? DEFAULT_URL : url.trim();
  const host = instance.replace(/^https?:\/\//, "").split(/[/:]/)[0] ?? "";
  const connectionName =
    name.trim() || (instance === DEFAULT_URL ? "github" : `github-${host.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`);

  const add = () =>
    startAdding(async () => {
      setResult(undefined);
      const created = await createGitHubConnection(namespace, connectionName, instance, token);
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
      const removed = await deleteGitHubConnection(namespace, connection);
      setResult(removed.ok ? { ok: true, message: `Removed ${connection}.` } : { ok: false, message: removed.error });
      router.refresh();
    });

  return (
    <div className={styles.form}>
      <section className={pageStyles.section}>
        <h2 className={pageStyles.heading}>GitHub connections</h2>
        {connections.length === 0 ? (
          <p className={pageStyles.empty}>
            None. Add one below to roll out applications from repositories on GitHub, as their images are pushed.
          </p>
        ) : (
          <Table
            columns={["Connection", "GitHub", "Used by", ""]}
            rows={connections.map((connection) => [
              <code key="name">{connection.name}</code>,
              connection.url.replace(/^https?:\/\//, ""),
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
        <h2 className={pageStyles.heading}>Add a GitHub connection</h2>
        <div className={styles.fields}>
          <p className={`${styles.note} ${styles.noteBlock}`}>
            A personal access token from GitHub&apos;s Settings → Developer settings (
            <a href={tokenPage(instance)}>here</a>), of either kind:
          </p>
          <ul className={`${styles.note} ${styles.noteBlock}`}>
            <li>
              <strong>Fine-grained</strong>, for the repositories to deploy: <code>Contents</code> read, to see their
              commits; <code>Webhooks</code> read and write, so GitHub tells Cirrus about a new image at once; and{" "}
              <code>Contents</code> and <code>Workflows</code> read and write to have Meteorologist add the build
              workflow.
            </li>
            <li>
              <strong>Classic</strong>: <code>repo</code>, and <code>workflow</code> to add the build workflow.
            </li>
          </ul>
          <p className={`${styles.note} ${styles.noteBlock}`}>
            Without the webhook permission it still works, by checking every ten minutes. A private image also needs a
            pull Secret, in the namespace&apos;s settings, and GitHub&apos;s registry only takes a classic token there,
            with <code>read:packages</code>.
          </p>
          <div className={styles.row}>
            <TextField
              label="GitHub"
              placeholder={DEFAULT_URL}
              hint="Leave empty for github.com. A GitHub Enterprise's own address otherwise."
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
            hint={`Checked with GitHub, then kept in a Secret in ${namespace} and nowhere else.`}
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <div>
            <Button loading={adding} disabled={token.trim() === ""} onClick={add}>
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
