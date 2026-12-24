/**
 * @file
 * Run bundles against one node or the whole cluster.
 *
 * Both commands that do this live here, because a bundle is a pipeline
 * with one entry and pretending otherwise would mean two copies of the
 * same thing. Running "base" against every node gets the same barrier
 * between steps, the same refusal to start when two nodes turn out to
 * be one machine, and the same per-node reporting as an install — it is
 * the same code, and only the word in the heading differs.
 *
 * A single node is a cluster of one rather than a separate code path.
 * That is worth insisting on: the interesting bugs in multi-node work
 * are the ones that only appear with more than one machine, and having
 * one node take a different route through the code is how those hide.
 *
 * What actually runs the steps is in src/pipeline — this is the part
 * that reads a configuration and decides what to say when it is over.
 */
import chalk from "chalk";

import CloudConfig from "../util/CloudConfig.ts";
import { ALL_NODES, resolveTarget } from "../pipeline/fleet.ts";
import { describeStop, executePipeline, printPlan } from "../pipeline/execute.ts";
import { getConfiguredPipelines, resolvePipeline } from "../pipeline/plan.ts";
import { loadPlugins } from "../plugins/registry.ts";
import { asMeshFleet } from "../util/relays.ts";

export { getConfiguredPipelines, resolvePipeline };

// The bundle --packages narrows
const HELM_CHARTS_BUNDLE = "helm-charts";

/**
 * Read a comma separated list of package names.
 *
 * @param value
 * @returns nothing when none were given
 */
export function readPackageList(value: string | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  const names = value.split(",").map((name) => name.trim()).filter((name) => name !== "");

  if (names.length === 0) {
    throw new Error("--packages was given no package names. List them comma separated, like --packages topolvm,authentik.");
  }

  return names;
}

/**
 * Options for a run.
 *
 * - keepGoing: carry on after a step fails instead of stopping. Off by
 *   default, and worth being sure about: the steps that follow were
 *   written for a cluster that got through this one.
 * - dryRun: work out every step and print it without running any.
 * - timeout: how long to give a node to answer when connecting.
 * - verbose: let the commands narrate as well as the run.
 * - packages: only these packages in "helm-charts", comma separated.
 *   For upgrading a few at a time rather than everything at once.
 */
export interface RunPipelineOptions {
  keepGoing?: boolean;
  dryRun?: boolean;
  timeout?: string | number;
  verbose?: boolean;
  packages?: string;
}

/**
 * Run a pipeline.
 *
 * @param pipelineName a comma separated list of bundles, or the name
 *   of one defined under "pipelines" in the configuration
 * @param target a node name, or "all" for every node
 * @param configPath
 * @param options
 */
export async function runPipeline(
  pipelineName: string,
  target: string,
  configPath: string,
  options: RunPipelineOptions = {},
) {
  await run("Pipeline", pipelineName, target, configPath, options);
}

/**
 * Run one bundle.
 *
 * @param bundleName
 * @param target a node name, or "all" for every node
 * @param configPath
 * @param options
 */
export async function runBundle(
  bundleName: string,
  target: string,
  configPath: string,
  options: RunPipelineOptions = {},
) {
  await run("Bundle", bundleName, target, configPath, options);
}

/**
 * The configuration whose nodes a pipeline runs on.
 *
 * Nearly always the cluster's own. A bundle for the mesh's relays or
 * its lighthouses runs on those machines instead, which aren't nodes,
 * so it's given the configuration with them standing in for the
 * nodes. A pipeline can't mix them: its steps run in lock step across
 * one set of machines.
 *
 * @param config
 * @param pipelineName
 * @returns
 */
export function getMachines(config: CloudConfig, pipelineName: string): CloudConfig {
  const bundles = resolvePipeline(config, pipelineName);
  const elsewhere = bundles.filter((bundle) => bundle.machines !== undefined);

  if (elsewhere.length === 0) {
    return config;
  }

  const machines = elsewhere[0]!.machines!;
  const other = bundles.find((bundle) => bundle.machines !== machines);
  if (other !== undefined) {
    throw new Error(
      `"${elsewhere[0]!.name}" runs on the mesh's ${machines}, and "${other.name}" on ${other.machines === undefined ? "the cluster's nodes" : `its ${other.machines}`}, so they can't share a pipeline. Run it on its own.`,
    );
  }

  return asMeshFleet(config, machines === "relays" ? "relay" : "lighthouse");
}

/**
 * Run whatever was asked for.
 *
 * @param label what to call it in the heading and the failure
 * @param pipelineName
 * @param target
 * @param configPath
 * @param options
 */
async function run(
  label: string,
  pipelineName: string,
  target: string,
  configPath: string,
  options: RunPipelineOptions,
) {
  const config = new CloudConfig();
  await config.loadConfigFromFile(configPath);
  loadPlugins(config);

  const machines = getMachines(config, pipelineName);
  const names = resolveTarget(machines, target);
  const packages = readPackageList(options.packages);

  if (packages !== undefined && !resolvePipeline(config, pipelineName).some((bundle) => bundle.name === HELM_CHARTS_BUNDLE)) {
    throw new Error(
      `--packages picks which packages "${HELM_CHARTS_BUNDLE}" installs, and "${pipelineName}" doesn't include it. Run "${HELM_CHARTS_BUNDLE}", or a pipeline with it in.`,
    );
  }
  const kind = machines === config ? "node" : (machines.getConfig().nodes[0]?.meshMachine ?? "machine");
  const where = target === ALL_NODES ? `${names.length} ${kind}${names.length === 1 ? "" : "s"}` : target;

  const outcome = await executePipeline(machines, {
    pipeline: pipelineName,
    nodes: names,
    what: "run",
    heading: `\n${chalk.bold(label)} ${chalk.cyan(pipelineName)} on ${chalk.cyan(where)}`,
    keepGoing: options.keepGoing,
    dryRun: options.dryRun,
    timeout: options.timeout,
    verbose: options.verbose,
    ...(packages !== undefined ? { packages } : {}),
  });

  if (outcome.dryRun) {
    printPlan(outcome.plan, config);
    return;
  }

  const { summary } = outcome;

  if (summary.failures.length > 0) {
    throw new Error(`${label} "${pipelineName}" ${describeStop(summary)}.`);
  }
}
