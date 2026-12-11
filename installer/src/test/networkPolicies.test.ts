/**
 * @file
 * The Cilium policies in k8s/networking/policies are each applied by
 * something, and say what they're meant to.
 *
 * A policy nothing applies protects nothing, and one whose selector
 * has drifted from the pods it's for either protects nothing or, worse,
 * shuts out what the pods need. The selectors and ports are checked
 * against the manifests and packages they're about wherever those are
 * in this repository.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAllDocuments } from "yaml";

import { packageCatalogue } from "../cli/commands/packages.ts";
import { INSTALLER_ROOT } from "./helpers.ts";

const POLICIES = join(INSTALLER_ROOT, "..", "k8s", "networking", "policies");
const CILIUM_SOURCE = readFileSync(join(INSTALLER_ROOT, "src", "cli", "commands", "Cilium.ts"), "utf8");

/**
 * Every document in a policy file.
 *
 * @param file
 * @returns
 */
function documents(file: string): any[] {
  return parseAllDocuments(readFileSync(join(POLICIES, file), "utf8")).map((document) => document.toJS());
}

/**
 * Every manifest the packages apply.
 *
 * @returns
 */
function packageManifests(): string[] {
  return packageCatalogue.flatMap((definition: any) => [
    ...(definition.manifests?.before ?? []),
    ...(definition.manifests?.after ?? []),
  ]);
}

describe("the cluster's network policies", () => {
  const files = readdirSync(POLICIES).filter((file) => file.endsWith(".yaml"));

  it("are each applied by a package or the cilium bundle", () => {
    const applied = new Set(packageManifests());

    for (const file of files) {
      const url = `embed://networking/policies/${file}`;
      assert.ok(applied.has(url) || CILIUM_SOURCE.includes(url), `nothing applies ${file}`);
    }
  });

  it("are all Cilium policies, labelled as the installer's", () => {
    for (const file of files) {
      for (const policy of documents(file)) {
        assert.match(policy.kind, /^Cilium(Clusterwide)?NetworkPolicy$/, file);
        assert.equal(policy.metadata.labels["app.kubernetes.io/managed-by"], "community-cloud", file);
      }
    }
  });

  it("keep every pod off the metadata service without default deny", () => {
    const [policy] = documents("Metadata.policy.yaml");

    assert.deepEqual(policy.spec.endpointSelector, {});
    assert.deepEqual(policy.spec.enableDefaultDeny, { ingress: false, egress: false });
    assert.deepEqual(policy.spec.egressDeny[0].toCIDR, ["169.254.169.254/32"]);
    assert.equal(policy.spec.egress, undefined);
    assert.equal(policy.spec.ingress, undefined);
  });

  it("leave AMQP and S3 open to the cluster, and nothing else of theirs", () => {
    const amqp = documents("RabbitMQ.policy.yaml")[0].spec.ingress.find((rule: any) => rule.toPorts !== undefined);
    assert.deepEqual(amqp.fromEntities, ["cluster"]);
    assert.deepEqual(amqp.toPorts[0].ports, [{ port: "5672", protocol: "TCP" }]);

    const s3 = documents("SeaweedFS.policy.yaml").find((policy) => policy.metadata.name === "seaweedfs-s3");
    assert.equal(s3.spec.endpointSelector.matchLabels["app.kubernetes.io/component"], "s3");
    assert.deepEqual(s3.spec.ingress[0].toPorts[0].ports, [{ port: "8333", protocol: "TCP" }]);
  });

  it("let Picoclaw be reached only through its gate, on the port the gate sends to", () => {
    const [policy] = documents("Picoclaw.policy.yaml");
    const gate = packageCatalogue.find((definition: any) => definition.name === "picoclaw")!.gate!;
    const port = new URL(gate.upstream).port;

    const fromGate = policy.spec.ingress.find((rule: any) => rule.fromEndpoints !== undefined);
    assert.deepEqual(fromGate.fromEndpoints, [{ matchLabels: { app: "picoclaw", role: "oauth2-proxy" } }]);
    assert.deepEqual(fromGate.toPorts[0].ports, [{ port, protocol: "TCP" }]);

    // The gate itself isn't Picoclaw, though it shares the app label
    assert.deepEqual(policy.spec.endpointSelector.matchExpressions, [
      { key: "role", operator: "NotIn", values: ["oauth2-proxy"] },
    ]);

    // Out to DNS and the internet, and nowhere else in the cluster
    const egress = policy.spec.egress.flatMap((rule: any) => rule.toEntities ?? []);
    assert.deepEqual(egress, ["world"]);
  });
});
