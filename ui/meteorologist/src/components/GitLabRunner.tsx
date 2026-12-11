"use client";

/**
 * @file
 * A namespace's own GitLab runner, on its Forges tab: giving it one
 * from a token pasted in, how the one it has is doing, whether the
 * builds Meteorologist serves are written for it, and taking it away.
 *
 * The runner is made in GitLab, which is where its token comes from;
 * Cirrus runs it on the cluster while the namespace holds that token
 * (lib/gitlab/runner.ts), each job in a pod of its own. See
 * docs/builds.md.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";

import { removeGitLabRunner, saveGitLabRunner, setGitLabBuildRunner } from "@/lib/actions";
import { CLUSTER_RUNNER_TAG } from "@/lib/gitlab/builds";
import { runnerProblem } from "@/lib/gitlab/runner";
import type { GitLabBuilderReport } from "@/lib/mcp/capabilities";
import { DEFAULT_GITLAB_URL } from "@/lib/webapp/types";
import pageStyles from "./page.module.scss";
import styles from "./WebApplicationForm.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.exists whether the namespace holds a runner's token
 * @param props.report what Cirrus says about the runner, once it has looked
 * @param props.clusterBuilds whether the builds are served for it
 * @returns
 */
export function GitLabRunner({
  namespace,
  exists,
  report,
  clusterBuilds,
}: {
  namespace: string;
  exists: boolean;
  report?: GitLabBuilderReport;
  clusterBuilds: boolean;
}) {
  const router = useRouter();
  const [url, setUrl] = useState(report?.url ?? DEFAULT_GITLAB_URL);
  const [token, setToken] = useState("");
  const [saving, startSaving] = useTransition();
  const [removing, startRemoving] = useTransition();
  const [switching, startSwitching] = useTransition();
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const problem = token.trim() === "" ? undefined : runnerProblem(url, token);

  const save = () =>
    startSaving(async () => {
      setResult(undefined);
      const saved = await saveGitLabRunner(namespace, url, token);
      if (saved.ok) {
        setToken("");
        setResult({
          ok: true,
          message: exists
            ? "The token is changed. Cirrus starts the runner again with it."
            : "GitLab knows the token. Cirrus starts the runner within a few minutes, and the builds below are now served for it.",
        });
      } else {
        setResult({ ok: false, message: saved.error });
      }
      router.refresh();
    });

  const remove = () =>
    startRemoving(async () => {
      setResult(undefined);
      setConfirmingRemove(false);
      const removed = await removeGitLabRunner(namespace);
      setResult(
        removed.ok
          ? {
              ok: true,
              message:
                "Removed. Cirrus takes the runner off the cluster, and the builds are served for GitLab's runners again. Delete the runner in GitLab too.",
            }
          : { ok: false, message: removed.error },
      );
      router.refresh();
    });

  const serveFor = (cluster: boolean) =>
    startSwitching(async () => {
      setResult(undefined);
      const changed = await setGitLabBuildRunner(namespace, cluster);
      setResult(
        changed.ok
          ? {
              ok: true,
              message: cluster
                ? "The builds are served for this runner, from each project's next pipeline."
                : "The builds are served for GitLab's runners, from each project's next pipeline.",
            }
          : { ok: false, message: changed.error },
      );
      router.refresh();
    });

  const builds = report?.builds;
  const where =
    builds?.placement === "build-node"
      ? `on the cluster's build node${builds.apparmor === "cc-buildkit" ? ", under its cc-buildkit profile" : ""}`
      : "sharing nodes with everything else, with AppArmor off";

  return (
    <section className={`${pageStyles.section} ${styles.narrow}`}>
      <h2 className={pageStyles.heading}>A GitLab runner on the cluster</h2>
      <div className={styles.fields}>
        <p className={styles.note}>
          Cirrus can run a GitLab runner for this namespace, so its projects&apos; pipelines build here rather than on
          GitLab&apos;s runners. Each job runs in a pod of its own, in a namespace kept for {namespace}&apos;s builds,
          in a user namespace with no access to the cluster. The builds below can then run on it, with no Docker in
          Docker.
        </p>

        {exists &&
          (builds === undefined ? (
            <p className={styles.note}>Cirrus hasn&apos;t looked at the runner yet. It does within a few minutes.</p>
          ) : builds.problem ? (
            <Alert tone="danger" title="The runner isn't set up">
              {builds.problem}
            </Alert>
          ) : (
            <p className={styles.note}>
              The runner answers to {report?.url}, and its jobs run {where}.{" "}
              {builds.ready ? "It's running." : "It's still starting."}
            </p>
          ))}

        {exists && (
          <div className={styles.fields}>
            <p className={styles.note}>
              {clusterBuilds ? (
                <>
                  The builds below are served for this runner: their jobs ask for the tag{" "}
                  <code>{CLUSTER_RUNNER_TAG}</code>, and build with BuildKit rather than Docker in Docker.
                </>
              ) : (
                <>The builds below are served for GitLab&apos;s runners, not this one.</>
              )}
            </p>
            <div>
              <Button variant="secondary" loading={switching} onClick={() => serveFor(!clusterBuilds)}>
                {clusterBuilds ? "Build on GitLab's runners instead" : "Build on this runner"}
              </Button>
            </div>
          </div>
        )}

        <div className={`${styles.note} ${styles.noteBlock}`}>
          <p>{exists ? "To change its token, make a runner in GitLab as before:" : "To set one up:"}</p>
          <ol>
            <li>
              In GitLab, open the group (Build → Runners → New group runner) or a single project (Settings → CI/CD →
              Runners → New project runner).
            </li>
            <li>
              Give it the tag <code>{CLUSTER_RUNNER_TAG}</code>, and leave &quot;Run untagged jobs&quot; off unless
              every job in those projects should run here.
            </li>
            <li>
              Create it, and paste the runner authentication token GitLab shows, which starts <code>glrt-</code>. None
              of GitLab&apos;s other steps are needed.
            </li>
          </ol>
        </div>
        <TextField label="GitLab" value={url} onChange={(event) => setUrl(event.target.value)} />
        <TextField
          label="Runner authentication token"
          type="password"
          autoComplete="off"
          value={token}
          error={problem}
          onChange={(event) => setToken(event.target.value)}
        />
        <div>
          <Button loading={saving} disabled={token.trim() === "" || problem !== undefined} onClick={save}>
            {exists ? "Change the token" : "Set up the runner"}
          </Button>{" "}
          {exists &&
            (confirmingRemove ? (
              <>
                <Button variant="danger" loading={removing} onClick={remove}>
                  Remove it, stopping builds here
                </Button>{" "}
                <Button variant="ghost" onClick={() => setConfirmingRemove(false)}>
                  Keep it
                </Button>
              </>
            ) : (
              <Button variant="secondary" onClick={() => setConfirmingRemove(true)}>
                Remove the runner
              </Button>
            ))}
        </div>

        {result && (
          <Alert tone={result.ok ? "success" : "danger"} role="status">
            {result.message}
          </Alert>
        )}
      </div>
    </section>
  );
}
