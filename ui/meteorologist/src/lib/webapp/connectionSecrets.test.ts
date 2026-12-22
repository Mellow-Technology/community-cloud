import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { connectionSecretName, connectionSecrets, isConnectionSecretKind } from "./connectionSecrets";
import type { WebApplication } from "./types";

const app = (spec: Partial<WebApplication["spec"]>): WebApplication =>
  ({
    apiVersion: "community-cloud.technology/v1alpha1",
    kind: "WebApplication",
    metadata: { name: "shop", namespace: "team-shop" },
    spec: { image: { repository: "example.org/shop", tag: "main" }, ...spec },
  }) as WebApplication;

describe("an application's connection Secrets", () => {
  test("one for each service its spec asks for, in the form's order", () => {
    expect(connectionSecrets(app({ rabbitmq: {}, postgres: {}, bucket: {} }))).toEqual([
      { kind: "postgres", title: "Postgres database", secret: "shop-postgres" },
      { kind: "bucket", title: "S3 bucket", secret: "shop-s3" },
      { kind: "rabbitmq", title: "RabbitMQ vhost", secret: "shop-rabbitmq" },
    ]);
  });

  test("none for an application that asks for no services", () => {
    expect(connectionSecrets(app({}))).toEqual([]);
  });

  test("only the three kinds are kinds", () => {
    expect(isConnectionSecretKind("bucket")).toBe(true);
    expect(isConnectionSecretKind("secrets")).toBe(false);
    expect(isConnectionSecretKind("")).toBe(false);
  });

  // Cirrus makes the Secrets; a name that drifts from its would show
  // every one as not made yet
  test("named as Cirrus names them", () => {
    const cirrus = (file: string) =>
      readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src/reconcile", file), "utf8");
    const named = (kind: Parameters<typeof connectionSecretName>[1]) =>
      `format!("${connectionSecretName("{name}", kind)}")`;
    expect(cirrus("postgres.rs")).toContain(named("postgres"));
    expect(cirrus("rabbitmq.rs")).toContain(named("rabbitmq"));
    expect(cirrus("bucket.rs")).toContain(named("bucket"));
  });
});
