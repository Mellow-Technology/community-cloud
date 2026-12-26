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

import {
  APPS_NAMESPACE,
  CLUSTER_NAMESPACE,
  ISOLATION_LABEL,
  PLATFORM_LABEL,
  PLATFORM_NAMESPACES,
  getPackage,
  packageCatalogue,
} from "../cli/commands/packages.ts";
import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { INSTALLER_ROOT } from "./helpers.ts";

const POLICIES = join(INSTALLER_ROOT, "..", "k8s", "networking", "policies");
const CILIUM_SOURCE = readFileSync(join(INSTALLER_ROOT, "src", "cli", "commands", "Cilium.ts"), "utf8");
const CIRRUS = join(INSTALLER_ROOT, "..", "operators", "cirrus", "src");
const FORGEJO = join(INSTALLER_ROOT, "..", "k8s", "apps", "forgejo", "Forgejo.yaml");

/**
 * A string constant from Cirrus's source, which is where the names
 * these policies have to agree with are decided.
 *
 * @param file
 * @param name
 * @returns
 */
function cirrusConstant(file: string, name: string): string {
  const source = readFileSync(join(CIRRUS, file), "utf8");
  const found = source.match(new RegExp(`pub const ${name}: &str = "([^"]+)";`));
  assert.ok(found, `${name} isn't in ${file}`);
  return found[1]!;
}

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

  it("let each namespace's builder in to Forgejo, on its HTTP port alone", () => {
    const [policy] = documents("Forgejo.policy.yaml");
    const manifests = parseAllDocuments(readFileSync(FORGEJO, "utf8")).map((document) => document.toJS());
    const deployment = manifests.find((manifest) => manifest?.kind === "Deployment");
    const service = manifests.find((manifest) => manifest?.kind === "Service");

    // The pods it's about are Forgejo's, where the package puts them
    assert.equal(policy.metadata.namespace, deployment.metadata.namespace);
    for (const [label, value] of Object.entries(policy.spec.endpointSelector.matchLabels)) {
      assert.equal(deployment.spec.template.metadata.labels[label], value, label);
    }

    // Builders by the name Cirrus gives them, in the namespaces it
    // labels as theirs
    const builders = policy.spec.ingress.find((rule: any) => rule.toPorts !== undefined);
    assert.deepEqual(builders.fromEndpoints, [
      {
        matchLabels: { "app.kubernetes.io/name": cirrusConstant("forge/builder.rs", "BUILDER") },
        matchExpressions: [
          {
            key: `k8s:io.cilium.k8s.namespace.labels.${cirrusConstant("forge/builder.rs", "BUILDS_FOR_LABEL")}`,
            operator: "Exists",
          },
        ],
      },
    ]);
    const http = service.spec.ports.find((port: any) => port.name === "http");
    // The Service sends to a container port by name; the policy says
    // its number, which is what a builder's own egress rule is given
    const containerPort = deployment.spec.template.spec.containers
      .flatMap((container: any) => container.ports ?? [])
      .find((port: any) => port.name === http.targetPort || port.containerPort === http.targetPort);
    assert.deepEqual(builders.toPorts[0].ports, [{ port: String(containerPort.containerPort), protocol: "TCP" }]);
    assert.equal(containerPort.containerPort, http.port);

    // Everyone else by who they are: the Gateway for people, and
    // Cirrus's namespace for setting organizations up
    const entities = policy.spec.ingress.flatMap((rule: any) => rule.fromEntities ?? []);
    assert.deepEqual(entities, ["ingress", "host", "kube-apiserver"]);
    const open = policy.spec.ingress.find((rule: any) => rule.fromEndpoints !== undefined && rule.toPorts === undefined);
    assert.deepEqual(open.fromEndpoints, [
      {},
      { matchLabels: { "k8s:io.kubernetes.pod.namespace": CLUSTER_NAMESPACE } },
    ]);
  });

  it("close the platform's namespaces to tenants' pods, leaving out the pods with policies of their own", () => {
    const [platform, system] = documents("Platform.policy.yaml");
    const NAMESPACE = "k8s:io.kubernetes.pod.namespace";
    const notOwn = {
      key: cirrusConstant("isolation.rs", "OWN_POLICY_LABEL"),
      operator: "NotIn",
      values: [cirrusConstant("isolation.rs", "OWN_POLICY")],
    };
    // seaweedfs has policies of its own, for a port every namespace
    // uses; tailscale's proxies carry what pods send to the tailnet
    const closed = PLATFORM_NAMESPACES.filter((each) => each !== "seaweedfs" && each !== "tailscale");

    // For the whole cluster, so they're there before the namespaces are
    assert.equal(platform.kind, "CiliumClusterwideNetworkPolicy");
    assert.equal(system.kind, "CiliumClusterwideNetworkPolicy");
    assert.ok(CILIUM_SOURCE.includes("embed://networking/policies/Platform.policy.yaml"));

    assert.deepEqual(platform.spec.endpointSelector, {
      matchExpressions: [{ key: NAMESPACE, operator: "In", values: closed }, notOwn],
    });
    assert.deepEqual(system.spec.endpointSelector, {
      matchLabels: { [NAMESPACE]: "kube-system" },
      matchExpressions: [notOwn],
    });

    // One another, and kube-system, where Hubble's relay asks nothing
    // of them but the DNS pods' metrics are scraped from
    const among = [
      { matchExpressions: [{ key: NAMESPACE, operator: "In", values: [...closed, "kube-system"] }] },
    ];
    assert.deepEqual(platform.spec.ingress, [
      { fromEndpoints: among },
      { fromEntities: ["ingress", "host", "remote-node", "kube-apiserver"] },
    ]);
    // DNS is the one thing in kube-system for every pod, and nothing
    // else is: no rule but that one names the cluster or the world
    assert.deepEqual(system.spec.ingress, [
      {
        fromEntities: ["cluster"],
        toPorts: [
          {
            ports: [
              { port: "53", protocol: "UDP" },
              { port: "53", protocol: "TCP" },
            ],
          },
        ],
      },
      { fromEndpoints: among },
      { fromEntities: ["host", "remote-node", "kube-apiserver"] },
    ]);

    // Prometheus and the operators reach every namespace
    for (const policy of [platform, system]) {
      assert.equal(policy.spec.egress, undefined);
      assert.equal(policy.spec.egressDeny, undefined);
      assert.equal(policy.spec.enableDefaultDeny, undefined);
    }
  });

  it("label every namespace the platform is installed into as the cluster's own, and cc-office as closed", () => {
    // Cirrus closes a namespace labelled for it and never one labelled
    // as the platform's, by these labels and nothing else
    assert.equal(PLATFORM_LABEL, cirrusConstant("isolation.rs", "PLATFORM_LABEL"));
    assert.equal(ISOLATION_LABEL, cirrusConstant("isolation.rs", "ISOLATION_LABEL"));

    // Every catalogued package is in the applications' namespace or one
    // that gets the platform's label: an operator put anywhere else
    // would be neither, and nobody would have said what it is
    const elsewhere = packageCatalogue
      .map((definition: any) => definition.namespace as string)
      .filter((namespace) => namespace !== APPS_NAMESPACE && !PLATFORM_NAMESPACES.includes(namespace));
    assert.deepEqual([...new Set(elsewhere)], []);
    assert.ok(!PLATFORM_NAMESPACES.includes(APPS_NAMESPACE));

    // The label goes on when a package is installed, whoever made the
    // namespace, and not on the applications'
    const labelled = (name: string) =>
      buildPackageCommands(getPackage(name)!).find((command) => command.name === `label-namespace-${name}`) as any;
    for (const name of ["cert-manager", "cloudnative-pg", "cirrus", "seaweedfs"]) {
      const command = labelled(name);
      assert.ok(command, name);
      assert.match(command.command, new RegExp(`kubectl label --overwrite namespace \\S+ '?${PLATFORM_LABEL}=true'?`));
      assert.ok(command.command.includes(getPackage(name)!.namespace), name);
    }
    assert.equal(labelled("forgejo"), undefined);
    assert.equal(labelled("twenty"), undefined);

    // The namespaces the installer writes itself say it in the manifest
    const namespace = (path: string) =>
      parseAllDocuments(readFileSync(join(INSTALLER_ROOT, "..", "k8s", path), "utf8"))
        .map((document) => document.toJS())
        .find((manifest) => manifest?.kind === "Namespace");
    for (const path of [
      "networking/cilium/gateway/Gateway.namespace.yaml",
      "storage/SeaweedFS/SeaweedFS.namespace.yaml",
      "ai/Models/Models.namespace.yaml",
    ]) {
      assert.equal(namespace(path).metadata.labels[PLATFORM_LABEL], "true", path);
      assert.equal(namespace(path).metadata.labels[ISOLATION_LABEL], undefined, path);
    }
    const office = namespace("apps/office/Office.namespace.yaml");
    assert.equal(office.metadata.name, APPS_NAMESPACE);
    assert.equal(office.metadata.labels[ISOLATION_LABEL], cirrusConstant("isolation.rs", "ISOLATION_ON"));
    assert.equal(office.metadata.labels[PLATFORM_LABEL], undefined);
  });

  it("read Cirrus's report of each namespace the way Cirrus writes it", async () => {
    const { BUILDS_FOR_LABEL, CAPABILITIES_CONFIG_MAP, ISOLATION_STATE, CiliumCommands } = await import(
      "../cli/commands/Cilium.ts"
    );

    assert.equal(CAPABILITIES_CONFIG_MAP, cirrusConstant("capabilities/mod.rs", "CONFIG_MAP"));
    // The field's name in the capabilities, and the state first in it,
    // which Cirrus's own tests hold to this spelling
    const capabilities = readFileSync(join(CIRRUS, "capabilities", "mod.rs"), "utf8");
    assert.match(capabilities, /pub isolation: Option<crate::isolation::Isolation>/);
    const isolation = readFileSync(join(CIRRUS, "isolation.rs"), "utf8");
    assert.ok(isolation.includes(String.raw`r#"{"state":"failed","reason":"why"}"#`));
    assert.equal(ISOLATION_STATE, '"isolation":{"state":');
    for (const state of ["Closed", "Open", "Failed"]) {
      assert.match(isolation, new RegExp(`^    ${state},$`, "m"), state);
    }

    const check = CiliumCommands.find((command) => command.name === "verify-namespace-isolation")!;
    const script = ((check as any).command as string[]).join("\n");
    for (const state of ["closed", "open", "failed"]) {
      assert.ok(script.includes(`${ISOLATION_STATE}"${state}"`), state);
    }

    // And lists the namespaces nobody has said anything about, by the
    // labels Cirrus reads, leaving its builders' namespaces out
    assert.equal(BUILDS_FOR_LABEL, cirrusConstant("forge/builder.rs", "BUILDS_FOR_LABEL"));
    assert.ok(script.includes(`-l '!${ISOLATION_LABEL},!${PLATFORM_LABEL},!${BUILDS_FOR_LABEL}'`));
  });

  it("leave Picoclaw to its own policy, out of its namespace's", () => {
    // cc-office's policy from Cirrus lets the whole namespace in, and
    // policies add up, so Picoclaw's pod has to be left out of it to
    // stay behind its gate
    const label = cirrusConstant("isolation.rs", "OWN_POLICY_LABEL");
    const value = cirrusConstant("isolation.rs", "OWN_POLICY");
    const picoclaw = parseAllDocuments(
      readFileSync(join(INSTALLER_ROOT, "..", "k8s", "apps", "picoclaw", "Picoclaw.yaml"), "utf8"),
    )
      .map((document) => document.toJS())
      .find((manifest) => manifest?.kind === "Deployment" && manifest.metadata.name === "picoclaw");
    assert.equal(picoclaw.spec.template.metadata.labels[label], value);
    // Not part of what the Deployment picks its pods by, which can't
    // be changed on one that's already there
    assert.equal(picoclaw.spec.selector.matchLabels[label], undefined);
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
