/**
 * @file
 * Adding a node to a cluster that already exists.
 *
 * The two things worth holding onto are what the pipeline leaves out
 * and what it refuses. Leaves out: everything that builds the cluster
 * rather than the node, because running those again against a live
 * cluster is at best wasted time and at worst a re-apply of a
 * configuration that has moved on. Refuses: a server, because growing
 * the control plane is a different operation and half-doing it is
 * worse than not starting.
 *
 * Nothing here connects to anything. The pipeline is planned on paper,
 * which is exactly what --dry-run does.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { ADD_NODE_PIPELINE, SHARED, addNode } from "../runners/addNode.ts";
import { CommandPurpose, CommandScope, CommandTarget } from "../cli/commands/Command.ts";
import { INSTALL_PIPELINE } from "../runners/install.ts";
import { buildPlan } from "../pipeline/plan.ts";
import { BuildNodeCommands } from "../cli/commands/BuildNode.ts";
import { buildDesiredLabels } from "../cli/commands/NodeLabels.ts";
import { getBundleNames } from "../cli/commands/bundles.ts";
import { paperFleet } from "../pipeline/fleet.ts";
import { FIXTURE_CONFIG, configFrom, withoutConsole } from "./helpers.ts";

// A cluster with a server already in it and an agent waiting to join
const CONFIG = configFrom({
  k3s: { token: "t" },
  nodes: [
    { name: "one", address: "one", type: "server" },
    { name: "two", address: "two", type: "agent", roles: ["worker"] },
  ],
});

// What the install does to build the cluster itself, as opposed to
// what it does to a machine
const CLUSTER_WIDE = [
  "nebula-network",
  "placement",
  "cluster-dns",
  "cilium",
  "gateway",
  "helm",
  "helm-charts",
  "dns",
  "cluster",
];

// The bundles whose install also sets something up for the whole
// cluster, and the part of each that's about one node
const NODE_HALF: Record<string, string> = { nvidia: "nvidia-node", amd: "amd-node" };

// Steps that only ask a question, and change nothing
const READ_ONLY = [CommandPurpose.Inspect, CommandPurpose.Verify, CommandPurpose.Require];

describe("the bundles adding a node runs", () => {
  it("names only bundles that exist", () => {
    const missing = ADD_NODE_PIPELINE.filter((name) => !getBundleNames().includes(name));

    assert.deepEqual(missing, []);
  });

  it("leaves out everything that builds the cluster", () => {
    const rebuilding = ADD_NODE_PIPELINE.filter((name) => CLUSTER_WIDE.includes(name));

    assert.deepEqual(rebuilding, [], "these have already happened and shouldn't happen again");
  });

  it("keeps everything that makes a machine a member", () => {
    const perNode = INSTALL_PIPELINE.filter((name) => !CLUSTER_WIDE.includes(name));
    const dropped = perNode.filter((name) => !ADD_NODE_PIPELINE.includes(NODE_HALF[name] ?? name));

    assert.deepEqual(dropped, []);
  });

  it("gives a build node its profile once it's been kept for builds", () => {
    // The taint comes with nodeLabels. Without the profile after it,
    // Cirrus would move builds there and run them with AppArmor off
    for (const pipeline of [ADD_NODE_PIPELINE, INSTALL_PIPELINE]) {
      assert.ok(pipeline.includes("build-node"));
      assert.ok(pipeline.indexOf("build-node") > pipeline.indexOf("nodeLabels"));
    }
  });

  it("leaves a node without the build role alone", () => {
    for (const command of BuildNodeCommands) {
      assert.equal(command.skipWhen!({} as any, { node: { roles: ["worker"] } }), true, command.name);
      assert.equal(command.skipWhen!({} as any, { node: { roles: ["build"] } }), false, command.name);
    }
  });

  it("doesn't call a build node a GPU worker for having a card", () => {
    // The node is tainted for builds, so the role would promise a
    // card nothing can be given
    const videoDevices = [{ address: "0000:01:00.0", vendor: "amd", compute: true }];
    const role = "node-role.kubernetes.io/worker-gpu";

    const build = buildDesiredLabels({ node: { name: "n", roles: ["build"] }, videoDevices });
    assert.equal(build[role], undefined);
    assert.equal(build["node-role.kubernetes.io/build"], "build");
    assert.equal(build["gpu.community-cloud.technology/count"], "1", "what's there is still described");

    const worker = buildDesiredLabels({ node: { name: "n", roles: ["worker"] }, videoDevices });
    assert.equal(worker[role], "worker-gpu");
  });

  it("doesn't call a node a GPU worker for Intel graphics, which no pod can ask for", () => {
    const intel = { address: "0000:00:02.0", vendor: "intel", compute: true };
    const amd = { address: "0000:01:00.0", vendor: "amd", compute: true };
    const role = "node-role.kubernetes.io/worker-gpu";
    const node = { name: "n", roles: ["worker"] };

    const alone = buildDesiredLabels({ node, videoDevices: [intel] });
    assert.equal(alone[role], undefined);
    assert.equal(alone["gpu.community-cloud.technology/vendor"], "intel", "still described");

    assert.equal(buildDesiredLabels({ node, videoDevices: [intel, amd] })[role], "worker-gpu");
  });

  it("checks the cluster is up first, and that the node joined last", () => {
    assert.equal(ADD_NODE_PIPELINE[0], "cluster-online");
    assert.equal(ADD_NODE_PIPELINE[ADD_NODE_PIPELINE.length - 1], "node-joined");
  });
});

describe("the plan for adding one agent", () => {
  const plan = buildPlan(CONFIG, ADD_NODE_PIPELINE.join(","), paperFleet(CONFIG, ["two"]));

  it("installs an agent and not a server", () => {
    const names = plan.steps.map((step) => step.command.name);

    assert.ok(names.includes("install-k3s-agent"));
    assert.ok(
      !names.includes("install-k3s-server"),
      "there is already a server, and this isn't it",
    );
  });

  it("does everything to the new node and nothing to the old one", () => {
    // Apart from the cluster-wide checks, which have to run from a
    // server because that is where kubectl is
    const elsewhere = plan.steps.filter(
      (step) => step.nodes.includes("one") && step.runOn !== CommandTarget.ControlPlane,
    );

    assert.deepEqual(elsewhere, []);
  });

  it("changes nothing the rest of the cluster shares, bar the gateway's addresses", () => {
    // A step with the cluster's scope that isn't a question: a chart,
    // a manifest. Adding a node with no NVIDIA hardware once waited
    // ten minutes on the device plugin's chart, for a pod failing on
    // another node.
    const shared = plan.steps.filter(
      (step) =>
        step.scope === CommandScope.Cluster &&
        !READ_ONLY.includes(step.command.purpose as CommandPurpose) &&
        !SHARED.includes(step.bundle),
    );

    assert.deepEqual(
      shared.map((step) => `${step.bundle}: ${step.command.name}`),
      [],
    );
  });

  it("installs no chart", () => {
    const helm = plan.steps.filter((step) => step.command.name.startsWith("helm-"));

    assert.deepEqual(helm.map((step) => step.command.name), []);
  });

  it("still sets up a card on the node, and checks the node offers it", () => {
    const names = plan.steps.map((step) => step.command.name);

    for (const name of [
      "install-nvidia-container-toolkit",
      "label-nvidia-driver",
      "verify-nvidia-gpus-allocatable",
      "label-amd-driver",
      "verify-amd-gpus-allocatable",
    ]) {
      assert.ok(names.includes(name), name);
      assert.deepEqual(plan.steps.find((step) => step.command.name === name)?.nodes, ["two"], name);
    }
  });

  it("asks the cluster whether it is up, from the server", () => {
    const check = plan.steps.find((step) => step.command.name === "check-cluster-online");

    assert.deepEqual(check?.nodes, ["one"]);
  });

  it("labels the new node, from the server", () => {
    const labelling = plan.steps.find((step) => step.command.name === "apply-node-labels");

    assert.deepEqual(labelling?.nodes, ["two"], "the labels are about the node being added");
    assert.equal(labelling?.runOn, CommandTarget.ControlPlane, "kubectl lives on a server");
  });
});

describe("what add-node refuses", () => {
  /**
   * What adding this node says, when it says no.
   */
  async function refusal(nodeName: string): Promise<string> {
    try {
      await withoutConsole(() =>
        addNode(nodeName, FIXTURE_CONFIG, { dryRun: true }),
      );
    } catch (error: any) {
      return error.message;
    }

    return "";
  }

  it("won't add a server, and says why", async () => {
    // Growing the control plane means moving the datastore from one
    // member to several, which is not this
    assert.match(await refusal("server-1"), /can only add agents/);
  });

  it("won't add a node the configuration has never heard of", async () => {
    const message = await refusal("nowhere");

    assert.match(message, /no node called "nowhere"/);
    assert.match(message, /server-1/, "it should say what there is");
  });
});
