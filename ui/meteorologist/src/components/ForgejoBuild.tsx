"use client";

/**
 * @file
 * Building an application's image on the cluster's own Forgejo: whether
 * its repository has the build workflow, adding it if not, and where its
 * builds run.
 *
 * The workflow runs cc-build on the namespace's builder for each push to
 * the branch, which pushes the image tagged with the commit, and Cirrus
 * rolls it out. See lib/forgejo/workflow.ts and docs/builds.md.
 */
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";

import { useAnnounce } from "@/components/StatusBar";
import { addForgejoBuild, hasForgejoBuild } from "@/lib/actions";
import { WORKFLOW_PATH } from "@/lib/forgejo/workflow";
import type { ForgeReport } from "@/lib/mcp/capabilities";
import styles from "./page.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.repository owner/name
 * @param props.branch
 * @param props.tags
 * @param props.builds what Cirrus says about the namespace's builder
 * @param props.webUrl the repository on Forgejo, to link
 * @param props.canEdit
 * @returns
 */
export function ForgejoBuild({
  namespace,
  repository,
  branch,
  tags,
  builds,
  webUrl,
  canEdit,
}: {
  namespace: string;
  repository: string;
  branch: string;
  // The tags it follows, when it follows tags rather than the branch
  tags?: string;
  builds?: ForgeReport["builds"];
  webUrl?: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const [has, setHas] = useState<boolean>();
  const [problem, setProblem] = useState<string>();
  const [adding, startAdding] = useTransition();

  useEffect(() => {
    let current = true;
    void hasForgejoBuild(namespace, repository, branch).then((answer) => {
      if (!current) return;
      if (answer.ok) setHas(answer.value);
      else setProblem(answer.error);
    });
    return () => {
      current = false;
    };
  }, [namespace, repository, branch]);

  const add = () =>
    startAdding(async () => {
      setProblem(undefined);
      const added = await addForgejoBuild(namespace, repository, branch, tags);
      if (added.ok) {
        setHas(true);
        announce(`Added the build workflow to ${repository}`);
        router.refresh();
      } else {
        setProblem(added.error);
      }
    });

  const where =
    builds?.placement === "build-node"
      ? `on the cluster's build node${builds.apparmor === "cc-buildkit" ? ", under its cc-buildkit profile" : ""}`
      : "on the namespace's builder, sharing nodes with everything else";

  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>Building on Forgejo</h2>
      {builds === undefined ? (
        <p className={styles.note}>
          Cirrus hasn&apos;t set up {namespace}&apos;s builder yet. It comes with the namespace&apos;s Forgejo.
        </p>
      ) : builds.problem ? (
        <Alert tone="danger" title="The namespace's builder isn't set up">
          {builds.problem}
        </Alert>
      ) : has === undefined && problem === undefined ? (
        <p className={styles.note}>Looking at {repository}…</p>
      ) : has ? (
        <p className={styles.note}>
          {tags ? (
            <>
              Each tag matching <code>{tags}</code> builds the image {where}, and Cirrus rolls out the newest.
            </>
          ) : (
            <>
              Each push to <code>{branch}</code> builds the image {where}, and Cirrus rolls it out.
            </>
          )}{" "}
          The build is{" "}
          {webUrl ? (
            <a href={`${webUrl}/src/branch/${encodeURIComponent(branch)}/${WORKFLOW_PATH}`}>{WORKFLOW_PATH}</a>
          ) : (
            <code>{WORKFLOW_PATH}</code>
          )}
          {builds.ready ? "." : ". The builder is still starting."}
        </p>
      ) : (
        <Alert
          tone="primary"
          title={`${repository} isn't built here yet`}
          actions={
            canEdit ? (
              <Button size="sm" loading={adding} onClick={add}>
                Add the build workflow
              </Button>
            ) : undefined
          }
        >
          Adding it commits <code>{WORKFLOW_PATH}</code> to <code>{branch}</code>. From then on,{" "}
          {tags ? (
            <>
              each tag matching <code>{tags}</code>
            </>
          ) : (
            "each push"
          )}{" "}
          builds the repository&apos;s Dockerfile {where}, and Cirrus rolls the image out.
        </Alert>
      )}
      {problem && (
        <Alert tone="danger" role="alert">
          {problem}
        </Alert>
      )}
    </section>
  );
}
