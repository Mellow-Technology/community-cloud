/**
 * @file
 * The Secrets Cirrus makes for an application's own services: its
 * database, its queue and its bucket's keys.
 *
 * Each is named for the application, and holds what the application
 * reads as environment variables. Someone debugging a connection, or
 * pointing a tool of their own at the database, needs to know which
 * Secret that is, whether Cirrus has made it yet, and what's in it.
 *
 * Only these three, by kind rather than by name, are ever read on the
 * application's page: the page says which kind, and the name is worked
 * out here, so it can't be asked for any other Secret. The names are
 * Cirrus's (operators/cirrus/src/reconcile: postgres.rs, rabbitmq.rs
 * and bucket.rs), and a test reads them there.
 */
import type { WebApplication } from "./types";

// In the order the application's form asks for them
export const CONNECTION_SECRET_KINDS = ["postgres", "bucket", "rabbitmq"] as const;

export type ConnectionSecretKind = (typeof CONNECTION_SECRET_KINDS)[number];

// What each Secret's name ends with, after the application's
const SUFFIX: Record<ConnectionSecretKind, string> = {
  postgres: "postgres",
  bucket: "s3",
  rabbitmq: "rabbitmq",
};

// What each is for, as people read it
const TITLE: Record<ConnectionSecretKind, string> = {
  postgres: "Postgres database",
  bucket: "S3 bucket",
  rabbitmq: "RabbitMQ vhost",
};

/**
 * A Secret an application is given for one of its services.
 */
export interface ConnectionSecret {
  kind: ConnectionSecretKind;
  title: string;
  // The Secret's name, in the application's namespace
  secret: string;
}

/**
 * Whether a string names one of the kinds, for one that came from a
 * browser.
 *
 * @param kind
 * @returns
 */
export function isConnectionSecretKind(kind: string): kind is ConnectionSecretKind {
  return (CONNECTION_SECRET_KINDS as readonly string[]).includes(kind);
}

/**
 * The name of the Secret Cirrus makes for one of an application's
 * services.
 *
 * @param app the application's name
 * @param kind
 * @returns
 */
export function connectionSecretName(app: string, kind: ConnectionSecretKind): string {
  return `${app}-${SUFFIX[kind]}`;
}

/**
 * The Secrets an application's spec has Cirrus make for it. Whether
 * each is there yet is for whoever reads the cluster to say.
 *
 * @param app
 * @returns
 */
export function connectionSecrets(app: WebApplication): ConnectionSecret[] {
  return CONNECTION_SECRET_KINDS.filter((kind) => app.spec[kind] !== undefined).map((kind) => ({
    kind,
    title: TITLE[kind],
    secret: connectionSecretName(app.metadata.name, kind),
  }));
}
