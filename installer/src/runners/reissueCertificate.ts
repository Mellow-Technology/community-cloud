/**
 * @file
 * Have cert-manager start one certificate again.
 *
 * A command of its own, not a bundle to run, because it has to be told
 * which certificate, and a bundle's commands are worked out from the
 * configuration alone. It runs on the same machinery as everything
 * else all the same: the commands are a bundle, run once from the
 * control plane, so a dry run prints them and a failure is reported
 * the way any step's is.
 *
 * Why a certificate needs this, and what's done about it, is at the
 * top of src/cli/commands/CertificateReissue.ts.
 */
import chalk from "chalk";

import CloudConfig from "../util/CloudConfig.ts";
import { describeStop, executePipeline, printPlan } from "../pipeline/execute.ts";
import { isServerNode } from "../pipeline/fleet.ts";
import { loadPlugins } from "../plugins/registry.ts";
import { isKubernetesName } from "../cli/commands/CertificateReissue.ts";

// The bundle that does it. See bundles.ts.
export const REISSUE_CERTIFICATE_BUNDLE = "reissue-certificate";

/**
 * Options for a reissue.
 *
 * - namespace: where the Certificate is
 * - wait: how long to give the certificate to be issued, in seconds
 * - dryRun: work out every step and print it without running any
 * - timeout: how long to give the node to answer when connecting
 * - verbose: print each command's output as well as the report
 */
export interface ReissueCertificateOptions {
  namespace?: string;
  wait?: string | number;
  dryRun?: boolean;
  timeout?: string | number;
  verbose?: boolean;
}

/**
 * Check what was typed before it goes anywhere.
 *
 * @param certificate
 * @param options
 * @returns the certificate, its namespace and how long to wait
 */
export function readReissueArguments(certificate: string, options: ReissueCertificateOptions) {
  const { namespace } = options;

  if (namespace === undefined || namespace === "") {
    throw new Error(
      "Say which namespace the certificate is in, with --namespace. To see them all: kubectl get certificates --all-namespaces",
    );
  }

  if (!isKubernetesName(certificate)) {
    throw new Error(
      `"${certificate}" can't be the name of a Certificate. It's the name kubectl shows, such as methods-tls, not the hostname it's for.`,
    );
  }

  if (!isKubernetesName(namespace)) {
    throw new Error(`"${namespace}" can't be the name of a namespace.`);
  }

  let issueTimeout: number | undefined;

  if (options.wait !== undefined) {
    issueTimeout = Number(options.wait);

    if (!Number.isFinite(issueTimeout) || issueTimeout <= 0) {
      throw new Error(`--wait is a number of seconds, and "${options.wait}" isn't one.`);
    }
  }

  return { name: certificate, namespace, issueTimeout };
}

/**
 * Delete a certificate's unfinished requests and wait for it to be
 * issued.
 *
 * @param certificate the Certificate's name
 * @param configPath
 * @param options
 */
export async function reissueCertificate(
  certificate: string,
  configPath: string,
  options: ReissueCertificateOptions = {},
) {
  const { name, namespace, issueTimeout } = readReissueArguments(certificate, options);

  const config = new CloudConfig();
  await config.loadConfigFromFile(configPath);
  loadPlugins(config);

  // Every step runs once, from a server, so that's the only node that
  // has to be reached
  const server = config.getConfig().nodes.find((node: any) => isServerNode(node));

  if (server === undefined) {
    throw new Error("The configuration has no server node to ask the cluster through.");
  }

  const outcome = await executePipeline(config, {
    pipeline: REISSUE_CERTIFICATE_BUNDLE,
    nodes: [server.name],
    what: "reissued",
    heading: `\n${chalk.bold("Reissuing")} ${chalk.cyan(name)} in ${chalk.cyan(namespace)}`,
    dryRun: options.dryRun,
    timeout: options.timeout,
    verbose: options.verbose,
    showSummary: false,

    context: {
      certificate: { name, namespace },
      ...(issueTimeout !== undefined ? { issueTimeout } : {}),
    },
  });

  if (outcome.dryRun) {
    printPlan(outcome.plan, config);
    return;
  }

  if (outcome.summary.failures.length > 0) {
    throw new Error(
      `Reissuing ${name} ${describeStop(outcome.summary)}. What it was waiting on is above; nothing else in the cluster was touched.`,
    );
  }

  console.log(chalk.green.bold(`\n${name} is issued.\n`));
}
