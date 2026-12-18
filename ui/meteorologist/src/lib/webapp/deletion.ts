/**
 * @file
 * What deleting an application does, said before it's done.
 *
 * Deleting the WebApplication is all Meteorologist does. The rest
 * follows from Cirrus (operators/cirrus/src/reconcile/cleanup.rs):
 *
 * - What it made in the namespace — the Deployment, Service, routes,
 *   connection Secrets, and the Postgres, bucket and RabbitMQ
 *   resources — is owned by the application, so Kubernetes removes it
 *   once the application is gone.
 * - What it made elsewhere, it removes itself before letting the
 *   application go: the RabbitMQ vhost and user, which live in
 *   cc-office, and the forge's webhook.
 *
 * The data is kept on purpose. CloudNativePG leaves the database when
 * its Database resource goes, and SeaweedFS leaves the bucket and its
 * contents, and Cirrus doesn't own the volumes' claims, so a slip of
 * the hand costs an application, not what it stored. RabbitMQ is the exception: deleting the vhost deletes its
 * queues, and so whatever messages were waiting in them.
 *
 * Confirming takes the application's name, typed, which is checked
 * here and again by the server action.
 */
import { POSTGRES_CLUSTER, postgresDatabase } from "../postgres";
import type { WebApplication } from "./types";

export interface DeletionSummary {
  // What goes, as sentences
  removed: string[];
  // What stays, as sentences
  kept: string[];
}

/**
 * What deleting this application removes and what it leaves.
 *
 * @param app
 * @param environments its environments' names, which go with it
 * @returns
 */
export function deletionSummary(app: WebApplication, environments: string[] = []): DeletionSummary {
  const { name, namespace } = app.metadata;
  const { spec } = app;
  const removed = ["Its Deployment and Service, so it stops running."];
  const kept: string[] = [];

  if (environments.length > 0) {
    removed.push(
      `Its ${environments.length === 1 ? "environment" : "environments"}, ${environments.join(", ")}: each is deleted as an application in turn, keeping what one of its own would keep.`,
    );
  }

  if (spec.hostnames?.length) {
    const verb = spec.hostnames.length === 1 ? "stops" : "stop";
    removed.push(`Its routes, so ${spec.hostnames.join(", ")} ${verb} answering.`);
  }
  if (spec.postgres !== undefined) {
    removed.push("Its Postgres role and connection Secret.");
    kept.push(`Its database, ${postgresDatabase(name)}, and everything in it, on ${namespace}'s ${POSTGRES_CLUSTER}.`);
  }
  if (spec.bucket !== undefined) {
    removed.push("Its bucket's access keys.");
    kept.push("Its bucket, and everything in it.");
  }
  // A RAM disk is memory, gone with the pods; only disks are kept
  const disks = (spec.volumes ?? []).filter((volume) => volume.type !== "ram");
  if (disks.length > 0) {
    const claims = disks.map((volume) => `${name}-${volume.name}`).join(", ");
    kept.push(
      `Its ${disks.length === 1 ? "volume" : "volumes"}, ${claims}, and what's on them. Making ${name} again with the same volumes picks them up.`,
    );
  }
  if (spec.rabbitmq !== undefined) {
    removed.push("Its RabbitMQ vhost and user, with any messages still waiting in its queues.");
  }
  if (spec.source?.gitlab !== undefined) {
    removed.push(`The webhook on ${spec.source.gitlab.project} that tells it about new releases.`);
  }
  // The cluster's own Forgejo's hook is the namespace's organization's,
  // and stays for the namespace's other applications
  if (spec.source?.forgejo?.url !== undefined) {
    removed.push(`The webhook on ${spec.source.forgejo.repository} that tells it about new releases.`);
  }
  if (spec.source?.github !== undefined) {
    removed.push(`The webhook on ${spec.source.github.repository} that tells it about new releases.`);
  }

  return { removed, kept };
}

/**
 * Whether what was typed confirms deleting the application.
 *
 * Exactly its name, give or take spaces around it: near enough isn't
 * enough when it's the wrong application.
 *
 * @param typed
 * @param name
 * @returns
 */
export function confirmsDeletion(typed: string, name: string): boolean {
  return typed.trim() === name;
}
