"use client";

/**
 * @file
 * Choosing an application's image from Forgejo: a connection, one of
 * the repositories its token can see, and the image it runs.
 *
 * With the cluster's own Forgejo, the connection is the one Cirrus
 * made for the namespace, and its token sees the namespace's
 * organization: there's nothing to choose but the repository. The
 * image is the one named after the repository on Forgejo's registry,
 * which is where Forgejo links it, even before the first push; one
 * already pushed under the repository, such as a bake target, can be
 * picked instead.
 */
import { useEffect, useRef, useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { ComboboxField, type ComboboxOption } from "gui-mellow/Combobox";
import { SelectField } from "gui-mellow/Field";

import { findForgejoImages, findForgejoRepositories } from "@/lib/actions";
import type { ForgejoConnection, ForgejoRepository } from "@/lib/forgejo/connections";
import styles from "./WebApplicationForm.module.scss";

// How long typing has to pause before Forgejo is searched
const SEARCH_DELAY_MS = 250;

export interface ForgejoChoice {
  connection: ForgejoConnection;
  repository: ForgejoRepository;
  image?: string;
}

/**
 * @param props
 * @param props.namespace
 * @param props.connections the namespace's Forgejo connections
 * @param props.connection the one chosen
 * @param props.repository the chosen repository, owner/name, if one is
 * @param props.image the image the form has now
 * @param props.error
 * @param props.onConnection
 * @param props.onChoose given the repository, and the image to run
 * @param props.onImage given an image picked from those pushed
 * @returns
 */
export function ForgejoImagePicker({
  namespace,
  connections,
  connection,
  repository,
  image,
  error,
  onConnection,
  onChoose,
  onImage,
}: {
  namespace: string;
  connections: ForgejoConnection[];
  connection: string;
  repository: string;
  image: string;
  error?: string;
  onConnection: (connection: ForgejoConnection) => void;
  onChoose: (choice: ForgejoChoice) => void;
  onImage: (image: string) => void;
}) {
  const [found, setFound] = useState<ForgejoRepository[]>();
  const [images, setImages] = useState<string[]>([]);
  const [problem, setProblem] = useState<string>();
  const [searching, setSearching] = useState(false);
  const [looking, startLooking] = useTransition();
  const chosen = connections.find((each) => each.name === connection);
  // Only the newest search's answer is shown
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const find = async (query: string) => {
    const asked = (latest.current += 1);
    setSearching(true);
    const answer = await findForgejoRepositories(namespace, connection, query || undefined);
    if (asked !== latest.current) return;
    setSearching(false);
    if (answer.ok) {
      setProblem(undefined);
      setFound(answer.value);
    } else {
      setProblem(answer.error);
      setFound([]);
    }
  };

  // The newest repositories when the form opens, or the connection
  // changes; the form keys this by both
  useEffect(() => {
    if (namespace === "" || connection === "") return;
    let current = true;
    const pending = timer;
    void findForgejoRepositories(namespace, connection).then((answer) => {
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
    startLooking(async () => {
      setProblem(undefined);
      const answer = await findForgejoImages(namespace, connection, picked.fullName);
      if (answer.ok) {
        setImages(answer.value.images);
        onChoose({ connection: chosen, repository: picked, image: answer.value.suggested });
      } else {
        setImages([]);
        onChoose({ connection: chosen, repository: picked });
        setProblem(answer.error);
      }
    });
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

  // Only the cluster's own, with nothing else to choose from: no
  // connection to show at all
  const onlyBuiltin = connections.length === 1 && connections[0]?.builtin === true;

  return (
    <div className={styles.fields}>
      {!onlyBuiltin && (
        <SelectField
          label="Forgejo connection"
          required
          value={connection}
          error={connection === "" ? error : undefined}
          hint={
            <>
              {namespace !== "" && (
                <a href={`/namespaces/${encodeURIComponent(namespace)}?tab=forges`}>Manage connections</a>
              )}
            </>
          }
          onChange={(event) => {
            const next = connections.find((each) => each.name === event.target.value);
            if (next !== undefined) onConnection(next);
          }}
          options={[
            { value: "", label: "Choose a connection", disabled: true },
            ...connections.map((each) => ({
              value: each.name,
              label: each.builtin
                ? `The cluster's Forgejo (${each.organization ?? namespace})`
                : `${each.name} (${each.url.replace(/^https?:\/\//, "")})`,
            })),
          ]}
        />
      )}
      {connection !== "" && (
        <>
          <ComboboxField
            label="Repository"
            required
            placeholder="Search by name"
            value={repository}
            options={options}
            filter={false}
            loading={found === undefined || searching}
            onInputChange={search}
            onChange={choose}
            emptyMessage={
              chosen?.builtin
                ? `Nothing in ${chosen.organization ?? namespace} matches that. Repositories made there show up here.`
                : "The token can't see a repository matching that."
            }
            error={error}
            hint={
              looking
                ? "Looking in its container registry…"
                : chosen?.builtin
                  ? `${namespace}'s organization on ${chosen.url.replace(/^https?:\/\//, "")}, most recently updated first.`
                  : "The most recently updated first. Type to search."
            }
          />
          {images.length > 1 && (
            <SelectField
              label="Image"
              hint="Several images have been pushed under this repository. Choose the one this application runs."
              value={images.includes(image) ? image : ""}
              onChange={(event) => onImage(event.target.value)}
              options={[
                { value: "", label: "Choose one", disabled: true },
                ...images.map((each) => ({ value: each, label: each })),
              ]}
            />
          )}
        </>
      )}
      {problem && (
        <Alert tone="danger" role="alert">
          {problem}
        </Alert>
      )}
    </div>
  );
}
