"use client";

/**
 * @file
 * Building an application's image on GitHub: whether its repository
 * has the build workflow, and adding it if not.
 *
 * The workflow builds on GitHub's own runners and pushes the image to
 * GitHub's registry, tagged with the commit, and Cirrus rolls it out.
 * Nothing is built on the cluster. See lib/github/workflow.ts.
 *
 * It's an offer, not a requirement. A repository that already pushes
 * an image for each commit, by any workflow, to any registry the
 * namespace can pull from, is rolled out without it.
 */
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";

import { useAnnounce } from "@/components/StatusBar";
import { addGitHubBuild, hasGitHubBuild } from "@/lib/actions";
import { WORKFLOW_PATH } from "@/lib/github/workflow";
import styles from "./page.module.scss";

/**
 * @param props
 * @param props.namespace
 * @param props.connection the GitHub connection it updates through
 * @param props.repository owner/name
 * @param props.branch
 * @param props.tags
 * @param props.image the image the application runs, without a tag
 * @param props.webUrl the repository on GitHub, to link
 * @param props.canEdit
 * @returns
 */
export function GitHubBuild({
  namespace,
  connection,
  repository,
  branch,
  tags,
  image,
  webUrl,
  canEdit,
}: {
  namespace: string;
  connection: string;
  repository: string;
  branch: string;
  // The tags it follows, when it follows tags rather than the branch
  tags?: string;
  image: string;
  webUrl: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const [has, setHas] = useState<boolean>();
  const [problem, setProblem] = useState<string>();
  const [adding, startAdding] = useTransition();

  useEffect(() => {
    let current = true;
    void hasGitHubBuild(namespace, connection, repository, branch).then((answer) => {
      if (!current) return;
      if (answer.ok) setHas(answer.value);
      else setProblem(answer.error);
    });
    return () => {
      current = false;
    };
  }, [namespace, connection, repository, branch]);

  const add = () =>
    startAdding(async () => {
      setProblem(undefined);
      const added = await addGitHubBuild(namespace, connection, repository, branch, tags);
      if (added.ok) {
        setHas(true);
        announce(`Added the build workflow to ${repository}`);
        router.refresh();
      } else {
        setProblem(added.error);
      }
    });

  const each = tags ? (
    <>
      each tag matching <code>{tags}</code>
    </>
  ) : (
    <>
      each push to <code>{branch}</code>
    </>
  );

  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>Building on GitHub</h2>
      {has === undefined && problem === undefined ? (
        <p className={styles.note}>Looking at {repository}…</p>
      ) : has ? (
        <p className={styles.note}>
          For {each}, GitHub&apos;s runners build the image and push it to its registry, and Cirrus rolls{" "}
          {tags ? "out the newest" : "it out"}. The build is{" "}
          <a href={`${webUrl}/blob/${encodeURIComponent(branch)}/${WORKFLOW_PATH}`}>{WORKFLOW_PATH}</a>. A private
          repository&apos;s image is private too, so {namespace} needs a pull Secret for it.
        </p>
      ) : has === false ? (
        <Alert
          tone="primary"
          title={`${repository} has no build from Meteorologist`}
          actions={
            canEdit ? (
              <Button size="sm" loading={adding} onClick={add}>
                Add the build workflow
              </Button>
            ) : undefined
          }
        >
          If something already pushes <code>{image}</code> for each commit, there&apos;s nothing to add: Cirrus rolls it
          out as it is. Otherwise, adding it commits <code>{WORKFLOW_PATH}</code> to <code>{branch}</code>. From then
          on, {each} builds the repository&apos;s Dockerfile on GitHub&apos;s runners and pushes the image there, tagged
          with its commit. Nothing is built on the cluster.
        </Alert>
      ) : null}
      {problem && (
        <Alert tone="danger" role="alert">
          {problem}
        </Alert>
      )}
    </section>
  );
}
