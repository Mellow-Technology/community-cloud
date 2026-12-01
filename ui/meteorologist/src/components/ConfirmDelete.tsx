"use client";

/**
 * @file
 * Deleting something, asked first: a dialog that says what goes and
 * what stays, and only goes ahead once the thing's name is typed. A
 * delete can't be undone, and the wrong one is often a tab away from
 * the right one, so pressing a button twice isn't enough. Applications,
 * buckets and access keys all delete through it.
 */
import { useId, useState, useTransition, type ReactNode } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { Dialog } from "gui-mellow/Dialog";
import { TextField } from "gui-mellow/Field";

import { confirmsDeletion } from "@/lib/webapp/deletion";
import styles from "./ConfirmDelete.module.scss";

export interface ConfirmDeleteProps {
  open: boolean;
  // What has to be typed, and what's named in the title
  name: string;
  // What it is and what deleting it means, under the title
  description: ReactNode;
  // What deleting it takes away, and what it leaves, a line each
  summary?: { removed: string[]; kept: string[] };
  // The delete button's words; "Delete <name>" unless said
  confirmLabel?: string;
  onClose: () => void;
  // Does the deleting, given what was typed; says why when it can't
  onDelete: (typed: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  // After it's gone: where to go, or what to refresh
  onDeleted: () => void;
}

/**
 * @param props
 * @returns
 */
export function ConfirmDelete({
  open,
  name,
  description,
  summary,
  confirmLabel,
  onClose,
  onDelete,
  onDeleted,
}: ConfirmDeleteProps) {
  const formId = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string>();
  const [busy, startDeleting] = useTransition();
  const confirmed = confirmsDeletion(typed, name);

  const close = () => {
    setTyped("");
    setError(undefined);
    onClose();
  };

  const remove = () => {
    if (!confirmed) return;
    setError(undefined);
    startDeleting(async () => {
      const result = await onDelete(typed);
      if (result.ok) {
        setTyped("");
        onDeleted();
      } else {
        setError(result.error);
      }
    });
  };

  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : close}
      title={`Delete ${name}?`}
      description={description}
      role="alertdialog"
      actions={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" type="submit" form={formId} disabled={!confirmed} loading={busy}>
            {confirmLabel ?? `Delete ${name}`}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        {summary && (
          <div>
            <h3 className={styles.heading}>Removed</h3>
            <ul className={styles.list}>
              {summary.removed.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}
        {summary && summary.kept.length > 0 && (
          <div>
            <h3 className={styles.heading}>Kept</h3>
            <ul className={styles.list}>
              {summary.kept.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            remove();
          }}
        >
          <TextField
            label={
              <>
                Type <code>{name}</code> to confirm
              </>
            }
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
          />
        </form>
        {error && (
          <Alert tone="danger" title="Couldn't delete it">
            {error}
          </Alert>
        )}
      </div>
    </Dialog>
  );
}
