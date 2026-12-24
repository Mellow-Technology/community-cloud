/**
 * @file
 * Upgrade the operating system of a cluster's nodes, one at a time.
 *
 * Everywhere else in here every node does a step at once. This is the
 * one thing that mustn't: two nodes down together can be a majority of
 * SeaweedFS's masters. So each node goes through all of it, and is
 * checked, before the next is touched, and the first that fails ends
 * the run. That makes the first node the one that finds out whether a
 * kernel is any good, for all the rest.
 *
 * For each node:
 *
 *  1. cluster-online, os-upgrade-check — is there anything to do, and
 *     can the node be spared
 *  2. os-upgrade-prepare — download, cordon, databases into maintenance
 *  3. drain              — move the rest of the work off
 *  4. os-upgrade         — install, and restart
 *  5. (wait for it to answer as a different boot)
 *  6. os-upgrade-finish  — back into service, and the checks
 *
 * A node with nothing to install and nothing waiting on a restart is
 * left alone, unless its kernel has no module for its NVIDIA card,
 * which the same steps put right. One with anything is always
 * restarted, whether or not the packages ask for it: everything's
 * running what was installed, and a node that can't come back is found
 * out now and not at the next power cut.
 *
 * Servers go last, since the API is away while a lone one restarts.
 * What's running on other nodes keeps running.
 */
import chalk from "chalk";

import CloudConfig from "../util/CloudConfig.ts";
import { OsState } from "../cli/commands/OsUpgrade.ts";
import { describeStop, executePipeline, printPlan } from "../pipeline/execute.ts";
import { displayNode, getDisplayNames, isServerNode, resolveTarget } from "../pipeline/fleet.ts";
import { NodeConnection, connectToNode, isThisMachine } from "./nodeConnection.ts";
import { loadPlugins } from "../plugins/registry.ts";

export const UPGRADE_CHECK_PIPELINE = ["cluster-online", "os-upgrade-check"];
export const UPGRADE_PIPELINE = ["os-upgrade-prepare", "drain", "os-upgrade"];
export const UPGRADE_FINISH_PIPELINE = ["os-upgrade-finish"];

// A server with a lot of memory can spend most of ten minutes testing
// it before it starts anything
const RESTART_TIMEOUT_SECONDS = 15 * 60;

// Between tries, and for each try: a machine on its way down can take
// a connection and never answer on it
const RETRY_MS = 5_000;
const ANSWER_MS = 15_000;

/**
 * Options for an upgrade.
 *
 * - skipDrain: stop the workloads with the node, not move them first
 * - drainTimeout: how long to give the eviction API, in seconds
 * - restartTimeout: how long to give the node to come back, in seconds
 */
export interface UpgradeOsOptions {
  dryRun?: boolean;
  timeout?: string | number;
  verbose?: boolean;
  skipDrain?: boolean;
  drainTimeout?: string | number;
  restartTimeout?: string | number;
}

/**
 * The order to upgrade nodes in: agents as they're configured, then
 * servers.
 *
 * @param config
 * @param names
 * @returns
 */
export function orderForUpgrade(config: CloudConfig, names: string[]): string[] {
  const isServer = (name: string) => isServerNode(config.getNode(name));

  return [...names.filter((name) => !isServer(name)), ...names.filter(isServer)];
}

/**
 * Upgrade one node, or every node in turn.
 *
 * @param target a node, as it is named in the configuration, or "all"
 * @param configPath
 * @param options
 */
export async function upgradeOs(target: string, configPath: string, options: UpgradeOsOptions = {}) {
  const config = new CloudConfig();
  await config.loadConfigFromFile(configPath);
  loadPlugins(config);

  const names = orderForUpgrade(config, resolveTarget(config, target));
  const shown = (name: string) => displayNode(getDisplayNames(config), name);

  const here = names.find((name) => isThisMachine(config.getNode(name)));
  if (here !== undefined && options.dryRun !== true) {
    throw new Error(
      `This is ${shown(here)}, and restarting it would end the upgrade partway. Run this from a machine that isn't being upgraded.`,
    );
  }

  const upgraded: string[] = [];

  for (const [index, name] of names.entries()) {
    const left = names.slice(index + 1).map(shown);

    try {
      if (await upgradeNode(config, name, shown(name), options)) {
        upgraded.push(shown(name));
      }
    } catch (error: any) {
      throw new Error(
        [
          error.message,
          ...(upgraded.length > 0 ? [`Upgraded before it: ${upgraded.join(", ")}.`] : []),
          ...(left.length > 0 ? [`Not touched: ${left.join(", ")}.`] : []),
        ].join("\n"),
      );
    }
  }

  if (options.dryRun !== true) {
    console.log(
      upgraded.length > 0
        ? chalk.green.bold(`\nUpgraded ${upgraded.join(", ")}.\n`)
        : chalk.green.bold("\nNothing needed upgrading.\n"),
    );
  }
}

/**
 * Upgrade one node.
 *
 * @param config
 * @param name
 * @param shown what to call it
 * @param options
 * @returns whether there was anything to do
 */
async function upgradeNode(
  config: CloudConfig,
  name: string,
  shown: string,
  options: UpgradeOsOptions,
): Promise<boolean> {
  const upgrade = UPGRADE_PIPELINE.filter((bundle) => options.skipDrain !== true || bundle !== "drain");

  if (options.dryRun === true) {
    console.log(`\n${chalk.bold("Upgrading")} ${chalk.cyan(shown)}`);
    const outcome = await executePipeline(config, {
      pipeline: [...UPGRADE_CHECK_PIPELINE, ...upgrade, ...UPGRADE_FINISH_PIPELINE].join(","),
      nodes: [name],
      dryRun: true,
    });
    printPlan(outcome.plan, config);
    return true;
  }

  // Each part gets connections of its own, since the ones before a
  // restart don't outlive it. What a part learns is handed to the next.
  let context: Record<string, unknown> = {
    ...(options.drainTimeout !== undefined ? { drainTimeout: Number(options.drainTimeout) } : {}),
  };

  const run = async (bundles: string[], heading: string, advice: string) => {
    const outcome = await executePipeline(config, {
      pipeline: bundles.join(","),
      nodes: [name],
      what: "upgraded",
      heading: `\n${chalk.bold(heading)} ${chalk.cyan(shown)}`,
      timeout: options.timeout,
      verbose: options.verbose,
      context,
    });

    if (outcome.dryRun) {
      return;
    }

    if (outcome.summary.failures.length > 0) {
      throw new Error(`Upgrading ${shown} ${describeStop(outcome.summary)}. ${advice}`);
    }

    context = { ...context, ...outcome.summary.learned?.[name] };
  };

  await run(UPGRADE_CHECK_PIPELINE, "Checking", "Nothing about the node was changed.");

  const before = context["osState"] as OsState;
  const resuming = context["osUpgradeResuming"] === true;
  // A kernel with no module for the node's card is put right by the
  // same steps, though there's nothing new to install
  const needed = before.packages.length > 0 || before.restartNeeded || before.driverless !== "";

  if (!needed && !resuming) {
    console.log(`${shown} is up to date.`);
    return false;
  }

  if (needed) {
    await run(
      upgrade,
      "Upgrading",
      "It may be cordoned and drained, and its databases stopped. Fix what failed and run this again, which carries on from there.",
    );

    console.log(`\nWaiting for ${chalk.cyan(shown)} to restart`);
    const seconds = Number(options.restartTimeout);
    context["osBootId"] = await waitForRestart(
      () => connectToNode(config, name, { timeout: ANSWER_MS }),
      before.bootId,
      (Number.isFinite(seconds) && seconds > 0 ? seconds : RESTART_TIMEOUT_SECONDS) * 1000,
    ).catch((error) => {
      throw new Error(
        `${shown} ${error.message} It's cordoned, and its databases are stopped until it's back. Look at its console, then run this again, which carries on from there.`,
      );
    });
    context["osRestarted"] = true;
  } else {
    context["osBootId"] = before.bootId;
  }

  await run(
    UPGRADE_FINISH_PIPELINE,
    "Checking",
    "It has been upgraded and restarted. Fix what failed and run this again, which carries on with the checks.",
  );

  return true;
}

/**
 * Wait for a node to answer as a different boot from the one it was on.
 *
 * Answering isn't enough: for some seconds after it's told to restart
 * a node still is the old boot, and takes connections.
 *
 * @param connect
 * @param before the boot it was on
 * @param timeout in milliseconds
 * @param retry how long between tries, in milliseconds
 * @returns the boot it's on now
 */
export async function waitForRestart(
  connect: () => Promise<Pick<NodeConnection, "exec" | "disconnect">>,
  before: string,
  timeout: number,
  retry: number = RETRY_MS,
): Promise<string> {
  const deadline = Date.now() + timeout;
  let answered = false;

  while (Date.now() < deadline) {
    try {
      const connection = await connect();

      try {
        const now = await withTimeout(connection.exec("cat /proc/sys/kernel/random/boot_id"), ANSWER_MS);
        const bootId = String(now?.stdout ?? "").trim();

        if (bootId !== "" && bootId !== before) {
          return bootId;
        }
        answered = bootId === before;
      } finally {
        // Not waited for: closing a connection to a machine that's
        // gone can take as long as using it
        void connection.disconnect().catch(() => {});
      }
    } catch {
      // Down, or on its way there or back
      answered = false;
    }

    await new Promise((resolve) => setTimeout(resolve, retry));
  }

  const minutes = Math.round(timeout / 60_000);
  throw new Error(
    answered
      ? `was told to restart and hasn't, after ${minutes} minutes.`
      : `hasn't answered since it was restarted, after ${minutes} minutes.`,
  );
}

/**
 * Give up on something that may never answer.
 *
 * @param work
 * @param milliseconds
 * @returns
 */
async function withTimeout(work: Promise<any>, milliseconds: number): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      work,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("no answer")), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
