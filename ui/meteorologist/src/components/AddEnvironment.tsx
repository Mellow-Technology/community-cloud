"use client";

/**
 * @file
 * Starts a new environment of an application: asks its name, then
 * opens the new application form filled in from the application.
 *
 * Nothing is made here. The form is where the environment's own
 * hostname and secrets are given, and saving that is what makes it.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";

import { DEFAULT_ENVIRONMENT, environmentNameProblem } from "@/lib/webapp/environments";
import styles from "./ReleaseControl.module.scss";

export interface AddEnvironmentProps {
  namespace: string;
  name: string;
  // The environments it has, by name, which a new one can't repeat
  taken: string[];
}

/**
 * @param props
 * @returns
 */
export function AddEnvironment({ namespace, name, taken }: AddEnvironmentProps) {
  const router = useRouter();
  const [environment, setEnvironment] = useState(taken.includes(DEFAULT_ENVIRONMENT) ? "" : DEFAULT_ENVIRONMENT);
  const [attempted, setAttempted] = useState(false);
  const typed = environment.trim();
  const problem =
    environmentNameProblem(typed) ??
    (taken.includes(typed) ? `${name} already has a ${typed} environment.` : undefined);

  return (
    <form
      className={styles.wrapper}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setAttempted(true);
        if (problem === undefined) {
          const query = new URLSearchParams({ namespace, environmentOf: name, environment: typed });
          router.push(`/apps/new?${query}`);
        }
      }}
    >
      <TextField
        label="New environment"
        placeholder={DEFAULT_ENVIRONMENT}
        value={environment}
        error={attempted ? problem : undefined}
        onChange={(event) => setEnvironment(event.target.value)}
      />
      <div className={styles.buttons}>
        <Button type="submit" variant="secondary" size="sm">
          Add an environment
        </Button>
      </div>
    </form>
  );
}
