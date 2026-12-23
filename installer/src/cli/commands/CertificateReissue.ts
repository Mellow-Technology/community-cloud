/**
 * @file
 * Have cert-manager start a certificate again.
 *
 * A certificate is asked for the moment its ListenerSet exists, which
 * is usually before the hostname's DNS record does. Before it asks
 * Let's Encrypt for anything, cert-manager fetches the HTTP-01
 * challenge URL itself, and that first lookup is told the name doesn't
 * exist. Resolvers remember a "no" for as long as the zone says to,
 * half an hour on some providers, so the challenge sits on "no such
 * host" long after the record is there. Nothing has failed, since
 * Let's Encrypt was never asked, but nothing is moving either, and the
 * challenge only looks again on a timer that gets slower each time.
 *
 * What moves it is deleting the CertificateRequest the certificate is
 * waiting on. cert-manager owns the Order and the Challenges through
 * it, so they go too, and because the Certificate still wants issuing
 * it makes a new request straight away, which looks the name up
 * afresh. That is what these commands do, for one certificate, with
 * what was stuck printed first so there's a record of why.
 *
 * It was weighed against two other things. "cmctl renew" marks a
 * Certificate as wanting issuing, which one that is mid-issue already
 * is: it is the tool for one that's issued and wanted again.
 * Deleting the Certificate itself works and takes its Secret's owner
 * with it, which for a certificate something is serving is a worse
 * thing to do than the problem.
 *
 * Solving with DNS-01 would end the problem, not get past it; see
 * k8s/certs/CertManager.values.yaml. Until then, this.
 *
 * A certificate that is Ready is left alone. Nothing about it is
 * stuck, and deleting the requests behind a working certificate would
 * achieve nothing.
 */
import {
  CommandPurpose,
  CommandScope,
  CommandSpec,
  CommandTarget,
  OutputType,
} from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { quoteForShell } from "../../util/shell.ts";

// How long to give a certificate to be issued once its request has
// been made again. An HTTP-01 challenge that finds its record takes
// well under a minute; five allows for a slow solver pod and for
// Let's Encrypt taking its time, and is short enough that one still
// stuck is reported while somebody is watching.
const ISSUE_TIMEOUT_SECONDS = 300;

// How long to give cert-manager to make the new request. It does so
// within a second or two of the old one going; a minute is for a
// controller that's busy or just restarted.
const NEW_REQUEST_TIMEOUT_SECONDS = 60;

// What Kubernetes takes as the name of a namespace or a Certificate.
// Checked before either is put anywhere near a shell.
const KUBERNETES_NAME = /^[a-z0-9]([-.a-z0-9]{0,251}[a-z0-9])?$/;

// The annotation cert-manager puts on a CertificateRequest saying
// which Certificate it's for, with the dots escaped as a kubectl
// jsonpath wants them
const CERTIFICATE_NAME_ANNOTATION = "cert-manager\\.io/certificate-name";

/**
 * Which certificate a run is about.
 *
 * - name: the Certificate
 * - namespace: where it is
 */
export interface CertificateTarget {
  name: string;
  namespace: string;
}

/**
 * Whether something can be the name of a namespace or a Certificate.
 *
 * @param name
 * @returns
 */
export function isKubernetesName(name: string): boolean {
  return KUBERNETES_NAME.test(name);
}

/**
 * The certificate this run was asked about.
 *
 * It comes from the command line, by way of the context, since a
 * bundle's commands are otherwise a function of the configuration
 * alone. Run as a plain bundle there is nothing to say which
 * certificate is meant, and guessing at one to delete requests for
 * would be worse than stopping.
 *
 * @param context
 * @returns
 */
function getTarget(context: any): CertificateTarget {
  const target = context?.certificate;

  if (
    target === undefined ||
    typeof target.name !== "string" ||
    typeof target.namespace !== "string" ||
    !isKubernetesName(target.name) ||
    !isKubernetesName(target.namespace)
  ) {
    throw new Error(
      'This needs to be told which certificate, which the "reissue-certificate" command does: reissue-certificate <certificate> <configuration> --namespace <namespace>.',
    );
  }

  return target;
}

/**
 * How long to wait for the certificate, which a runner can change.
 *
 * @param context
 * @returns
 */
function getIssueTimeout(context: any): number {
  const given = Number(context?.issueTimeout);

  return Number.isFinite(given) && given > 0 ? Math.floor(given) : ISSUE_TIMEOUT_SECONDS;
}

/**
 * The shell that sets "ready" to the certificate's Ready condition:
 * True, False, or nothing when it has none yet.
 *
 * @param target
 * @returns
 */
function readReady({ name, namespace }: CertificateTarget): string {
  return `ready=$(kubectl get certificate ${quoteForShell(name)} -n ${quoteForShell(namespace)} -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)`;
}

/**
 * The shell that sets "requests" to the certificate's requests that
 * haven't been issued, one name to a line.
 *
 * Told apart by the annotation naming the Certificate, read out
 * beside each request and matched here: kubectl's jsonpath filters
 * don't reliably take a key with a slash in it. The ones already
 * issued are left out, since they're the history of a certificate
 * that worked and nothing is waiting on them.
 *
 * @param target
 * @returns
 */
function readPendingRequests({ name, namespace }: CertificateTarget): string {
  const template = `{range .items[*]}{.metadata.name}{"|"}{.metadata.annotations.${CERTIFICATE_NAME_ANNOTATION}}{"|"}{.status.conditions[?(@.type=="Ready")].status}{"\\n"}{end}`;

  return `requests=$(kubectl get certificaterequests.cert-manager.io -n ${quoteForShell(namespace)} -o jsonpath=${quoteForShell(template)} 2>/dev/null | awk -F'|' -v certificate=${quoteForShell(name)} '$2 == certificate && $3 != "True" { print $1 }')`;
}

/**
 * The shell that prints, for each request in "requests", what the
 * request says of itself and then its challenges, with where each has
 * got to and why.
 *
 * A challenge is named for its order, which is named for its request,
 * so the request's name is how its challenges are found. A request
 * with no challenges is one that hasn't got as far as Let's Encrypt,
 * or whose issuer isn't an ACME one, and then what the request says is
 * all there is.
 *
 * @param namespace
 * @param redirect put after each line that prints, for sending it all
 *   to stderr
 * @returns
 */
function printProgress(namespace: string, redirect = ""): string[] {
  const quoted = quoteForShell(namespace);
  const challenges =
    '{range .items[*]}{.metadata.name}{"|"}{.spec.dnsName}{"|"}{.status.state}{"|"}{.status.reason}{"\\n"}{end}';
  const said = '{.status.conditions[?(@.type=="Ready")].message}';

  return [
    `challenges=$(kubectl get challenges.acme.cert-manager.io -n ${quoted} -o jsonpath=${quoteForShell(challenges)} 2>/dev/null || true)`,
    "for request in $requests; do",
    `  said=$(kubectl get certificaterequests.cert-manager.io "$request" -n ${quoted} -o jsonpath=${quoteForShell(said)} 2>/dev/null || true)`,
    `  echo "  $request: \${said:-nothing said yet}"${redirect}`,
    `  printf '%s\\n' "$challenges" | awk -F'|' -v request="$request" 'index($1, request "-") == 1 { printf "    %s: %s%s\\n", $2, ($3 == "" ? "not started" : $3), ($4 == "" ? "" : " (" $4 ")") }'${redirect}`,
    "done",
  ];
}

export const CertificateReissueCommands: CommandSpec[] = [
  /**
   * Is there such a certificate?
   *
   * Asked first and on its own so that a mistyped name is answered
   * with the names that are there, and before anything is deleted.
   */
  {
    name: "check-certificate",
    purpose: CommandPurpose.Require,
    description: "Check the certificate exists",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const target = getTarget(context);
      const name = quoteForShell(target.name);
      const namespace = quoteForShell(target.namespace);

      return [
        `kubectl get certificate ${name} -n ${namespace} > /dev/null 2>&1 && { echo "Found the certificate ${target.name} in ${target.namespace}"; exit 0; }`,
        `others=$(kubectl get certificates.cert-manager.io -n ${namespace} -o jsonpath='{range .items[*]}{.metadata.name}{" "}{end}' 2>/dev/null)`,
        `if [ -n "$others" ]; then echo "There's no certificate called ${target.name} in ${target.namespace}. The ones there are: $others" >&2; else echo "There's no certificate called ${target.name} in ${target.namespace}, or any other." >&2; fi`,
        "exit 1",
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * What is it waiting on?
   *
   * Printed before anything goes, because the challenges are deleted
   * with their request and the reason they were stuck goes with them.
   */
  {
    name: "show-certificate-progress",
    purpose: CommandPurpose.Inspect,
    description: "Say where the certificate has got to",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const target = getTarget(context);

      return [
        readReady(target),
        `if [ "$ready" = True ]; then echo "${target.name} is issued and ready."; exit 0; fi`,
        readPendingRequests(target),
        `if [ -z "$requests" ]; then echo "${target.name} isn't ready, and has no request in progress."; exit 0; fi`,
        `echo "${target.name} isn't ready. Waiting on:"`,
        ...printProgress(target.namespace),
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Start it again.
   */
  {
    name: "delete-certificate-requests",
    description: "Delete the certificate's unfinished requests, so cert-manager makes a new one",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const target = getTarget(context);
      const namespace = quoteForShell(target.namespace);

      return [
        readReady(target),
        `if [ "$ready" = True ]; then echo "${target.name} is issued and ready, so there's nothing to start again. Left alone."; exit 0; fi`,
        readPendingRequests(target),
        `if [ -z "$requests" ]; then echo "${target.name} has no request in progress to delete. cert-manager makes one when it next tries."; exit 0; fi`,
        "for request in $requests; do",

        // Waited for, so that the request the next step finds is the
        // new one and not this one on its way out
        `  kubectl delete certificaterequests.cert-manager.io "$request" -n ${namespace} --wait=true --timeout=60s || { echo "Couldn't delete the request $request." >&2; exit 1; }`,
        "done",
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Did cert-manager take it up again?
   *
   * It does when the Certificate is still marked as issuing, which one
   * stuck on a challenge is. One that failed outright some time ago is
   * waiting out cert-manager's own delay before it tries again, and
   * deleting its request doesn't shorten that. Said here, since
   * waiting five minutes for a certificate nobody has asked for would
   * say it worse.
   */
  {
    name: "wait-for-new-certificate-request",
    purpose: CommandPurpose.Settle,
    description: "Wait for cert-manager to ask for the certificate again",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const target = getTarget(context);

      return [
        `end=$(( $(date +%s) + ${NEW_REQUEST_TIMEOUT_SECONDS} ))`,
        "while :; do",
        `  ${readReady(target)}`,
        '  if [ "$ready" = True ]; then exit 0; fi',
        `  ${readPendingRequests(target)}`,
        '  if [ -n "$requests" ]; then echo "cert-manager has asked again: $requests"; exit 0; fi',
        '  if [ "$(date +%s)" -ge "$end" ]; then break; fi',
        "  sleep 2",
        "done",
        `echo "cert-manager hasn't made a new request for ${target.name} in ${NEW_REQUEST_TIMEOUT_SECONDS}s. A certificate that failed outright is held back for a while before it's tried again; \\"cmctl renew ${target.name} -n ${target.namespace}\\" asks for it now. Check cert-manager itself is running: kubectl get pods -n cert-manager" >&2`,
        "exit 1",
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * And did it work?
   */
  {
    name: "wait-for-certificate",
    purpose: CommandPurpose.Settle,
    description: "Wait for the certificate to be issued",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const target = getTarget(context);
      const name = quoteForShell(target.name);
      const namespace = quoteForShell(target.namespace);
      const seconds = getIssueTimeout(context);

      return [
        `kubectl wait --for=condition=Ready certificate/${name} -n ${namespace} --timeout=${seconds}s > /dev/null 2>&1 && { echo "${target.name} is issued and ready."; exit 0; }`,
        readPendingRequests(target),
        `echo "${target.name} still isn't ready after ${seconds}s. Waiting on:" >&2`,
        ...printProgress(target.namespace, " >&2"),

        // The likely one, and the one that looks most like nothing
        // having changed
        `echo "If that says \\"no such host\\", the name isn't being found yet: check its DNS record exists (dig +short <hostname> @1.1.1.1). A resolver that was asked before the record existed goes on saying no for as long as the zone tells it to, often half an hour, and this can be run again once that has passed." >&2`,
        "exit 1",
      ];
    },
    output: OutputType.Raw,
  },
];
