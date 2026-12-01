"use client";

/**
 * @file
 * A user's access keys: each one's ID, the Secret it's in and how it's
 * doing, its secret half shown on request, and new keys made or old
 * ones deleted. See src/lib/storage/keys.ts.
 *
 * Nothing secret is in the page as it arrives. The secret key is read
 * only when someone asks, through a server action, as them, so only
 * someone allowed to read the Secret ever sees it.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import { createAccessKey, deleteAccessKey, revealSecretKey } from "@/lib/actions";
import { keyDeletion, secretNameProblem } from "@/lib/storage/keys";
import { secretLabel, type ReclaimPolicy, type S3CredentialsSummary } from "@/lib/storage/types";
import { when } from "@/lib/format";
import { ChoiceField } from "@/components/ChoiceField";
import { ConfirmDelete } from "./ConfirmDelete";
import pageStyles from "./page.module.scss";
import { RevealSecret } from "./RevealSecret";
import styles from "./WebApplicationForm.module.scss";

/**
 * A key's secret half, shown on request.
 *
 * @param props
 * @param props.namespace
 * @param props.name the S3Credentials'
 * @returns
 */
function SecretKey({ namespace, name }: { namespace: string; name: string }) {
  return <RevealSecret label="secret key" reveal={() => revealSecretKey(namespace, name)} />;
}

/**
 * @param props
 * @param props.namespace
 * @param props.identity the S3Identity's resource name
 * @param props.userName its name in SeaweedFS
 * @param props.keys its key pairs
 * @param props.suggestedSecret what a new key's Secret is called unless
 *   another name is typed
 * @returns
 */
export function AccessKeys({
  namespace,
  identity,
  userName,
  keys,
  suggestedSecret,
}: {
  namespace: string;
  identity: string;
  userName: string;
  keys: S3CredentialsSummary[];
  suggestedSecret: string;
}) {
  const router = useRouter();
  const [secretName, setSecretName] = useState("");
  const [reclaimPolicy, setReclaimPolicy] = useState<ReclaimPolicy>("Delete");
  const [creating, startCreating] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const [deleting, setDeleting] = useState<S3CredentialsSummary>();
  const problem = secretNameProblem(secretName);

  const create = () =>
    startCreating(async () => {
      setResult(undefined);
      const created = await createAccessKey(namespace, identity, secretName, reclaimPolicy);
      if (created.ok) {
        setResult({
          ok: true,
          message: `Asked for a new key. SeaweedFS's operator writes it into ${secretName.trim() || suggestedSecret} in a moment.`,
        });
        setSecretName("");
        router.refresh();
      } else {
        setResult({ ok: false, message: created.error });
      }
    });

  return (
    <>
      <section>
        <h2 className={pageStyles.heading}>Keys</h2>
        {keys.length === 0 ? (
          <p className={pageStyles.empty}>{userName} has no keys, so nothing can sign in as it yet. Make one below.</p>
        ) : (
          <Table
            columns={["Access key", "Secret", "Status", "Made", "Secret key", ""]}
            rows={keys.map((each) => [
              each.accessKey ? <code key="id">{each.accessKey}</code> : <span key="id">Not made yet</span>,
              <code key="secret">{secretLabel(each)}</code>,
              <StatusDot
                key="status"
                tone={each.phase === "Ready" ? "success" : each.phase === "Failed" ? "danger" : "warning"}
                title={each.message}
              >
                {each.phase ?? "Pending"}
              </StatusDot>,
              when(each.createdAt) ?? "",
              each.phase === "Ready" ? <SecretKey key="reveal" namespace={namespace} name={each.name} /> : "",
              <Button key="delete" variant="ghost" size="sm" onClick={() => setDeleting(each)}>
                Delete
              </Button>,
            ])}
          />
        )}
      </section>

      <section className={`${pageStyles.section} ${styles.narrow}`}>
        <h2 className={pageStyles.heading}>New key</h2>
        <div className={styles.fields}>
          <p className={styles.note}>
            A user can have several keys, so one can be replaced without a gap: make a new one, move whatever uses the
            old one over, then delete the old one.
          </p>
          <div className={styles.row}>
            <TextField
              label="Secret"
              placeholder={suggestedSecret}
              hint={`Where the key pair goes, in ${namespace}, under accessKey and secretKey.`}
              error={problem}
              value={secretName}
              onChange={(event) => setSecretName(event.target.value)}
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>
          <ChoiceField
            label="When the key is deleted"
            options={[
              { value: "Delete", label: "Take the key out of SeaweedFS" },
              { value: "Retain", label: "Leave it working" },
            ]}
            value={reclaimPolicy}
            onChange={setReclaimPolicy}
          />
          <div>
            <Button loading={creating} disabled={problem !== undefined} onClick={create}>
              Make a key
            </Button>
          </div>
          {result && (
            <Alert tone={result.ok ? "success" : "danger"} role="status">
              {result.message}
            </Alert>
          )}
        </div>
      </section>

      <ConfirmDelete
        open={deleting !== undefined}
        name={deleting?.name ?? ""}
        description={deleting ? keyDeletion(deleting) : ""}
        confirmLabel="Delete it"
        onClose={() => setDeleting(undefined)}
        onDelete={(typed) => deleteAccessKey(namespace, deleting?.name ?? "", typed)}
        onDeleted={() => {
          setDeleting(undefined);
          router.refresh();
        }}
      />
    </>
  );
}
