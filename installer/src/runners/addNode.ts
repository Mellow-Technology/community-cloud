/**
 * @file
 * Add a machine to a cluster that already exists.
 *
 * This is an install with the cluster-wide half taken out. Everything
 * that builds the cluster itself — Cilium, the Gateway, Helm and the
 * charts — has already happened and would either be re-applied for
 * nothing or, worse, re-applied differently because the configuration
 * has moved on since. What's left is everything that makes one
 * machine into a member: packages, kernel settings, hardware, storage,
 * the agent itself, and the labels that describe it.
 *
 * Agents only, for now. A second server is a different and much
 * touchier operation — etcd has to be brought from one member to
 * three, and a cluster that was started without it can't simply be
 * told to grow one — so this refuses rather than half-doing it. The
 * scopes already distinguish the two, so when that work is done it
 * belongs here rather than somewhere new.
 *
 * The node has to be in the configuration before it can be added. That
 * is not a limitation so much as the point: the configuration is the
 * record of what the cluster is, and a node added without being
 * written down is one that vanishes from the next install.
 */
import chalk from "chalk";

import CloudConfig from "../util/CloudConfig.ts";
import { describeStop, executePipeline, printPlan } from "../pipeline/execute.ts";
import { checkConfiguration, printConfigurationWarnings } from "./preflight.ts";
import { displayNode, getDisplayNames, isServerNode } from "../pipeline/fleet.ts";
import { loadPlugins } from "../plugins/registry.ts";

/**
 * The bundles adding a node runs, in order.
 *
 * The install pipeline, minus what belongs to the cluster rather than
 * to a node, with the cluster's own health checked at the front and
 * the node's membership checked at the back.
 *
 *  1. cluster-online — is there a cluster to join
 *  2. preflight      — say what would stop this before anything changes
 *  3. base           — the packages every later step assumes
 *  4. os-updates     — security updates that install themselves
 *  5. network        — kernel networking
 *  6. nebula         — onto the mesh, when the cluster has one
 *  7. gpu            — detect hardware, so the labels can describe it
 *  8. registries     — credentials, before K3s starts and reads them
 *  9. lvm            — volume groups, before anything wants storage
 * 10. k3s            — the agent joins, on its mesh address if it has one
 * 11. nodeLabels     — the node described to the cluster
 * 11a. node-names    — the cluster's nodes listed for CoreDNS again,
 *                      so the new one can be found by name. Shared by
 *                      the cluster, and written whole from the nodes
 *                      there are.
 * 12. build-node     — on a node with the build role, the AppArmor
 *                      profile builds run under. After nodeLabels has
 *                      tainted it, and with it, so a build node is
 *                      never left running builds with AppArmor off
 * 13. gateway-addresses — the pool and the cluster Gateway brought up
 *                     to date, for a gateway node with an address of
 *                     its own. Cluster-wide like node-names, and only
 *                     the part of "gateway" that is about addresses.
 * 14. nvidia-node    — the runtime, which restarts K3s on a node with
 *                      NVIDIA hardware, and the label the cluster's
 *                      device plugin goes by
 * 15. amd-node       — the same label, on a node whose amdgpu driver
 *                      works
 * 16. node-joined    — the cluster's own word that it worked
 *
 * The device plugins' charts are the cluster's, so "nvidia" and "amd"
 * themselves aren't here. Installing a chart again waits for every
 * node's plugin, and a driver that had stopped loading on another node
 * once held up adding one with no such card. What changes the cluster
 * beyond the node being added is in SHARED below, and nowhere else.
 *
 * nebula-network isn't here: the mesh's roles belong to the cluster,
 * and were made when it was installed. Enrolling looks them up.
 */
export const ADD_NODE_PIPELINE = [
  "cluster-online",
  "preflight",
  "base",
  "os-updates",
  "network",
  "nebula",
  "gpu",
  "registries",
  "lvm",
  "k3s",
  "nodeLabels",
  "node-names",
  "build-node",
  "gateway-addresses",
  "nvidia-node",
  "amd-node",
  "node-joined",
];

// The bundles here that change something shared by the cluster rather
// than the node being added. gateway-addresses has to: a gateway
// node's address is no use until the pool and the Gateway have it. A
// test holds the pipeline to this list.
//
// node-names is the list of nodes CoreDNS answers with, written whole
// from the nodes there are: the new node can't be found by name until
// it's on it, and K3s, which used to add it, no longer does.
export const SHARED = ["gateway-addresses", "node-names"];

/**
 * Options for adding a node.
 */
export interface AddNodeOptions {
  dryRun?: boolean;
  keepGoing?: boolean;
  timeout?: string | number;
  verbose?: boolean;
}

/**
 * Add a node to a running cluster.
 *
 * @param nodeName the node to add, as it is named in the configuration
 * @param configPath
 * @param options
 */
export async function addNode(
  nodeName: string,
  configPath: string,
  options: AddNodeOptions = {},
) {
  const config = new CloudConfig();
  await config.loadConfigFromFile(configPath);
  loadPlugins(config);

  const node = config.getNode(nodeName);
  const shown = displayNode(getDisplayNames(config), nodeName);

  if (node === null || node === undefined) {
    const known = configuredNodeNames(config);

    throw new Error(
      `There's no node called "${nodeName}" in this configuration, so there's nothing to add. Add it under "nodes" first — that file is the record of what the cluster is. It currently has: ${known.join(", ") || "no nodes at all"}.`,
    );
  }

  if (isServerNode(node)) {
    throw new Error(
      `"${nodeName}" is configured as a server, and add-node can only add agents at the moment. Growing the control plane means bringing the cluster's datastore from one member to several, which isn't something to do halfway — set "type": "agent" on it, or add the server by hand.`,
    );
  }

  // Whatever preflight would say about the configuration, said before
  // a single connection is opened
  const problems = checkConfiguration(config);
  printConfigurationWarnings(config);

  if (problems.length > 0) {
    throw new Error(
      `This configuration can't be installed from as it stands:\n${problems
        .map((problem) => `  · ${problem.what}`)
        .join("\n")}`,
    );
  }

  const outcome = await executePipeline(config, {
    pipeline: ADD_NODE_PIPELINE.join(","),
    nodes: [nodeName],
    what: "added",
    heading: `\n${chalk.bold("Adding")} ${chalk.cyan(shown)} ${chalk.bold("to the cluster")}`,
    keepGoing: options.keepGoing,
    dryRun: options.dryRun,
    timeout: options.timeout,
    verbose: options.verbose,

    // The node is in the cluster or it isn't, and the checks that
    // answer that are already in the pipeline
    verify: true,
  });

  if (outcome.dryRun) {
    printPlan(outcome.plan, config);
    return;
  }

  const { summary, verification } = outcome;

  if (summary.failures.length > 0) {
    throw new Error(
      `Adding ${shown} ${describeStop(summary)}. The cluster is untouched apart from this node — fix what failed and run add-node again.`,
    );
  }

  // Verification was asked for and the run got to the end, so
  // there is always one of these
  const checks = verification ?? { failures: [] };

  if (checks.failures.length > 0) {
    throw new Error(
      `${shown} ran every step and ${checks.failures.length} check${checks.failures.length === 1 ? " doesn't" : "s don't"} pass. It is in the cluster and something about it isn't working.`,
    );
  }

  console.log(chalk.green.bold(`${shown} is in the cluster.\n`));
}

/**
 * The nodes a configuration describes.
 *
 * @param config
 * @returns
 */
function configuredNodeNames(config: CloudConfig): string[] {
  const { nodes } = config.getConfig();

  return Array.isArray(nodes) ? nodes.map((node: any) => node.name) : [];
}
