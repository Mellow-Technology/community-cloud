"use client";

/**
 * @file
 * A secret, shown on request: an office application's administrator
 * password, or an S3 key's secret half.
 *
 * Nothing secret is in the page as it arrives. The value is read only
 * when someone asks, through a server action, as them; so only someone
 * allowed to read the Secret ever sees it, and it's gone again when
 * they hide it or leave.
 */
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { CopyButton } from "gui-mellow/CodeBlock";

import type { ActionResult } from "@/lib/actions";
import styles from "./RevealSecret.module.scss";

/**
 * @param props
 * @param props.label what it is, for its button: "Show <label>"
 * @param props.reveal reads it, through a server action
 * @returns
 */
export function RevealSecret({ label, reveal }: { label: string; reveal: () => Promise<ActionResult<string>> }) {
  const [value, setValue] = useState<string>();
  const [error, setError] = useState<string>();
  const [loading, startLoading] = useTransition();

  const show = () =>
    startLoading(async () => {
      setError(undefined);
      const result = await reveal();
      if (result.ok) {
        setValue(result.value);
      } else {
        setError(result.error);
      }
    });

  if (value !== undefined) {
    return (
      <span className={styles.shown}>
        <code className={styles.value}>{value}</code>
        <CopyButton text={value} />
        <Button variant="ghost" size="sm" onClick={() => setValue(undefined)}>
          Hide
        </Button>
      </span>
    );
  }

  return (
    <span className={styles.hidden}>
      <Button variant="secondary" size="sm" loading={loading} onClick={show}>
        Show {label}
      </Button>
      {error !== undefined && (
        <Alert tone="warning" role="status">
          {error}
        </Alert>
      )}
    </span>
  );
}
