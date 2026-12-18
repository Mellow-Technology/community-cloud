"use client";

/**
 * @file
 * Promoting a release to an application, and choosing whether it waits
 * for that, for someone who may edit it.
 *
 * Each asks first. Promoting changes what production runs and may run
 * its migrations; going back to automatic rolls out whatever is newest
 * at once, which is the thing waiting was there to prevent.
 */
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { Button } from "gui-mellow/Button";
import { Dialog } from "gui-mellow/Dialog";

import { useAnnounce } from "@/components/StatusBar";
import { promoteRelease, setReleasePolicy } from "@/lib/actions";
import { releaseName, type Candidate, type ReleasePolicy } from "@/lib/webapp/release";
import confirmStyles from "./ConfirmDelete.module.scss";
import styles from "./ReleaseControl.module.scss";

export interface ReleaseControlProps {
  namespace: string;
  name: string;
  policy: ReleasePolicy;
  candidates: Candidate[];
  // The newest release found and not yet running, which going back to
  // automatic would roll out
  waiting?: string;
  // Whether a migration Job runs before a new image is rolled out
  migrates: boolean;
}

type Asking = { kind: "promote"; candidate: Candidate } | { kind: "policy"; policy: ReleasePolicy };

/**
 * Where a release that could be promoted comes from, in words.
 *
 * @param candidate
 * @returns
 */
function origin(candidate: Candidate): string {
  return candidate.from === undefined ? "the newest found" : `running on ${candidate.from}`;
}

/**
 * @param props
 * @returns
 */
export function ReleaseControl({ namespace, name, policy, candidates, waiting, migrates }: ReleaseControlProps) {
  const router = useRouter();
  const announce = useAnnounce();
  const bodyId = useId();
  const [pending, startTransition] = useTransition();
  // What's being asked stays once the dialog closes, so its words
  // don't change under it while it fades out
  const [asking, setAsking] = useState<Asking>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();

  const apply = () =>
    startTransition(async () => {
      if (asking === undefined) return;
      const result =
        asking.kind === "promote"
          ? await promoteRelease(namespace, name, asking.candidate.reference)
          : await setReleasePolicy(namespace, name, asking.policy);
      if (result.ok) {
        announce(
          asking.kind === "promote"
            ? `Promoted ${releaseName(asking.candidate.release)} to ${name}`
            : asking.policy === "promote"
              ? `${name} now waits for releases to be promoted`
              : `${name} now rolls out new images as they're found`,
        );
        router.refresh();
      } else {
        setError(result.error);
      }
      setOpen(false);
    });

  const ask = (next: Asking) => {
    setError(undefined);
    setAsking(next);
    setOpen(true);
  };

  const title =
    asking === undefined
      ? ""
      : asking.kind === "promote"
        ? `Promote ${releaseName(asking.candidate.release)} to ${name}?`
        : asking.policy === "promote"
          ? `Have ${name} wait for releases to be promoted?`
          : `Roll out new images to ${name} automatically?`;

  return (
    <div className={styles.wrapper}>
      <div className={styles.buttons} role="group" aria-label={`${name} releases`}>
        {policy === "promote" &&
          candidates.map((candidate) => (
            <Button
              key={candidate.reference}
              variant="primary"
              size="sm"
              disabled={pending}
              onClick={() => ask({ kind: "promote", candidate })}
            >
              Promote {releaseName(candidate.release)} ({origin(candidate)})
            </Button>
          ))}
        <Button
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={() => ask({ kind: "policy", policy: policy === "promote" ? "automatic" : "promote" })}
        >
          {policy === "promote" ? "Roll out automatically" : "Wait for promotion"}
        </Button>
      </div>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <Dialog
        open={open}
        onClose={pending ? () => {} : () => setOpen(false)}
        title={title}
        size="sm"
        role="alertdialog"
        aria-describedby={bodyId}
        actions={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <Button variant="primary" onClick={apply} loading={pending}>
              {asking?.kind === "promote" ? "Promote it" : asking?.policy === "promote" ? "Wait" : "Roll out"}
            </Button>
          </>
        }
      >
        <div id={bodyId} className={confirmStyles.body}>
          {asking?.kind === "promote" && (
            <>
              <p>
                {name} will run <code>{asking.candidate.reference}</code>, {origin(asking.candidate)}.
              </p>
              <p>
                {migrates
                  ? "Its migrations run first with the new image, and the version running now keeps serving until they finish. Promoting an older release later doesn't undo them."
                  : "The version running now keeps serving until the new one is ready."}
              </p>
            </>
          )}
          {asking?.kind === "policy" && asking.policy === "promote" && (
            <p>
              It stays on the image it&apos;s running. New images are still found, and are listed here to promote when
              you choose.
            </p>
          )}
          {asking?.kind === "policy" && asking.policy === "automatic" && (
            <p>
              {waiting !== undefined
                ? `${waiting}, the newest image found, rolls out right away, and so does each new one after it.`
                : "Each new image rolls out as soon as it's found."}
            </p>
          )}
        </div>
      </Dialog>
    </div>
  );
}
