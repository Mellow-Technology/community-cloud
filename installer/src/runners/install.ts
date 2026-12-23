/**
 * @file
 * Install a whole cluster.
 *
 * This is the pipeline in a particular order, and the order is the
 * interesting part, so it is written out here rather than assembled
 * from something cleverer. Somebody debugging an install at two in the
 * morning should be able to read the sequence.
 *
 * The order, and why:
 *
 *  1. preflight      — say what would stop this before anything changes
 *  2. base           — the packages every later step assumes
 *  3. os-updates     — security updates that install themselves
 *  4. network        — kernel networking, before anything uses the network
 *  5. nebula-network — the mesh's roles, once for the cluster
 *  6. nebula         — every node on the mesh, before K3s registers it
 *  7. gpu            — detect hardware, so the labels later can describe it
 *  8. registries     — credentials, before K3s starts and reads them
 *  9. lvm            — volume groups, before anything wants storage
 * 10. k3s            — servers, then agents; the cluster starts existing
 * 11. nodeLabels     — every node described, including what lvm and gpu found
 * 12. build-node     — build nodes given the profile builds run under
 * 13. placement      — namespaces put in their regions, before anything runs in them
 * 14. cluster-dns    — CoreDNS for every zone, applied before the network
 *                      as K3s's own was: Cilium isn't healthy without DNS
 * 15. cilium         — the network the pods actually use
 * 16. gateway        — a way in from outside
 * 17. helm           — Helm itself, on the control plane
 * 18. nvidia         — NVIDIA's runtime and device plugin, where there's a card
 * 19. amd            — AMD's device plugin, where there's a card
 * 20. helm-charts    — storage classes, databases, applications
 * 21. dns            — publish the applications' names, now they're routed
 * 22. cluster        — record what this cluster was built from
 *
 * The two Nebula bundles do nothing unless the configuration names a
 * Defined Networking network. When it does, every node is enrolled
 * before K3s, and K3s registers each one on its address on the mesh,
 * so nodes at different sites reach each other's pods.
 */
import chalk from "chalk";

import CloudConfig from "../util/CloudConfig.ts";
import { ALL_NODES, resolveTarget } from "../pipeline/fleet.ts";
import { describeStop, executePipeline, printPlan } from "../pipeline/execute.ts";
import { checkConfiguration, printConfigurationWarnings } from "./preflight.ts";
import { loadPlugins } from "../plugins/registry.ts";

/**
 * The bundles an install runs, in order.
 */
export const INSTALL_PIPELINE = [
  "preflight",
  "base",
  "os-updates",
  "network",
  "nebula-network",
  "nebula",
  "gpu",
  "registries",
  "lvm",
  "k3s",
  "nodeLabels",
  "build-node",
  "placement",
  "cluster-dns",
  "cilium",
  "gateway",
  "helm",
  "nvidia",
  "amd",
  "helm-charts",
  "dns",
  "cluster",
];

/**
 * Options for an install.
 *
 * - dryRun: work out every step and print it, changing nothing
 * - keepGoing: carry on past a failed step
 * - node: install onto one node rather than the whole cluster. Adding
 *   a machine to a cluster that already exists is add-node's job
 */
export interface InstallOptions {
  dryRun?: boolean;
  keepGoing?: boolean;
  node?: string;
  timeout?: string | number;
}

/**
 * Install Community Cloud.
 *
 * @param configPath
 * @param options
 */
export async function install(configPath: string, options: InstallOptions = {}) {
  const config = new CloudConfig();
  await config.loadConfigFromFile(configPath);
  loadPlugins(config);

  // Whatever preflight would say, said before a single connection is
  // opened. A configuration with two servers in it is not going to
  // become installable halfway through.
  const problems = checkConfiguration(config);
  printConfigurationWarnings(config);

  if (problems.length > 0) {
    throw new Error(
      `This configuration can't be installed as it stands:\n${problems
        .map((problem) => `  · ${problem.what}`)
        .join("\n")}`,
    );
  }

  const target = options.node !== undefined ? options.node : ALL_NODES;
  const names = resolveTarget(config, target);

  const outcome = await executePipeline(config, {
    pipeline: INSTALL_PIPELINE.join(","),
    nodes: names,
    what: "installed",
    heading: `\n${chalk.bold("Installing Community Cloud")} onto ${chalk.cyan(`${names.length} node${names.length === 1 ? "" : "s"}`)}`,
    keepGoing: options.keepGoing,
    dryRun: options.dryRun,
    timeout: options.timeout,

    // The install is over; say whether the thing it built works. The
    // verifications are already in the pipeline, so this is the whole
    // cluster asked once more rather than a different question, and it
    // is worth asking because a step that passed in isolation can be
    // undone by one after it.
    verify: true,
  });

  if (outcome.dryRun) {
    printPlan(outcome.plan, config);
    return;
  }

  const { summary, verification } = outcome;

  if (summary.failures.length > 0) {
    throw new Error(
      `The install ${describeStop(summary)} — fix what failed and run the install again.`,
    );
  }

  // Verification was asked for and the run got to the end, so
  // there is always one of these
  const checks = verification ?? { failures: [] };

  if (checks.failures.length > 0) {
    throw new Error(
      `The install ran to the end and ${checks.failures.length} check${checks.failures.length === 1 ? " doesn't" : "s don't"} pass. The cluster is built and something in it isn't working.`,
    );
  }

  console.log(chalk.green.bold("The cluster is up.\n"));
}
