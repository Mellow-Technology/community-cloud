"use client";

/**
 * @file
 * An application's volume moves, on its page: one under way, with what
 * it's doing, or one that failed, with why and a way to try it again
 * (Cirrus's moves.rs). Nothing when no volume is moving.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";

import { retryVolumeMove } from "@/lib/actions";
import { useAnnounce } from "@/components/StatusBar";
import type { VolumeStatus } from "@/lib/webapp/types";

/**
 * A message as a sentence, ending in a full stop.
 *
 * @param text
 * @returns
 */
function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

/**
 * @param props
 * @param props.namespace
 * @param props.name
 * @param props.volumes where its volumes are, as Cirrus reports
 * @param props.canEdit whether the person may try a failed one again
 * @param props.className
 * @returns
 */
export function VolumeMoves({
  namespace,
  name,
  volumes,
  canEdit,
  className,
}: {
  namespace: string;
  name: string;
  volumes: VolumeStatus[] | undefined;
  canEdit: boolean;
  className?: string;
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const [error, setError] = useState<string>();
  const [trying, startTrying] = useTransition();
  const moving = (volumes ?? []).filter((volume) => volume.moving !== undefined);
  if (moving.length === 0) return null;

  return (
    <>
      {moving.map((volume) => {
        const move = volume.moving!;
        const from = volume.node ?? "its node";
        if (move.phase === "Failed") {
          return (
            <Alert
              key={volume.name}
              tone="danger"
              title={`Moving ${volume.name} to ${move.to} failed`}
              className={className}
              actions={
                canEdit ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={trying}
                    onClick={() =>
                      startTrying(async () => {
                        setError(undefined);
                        const result = await retryVolumeMove(namespace, name);
                        if (result.ok) {
                          announce(`Trying to move ${volume.name} again`);
                          router.refresh();
                        } else setError(result.error);
                      })
                    }
                  >
                    Try again
                  </Button>
                ) : undefined
              }
            >
              {sentence(move.message ?? "The copy didn't finish")} It&apos;s still on {from}, running there as before.
              {error && <> Couldn&apos;t try again: {error}</>}
            </Alert>
          );
        }
        return (
          <Alert key={volume.name} tone="primary" title={`Moving ${volume.name} to ${move.to}`} className={className}>
            {move.phase === "Copying"
              ? `Copying its data from ${from}, then checking it. The application is stopped until it's done, and starts again on ${move.to}.`
              : `Stopping the application, so nothing writes to ${volume.name} while it's copied from ${from}.`}
          </Alert>
        );
      })}
    </>
  );
}
