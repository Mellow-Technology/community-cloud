/**
 * @file
 * Start Hubble UI, or stop it.
 *
 * A command of its own because it goes two ways, and a bundle run by
 * name has no way to be told which. The commands themselves are a
 * bundle all the same, run once from the control plane; see
 * src/cli/commands/HubbleUi.ts for why Hubble UI is stopped to begin
 * with.
 */
import chalk from "chalk";

import CloudConfig from "../util/CloudConfig.ts";
import { describeStop, executePipeline, printPlan } from "../pipeline/execute.ts";
import { isServerNode } from "../pipeline/fleet.ts";
import { loadPlugins } from "../plugins/registry.ts";
import { buildHubbleUiPortForward } from "../cli/commands/HubbleUi.ts";
import { COMMAND_NAME } from "../cli/name.ts";

// The bundle that does it. See bundles.ts.
export const HUBBLE_UI_BUNDLE = "hubble-ui";

// The port suggested for reaching it, which is the one Cilium's own
// "cilium hubble ui" uses, so it's the one in everybody's notes
const LOCAL_PORT = 12000;

/**
 * Options for starting or stopping it.
 *
 * - stop: stop it. Starting is what's meant without this.
 * - dryRun: work out every step and print it without running any
 * - timeout: how long to give the node to answer when connecting
 * - verbose: print each command's output as well as the report
 */
export interface HubbleUiOptions {
  stop?: boolean;
  dryRun?: boolean;
  timeout?: string | number;
  verbose?: boolean;
}

/**
 * Start Hubble UI and say how to reach it, or stop it.
 *
 * @param configPath
 * @param options
 */
export async function hubbleUi(configPath: string, options: HubbleUiOptions = {}) {
  const config = new CloudConfig();
  await config.loadConfigFromFile(configPath);
  loadPlugins(config);

  const stopping = options.stop === true;

  // Every step runs once, from a server, so that's the only node that
  // has to be reached
  const server = config.getConfig().nodes.find((node: any) => isServerNode(node));

  if (server === undefined) {
    throw new Error("The configuration has no server node to ask the cluster through.");
  }

  const outcome = await executePipeline(config, {
    pipeline: HUBBLE_UI_BUNDLE,
    nodes: [server.name],
    what: stopping ? "stopped" : "started",
    heading: `\n${chalk.bold(stopping ? "Stopping" : "Starting")} ${chalk.cyan("Hubble UI")}`,
    dryRun: options.dryRun,
    timeout: options.timeout,
    verbose: options.verbose,
    showSummary: false,
    context: { hubbleUi: stopping ? "stop" : "start" },
  });

  if (outcome.dryRun) {
    printPlan(outcome.plan, config);
    return;
  }

  if (outcome.summary.failures.length > 0) {
    throw new Error(`${stopping ? "Stopping" : "Starting"} Hubble UI ${describeStop(outcome.summary)}.`);
  }

  if (stopping) {
    console.log(chalk.green.bold("\nHubble UI is stopped.\n"));
    return;
  }

  console.log(chalk.green.bold("\nHubble UI is running.\n"));
  console.log(
    `Reach it from a machine with kubectl access to the cluster:\n\n  ${chalk.cyan(buildHubbleUiPortForward(LOCAL_PORT))}\n\nand open ${chalk.cyan(`http://localhost:${LOCAL_PORT}`)}. It has no sign-in of its own and shows every connection in the cluster, so it isn't given a route.\n`,
  );
  console.log(
    `Stop it when you're done: ${chalk.cyan(`${COMMAND_NAME} hubble-ui ${configPath} --stop`)}. It holds several hundred megabytes while it runs, and stays up until that, or until the cilium bundle is next run.\n`,
  );
}
