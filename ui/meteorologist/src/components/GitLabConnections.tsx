"use client";

/**
 * @file
 * A namespace's GitLab connections: the list, removing one, and
 * adding one from a token pasted in.
 *
 * Adding checks the token with GitLab before anything is saved, by
 * listing the projects it can see, so a mistyped or under-scoped token
 * is found here rather than as an empty project list in the
 * application form.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";
import { Table } from "gui-mellow/Table";

import { createGitLabConnection, deleteGitLabConnection } from "@/lib/actions";
import { PROJECT_PAGE, suggestedName, tokenPages, type GitLabConnection } from "@/lib/gitlab/connections";
import { DEFAULT_GITLAB_URL } from "@/lib/webapp/types";
import { InfoDrawer, InfoDrawerEntry } from "./InfoDrawer";
import pageStyles from "./page.module.scss";
import styles from "./WebApplicationForm.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.connections
 * @param props.usedBy the applications updating through each, by connection
 * @returns
 */
export function GitLabConnections({
  namespace,
  connections,
  usedBy,
}: {
  namespace: string;
  connections: GitLabConnection[];
  usedBy: Record<string, string[]>;
}) {
  const router = useRouter();
  const [url, setUrl] = useState(DEFAULT_GITLAB_URL);
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [adding, startAdding] = useTransition();
  const [removing, startRemoving] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const connectionName = name.trim() || suggestedName(url);
  const pages = tokenPages(url);

  const add = () =>
    startAdding(async () => {
      setResult(undefined);
      const created = await createGitLabConnection(namespace, connectionName, url, token);
      if (created.ok) {
        setToken("");
        setName("");
        setResult({
          ok: true,
          message:
            created.value.projects === 0
              ? `Added ${connectionName}, but the token can't see any projects yet. Add its user to the projects, or give it a wider scope.`
              : `Added ${connectionName}. Its token can see ${created.value.projects >= PROJECT_PAGE ? `${PROJECT_PAGE} or more` : created.value.projects} project${created.value.projects === 1 ? "" : "s"}.`,
        });
        router.refresh();
      } else {
        setResult({ ok: false, message: created.error });
      }
    });

  const remove = (connection: string) =>
    startRemoving(async () => {
      setResult(undefined);
      const removed = await deleteGitLabConnection(namespace, connection);
      setResult(removed.ok ? { ok: true, message: `Removed ${connection}.` } : { ok: false, message: removed.error });
      router.refresh();
    });

  return (
    <div className={styles.form}>
      <section className={pageStyles.section}>
        <h2 className={pageStyles.heading}>GitLab connections</h2>
        {connections.length === 0 ? (
          <p className={pageStyles.empty}>None yet. Add one below, and applications here can choose their project.</p>
        ) : (
          <Table
            columns={["Connection", "GitLab", "Used by", ""]}
            rows={connections.map((connection) => [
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
        <h2 className={pageStyles.heading}>
          Add a GitLab connection{" "}
          <InfoDrawer title="Which token to use" label="About GitLab tokens">
            <InfoDrawerEntry title="What it's used for">
              <p>
                Meteorologist lists projects and their images with it. Cirrus keeps a webhook on each application&apos;s
                project with it, and looks up pipelines and image digests. Pulling images is separate: that uses the
                namespace&apos;s registry credentials, which only need <code>read_registry</code>.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="A user made for deployments">
              <p>
                The usual choice on gitlab.com&apos;s Free tier, where group and project access tokens aren&apos;t
                offered.
              </p>
              <ol>
                <li>
                  Make a GitLab user for deployments, and add it to the group, or only the projects that deploy, as{" "}
                  <strong>Maintainer</strong>.
                </li>
                <li>
                  Signed in as that user, make a{" "}
                  <a href={pages.personal} target="_blank" rel="noreferrer">
                    personal access token
                  </a>{" "}
                  with the <code>api</code> scope.
                </li>
              </ol>
              <p>
                It reaches what that user is a member of and nothing else, and nobody&apos;s own account is tied to it.
                The user does count towards the Free tier&apos;s five users in a private group.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="A group access token">
              <p>
                The simplest where it&apos;s offered: a GitLab you run yourselves, or gitlab.com on Premium or Ultimate.
                In the group (
                <a href={pages.groups} target="_blank" rel="noreferrer">
                  your groups
                </a>
                ), Settings → Access tokens → Add new token, with the <strong>Maintainer</strong> role and the{" "}
                <code>api</code> scope. It reaches every project in the group and belongs to the group, so it keeps
                working whoever leaves.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="A project access token">
              <p>
                The same, from one project&apos;s Settings → Access tokens, for a namespace that deploys a single
                project. Only that project is listed.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="A fine-grained personal token">
              <p>
                For the narrowest access, on GitLab 19.2 or later. From{" "}
                <a href={pages.personal} target="_blank" rel="noreferrer">
                  Personal access tokens
                </a>
                , Generate token → Fine-grained token, with these permissions:
              </p>
              <ul>
                <li>
                  Under <em>User</em>: Project: Read. This is what lists projects, and it&apos;s the one most often left
                  out.
                </li>
                <li>
                  Under <em>Group and project</em>, for the groups or projects it&apos;s for:
                  <ul>
                    <li>Project: Read</li>
                    <li>Webhook: Read, Create, Update and Delete</li>
                    <li>Pipeline: Read</li>
                    <li>Container Repository: Read</li>
                  </ul>
                </li>
              </ul>
              <p>
                GitLab checks the token&apos;s permissions and then what its user may do, so the user still has to be a
                Maintainer of those projects, and being an Owner doesn&apos;t make up for a missing permission.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="Expiry and read_api">
              <p>
                Every kind expires, after a year at most unless the GitLab is set otherwise. Add a new connection before
                then and move the applications to it.
              </p>
              <p>
                A token with only <code>read_api</code> lists projects, but Cirrus can&apos;t register its webhook with
                it, so images are only found by checking every ten minutes.
              </p>
            </InfoDrawerEntry>
          </InfoDrawer>
        </h2>
        <div className={styles.fields}>
          <p className={styles.note}>
            Paste a token with the <code>api</code> scope whose user is a Maintainer of the projects to deploy: a group
            access token where GitLab offers one, otherwise the token of a user made for deployments. The icon above has
            the steps for each kind.
          </p>
          <div className={styles.row}>
            <TextField
              label="GitLab"
              placeholder={DEFAULT_GITLAB_URL}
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
            hint={`Checked with GitLab, then kept in a Secret in ${namespace} and nowhere else.`}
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
