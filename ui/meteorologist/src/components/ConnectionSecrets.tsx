"use client";

/**
 * @file
 * What Cirrus gave an application for its own services: the Secret for
 * its database, its bucket's keys and its queue, each with the names
 * it holds, and whether it's there yet.
 *
 * Names only, as the page arrives. A value is read when someone asks
 * for it, as that person, so only someone who may read Secrets in the
 * namespace sees one; Hide forgets it again.
 */
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { Table } from "gui-mellow/Table";

import { revealConnectionValue } from "@/lib/actions";
import type { ConnectionSecret } from "@/lib/webapp/connectionSecrets";
import styles from "./ConnectionSecrets.module.scss";

/**
 * A connection Secret as the page found it.
 */
export interface FoundConnectionSecret extends ConnectionSecret {
  // The names it holds; nothing when Cirrus hasn't made it yet
  keys?: string[];
  // Why it couldn't be looked at, when it couldn't
  problem?: string;
}

/**
 * @param props
 * @param props.namespace
 * @param props.app the application's name
 * @param props.secrets
 * @returns
 */
export function ConnectionSecrets({
  namespace,
  app,
  secrets,
}: {
  namespace: string;
  app: string;
  secrets: FoundConnectionSecret[];
}) {
  // Values asked for, by Secret and name
  const [shown, setShown] = useState<Record<string, string>>({});
  const [reading, setReading] = useState<string>();
  const [error, setError] = useState<string>();
  const [, startReading] = useTransition();

  const show = (secret: FoundConnectionSecret, key: string) => {
    const id = `${secret.secret}/${key}`;
    setError(undefined);
    setReading(id);
    startReading(async () => {
      const read = await revealConnectionValue(namespace, app, secret.kind, key);
      if (read.ok) setShown((current) => ({ ...current, [id]: read.value }));
      else setError(read.error);
      setReading(undefined);
    });
  };
  const hide = (id: string) =>
    setShown((current) => Object.fromEntries(Object.entries(current).filter(([each]) => each !== id)));

  return (
    <div className={styles.groups}>
      {/* A table to a Secret, under what it's for and its name, rather
          than one table with those repeated or left blank down its
          rows */}
      {secrets.map((secret) => {
        const state =
          secret.problem ??
          (secret.keys === undefined
            ? "Cirrus hasn't made it yet"
            : secret.keys.length === 0
              ? "Nothing in it"
              : undefined);
        return (
          <div key={secret.secret} className={styles.group}>
            <h3 className={styles.title}>
              {secret.title} <code>{secret.secret}</code>
            </h3>
            {state !== undefined ? (
              <p className={styles.quiet}>{state}</p>
            ) : (
              <Table
                className={styles.table}
                columns={["Name", "Value"]}
                rows={(secret.keys ?? []).map((key) => {
                  const id = `${secret.secret}/${key}`;
                  const value = shown[id];
                  return [
                    <code key="name">{key}</code>,
                    <span key="value" className={styles.value}>
                      {value !== undefined ? <code>{value}</code> : <span aria-hidden>••••••••</span>}
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={reading === id}
                        aria-label={`${value !== undefined ? "Hide" : "Show"} ${key} of ${secret.secret}`}
                        onClick={() => (value !== undefined ? hide(id) : show(secret, key))}
                      >
                        {value !== undefined ? "Hide" : "Show"}
                      </Button>
                    </span>,
                  ];
                })}
              />
            )}
          </div>
        );
      })}
      {error && (
        <Alert tone="danger" role="status" className={styles.error}>
          {error}
        </Alert>
      )}
    </div>
  );
}
