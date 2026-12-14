"use client";

/**
 * @file
 * Choosing an application's image from GitHub: a connection, and one
 * of the repositories its token can see.
 *
 * The image is the one named after the repository in GitHub's
 * container registry, which is where the build workflow pushes it. It
 * isn't looked up: GitHub's registry can only be listed with a classic
 * token that reads packages, which a connection needn't be. One pushed
 * somewhere else is typed over it.
 */
import { useEffect, useRef, useState } from "react";
import { Alert } from "gui-mellow/Alert";
import { ComboboxField, type ComboboxOption } from "gui-mellow/Combobox";
import { SelectField } from "gui-mellow/Field";

import { findGitHubRepositories } from "@/lib/actions";
import type { GitHubConnection, GitHubRepository } from "@/lib/github/connections";
import { forgeTabHref } from "@/lib/namespace/tabs";
import styles from "./WebApplicationForm.module.scss";

// How long typing has to pause before GitHub is asked
const SEARCH_DELAY_MS = 250;

type Found = GitHubRepository & { image: string };

export interface GitHubChoice {
  connection: GitHubConnection;
  repository: GitHubRepository;
  image: string;
}

/**
 * @param props
 * @param props.namespace
 * @param props.connections the namespace's GitHub connections
 * @param props.connection the one chosen
 * @param props.repository the chosen repository, owner/name, if one is
 * @param props.error
 * @param props.onConnection
 * @param props.onChoose given the repository, and the image to run
 * @returns
 */
export function GitHubImagePicker({
  namespace,
  connections,
  connection,
  repository,
  error,
  onConnection,
  onChoose,
}: {
  namespace: string;
  connections: GitHubConnection[];
  connection: string;
  repository: string;
  error?: string;
  onConnection: (connection: GitHubConnection) => void;
  onChoose: (choice: GitHubChoice) => void;
}) {
  const [found, setFound] = useState<Found[]>();
  const [problem, setProblem] = useState<string>();
  const [searching, setSearching] = useState(false);
  const chosen = connections.find((each) => each.name === connection);
  // Only the newest search's answer is shown
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const find = async (query: string) => {
    const asked = (latest.current += 1);
    setSearching(true);
    const answer = await findGitHubRepositories(namespace, connection, query || undefined);
    if (asked !== latest.current) return;
    setSearching(false);
    setProblem(answer.ok ? undefined : answer.error);
    setFound(answer.ok ? answer.value : []);
  };

  // The newest repositories when the form opens, or the connection
  // changes; the form keys this by both
  useEffect(() => {
    if (namespace === "" || connection === "") return;
    let current = true;
    const pending = timer;
    void findGitHubRepositories(namespace, connection).then((answer) => {
      if (!current) return;
      setProblem(answer.ok ? undefined : answer.error);
      setFound(answer.ok ? answer.value : []);
    });
    return () => {
      current = false;
      clearTimeout(pending.current);
    };
  }, [namespace, connection]);

  const search = (next: string) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void find(next.trim()), SEARCH_DELAY_MS);
  };

  const choose = (fullName: string) => {
    const picked = found?.find((each) => each.fullName === fullName);
    if (picked === undefined || chosen === undefined) return;
    const { image, ...repo } = picked;
    onChoose({ connection: chosen, repository: repo, image });
  };

  const options: ComboboxOption[] = [
    ...(repository !== "" && !(found ?? []).some((each) => each.fullName === repository)
      ? [{ value: repository, label: repository }]
      : []),
    ...(found ?? []).map((each) => ({
      value: each.fullName,
      label: each.fullName,
      description: each.private ? "Private" : "Public",
    })),
  ];

  return (
    <div className={styles.fields}>
      <SelectField
        label="GitHub connection"
        required
        value={connection}
        error={connection === "" ? error : undefined}
        hint={<>{namespace !== "" && <a href={forgeTabHref(namespace, "github")}>Manage connections</a>}</>}
        onChange={(event) => {
          const next = connections.find((each) => each.name === event.target.value);
          if (next !== undefined) onConnection(next);
        }}
        options={[
          { value: "", label: "Choose a connection", disabled: true },
          ...connections.map((each) => ({
            value: each.name,
            label: `${each.name} (${each.url.replace(/^https?:\/\//, "")})`,
          })),
        ]}
      />
      {connection !== "" && (
        <ComboboxField
          label="Repository"
          required
          placeholder="Search by name, or type owner/name"
          value={repository}
          options={options}
          filter={false}
          loading={found === undefined || searching}
          onInputChange={search}
          onChange={choose}
          emptyMessage="None of the token's newest hundred repositories matches that. Type one in full, as owner/name."
          error={error}
          hint="The most recently pushed to first. Type to search."
        />
      )}
      {problem && (
        <Alert tone="danger" role="alert">
          {problem}
        </Alert>
      )}
    </div>
  );
}
