/**
 * @file
 * Where the operators run.
 *
 * An operator holds a lease in the API server and gives up when it
 * can't renew it, which is the right thing for it to do and looks, on
 * a cluster with nodes far apart, like an operator that restarts
 * several times a day: the one that landed a continent away from the
 * API server loses its lease with every blip in the link. So each of
 * them prefers a node with an API server.
 *
 * Nothing fails when that preference goes missing. A chart renames a
 * value, or a vendored manifest is replaced with a newer release's,
 * and the operator simply goes wherever the scheduler puts it, which
 * is only noticed weeks later as a restart count. These tests are
 * what notices instead.
 *
 * They check what the installer hands Helm, not what the chart makes
 * of it: a chart that stopped reading "affinity" would pass here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse, parseAllDocuments } from "yaml";

import { getPackage } from "../cli/commands/packages.ts";
import { renderInstallerFile } from "../util/template.ts";
import { loadFixtureConfig } from "./helpers.ts";

// What each one has to carry, as Cirrus's Deployment has from the
// start. A preference, so that a control plane with no room, or one
// kept clear of workloads, leaves the operator somewhere else and
// running.
const BESIDE_THE_API_SERVER = [
  {
    weight: 100,
    preference: {
      matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists" }],
    },
  },
];

// The operators that come as charts, with where in each chart's values
// an affinity goes: once for every workload of its that watches the
// API server or is asked by it. "" is the top of the values.
const CHARTS: Record<string, string[]> = {
  "cert-manager": ["", "webhook", "cainjector"],
  "cloudnative-pg": [""],
  "redis-operator": [""],
  "mariadb-operator": ["", "webhook", "certController"],
  "clickhouse-operator": [""],
  seaweedfs: [""],
  monitoring: ["prometheusOperator"],
  "tailscale-operator": ["operatorConfig"],
};

// Cilium's values aren't a package's: the cilium bundle installs them
const CILIUM_VALUES = "embed://networking/cilium/Cilium.values.yaml";

// The operators that come as manifests, and the Deployment in each
const MANIFESTS: Record<string, string> = {
  "embed://mq/RabbitMQ/RabbitMQ.cluster-operator.yaml": "rabbitmq-cluster-operator",
  "embed://mq/RabbitMQ/RabbitMQ.topology-operator.yaml": "messaging-topology-operator",
  "embed://operators/cirrus/Cirrus.yaml": "cirrus",
};

/**
 * What is at a dotted path in some values, the values themselves for
 * an empty one.
 *
 * @param values
 * @param path
 * @returns
 */
function at(values: any, path: string): any {
  return path === "" ? values : path.split(".").reduce((within, key) => within?.[key], values);
}

/**
 * The node preferences an affinity carries.
 *
 * @param affinity
 * @returns
 */
function preferences(affinity: any): unknown {
  return affinity?.nodeAffinity?.preferredDuringSchedulingIgnoredDuringExecution;
}

describe("where the operators run", () => {
  for (const [name, paths] of Object.entries(CHARTS)) {
    it(`${name} prefers a node with an API server`, async () => {
      const config = await loadFixtureConfig();
      const definition = getPackage(name);
      assert.ok(definition?.valuesFile, `${name} has a values file`);

      const values = parse(
        renderInstallerFile(config, definition.valuesFile, { templateNamespace: definition.namespace }),
      );

      for (const path of paths) {
        assert.deepEqual(
          preferences(at(values, path)?.affinity),
          BESIDE_THE_API_SERVER,
          `${definition.valuesFile}: ${path === "" ? "affinity" : `${path}.affinity`}`,
        );
      }
    });
  }

  it("Cilium's operator prefers a node with an API server", async () => {
    const config = await loadFixtureConfig();
    const values = parse(renderInstallerFile(config, CILIUM_VALUES, { templateNamespace: "kube-system" }));

    assert.deepEqual(preferences(values.operator.affinity), BESIDE_THE_API_SERVER);
    // Helm merges this into the chart's own rule against two operators
    // on a node. Naming podAntiAffinity here would replace that rule.
    assert.deepEqual(Object.keys(values.operator.affinity), ["nodeAffinity"]);
  });

  for (const [path, name] of Object.entries(MANIFESTS)) {
    it(`${name} prefers a node with an API server`, async () => {
      const config = await loadFixtureConfig();
      const documents = parseAllDocuments(
        renderInstallerFile(config, path, { templateNamespace: "community-cloud" }),
      ).map((document) => document.toJS());

      const deployment = documents.find(
        (each) => each?.kind === "Deployment" && each.metadata.name === name,
      );
      assert.ok(deployment, `${path} has the Deployment ${name}`);

      assert.deepEqual(
        preferences(deployment.spec.template.spec.affinity),
        BESIDE_THE_API_SERVER,
        `${path}: a newer release's file needs the affinity put back; see its header`,
      );
    });
  }
});
