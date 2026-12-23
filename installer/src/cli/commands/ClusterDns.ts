/**
 * @file
 * Run the cluster's DNS: CoreDNS in every zone, in place of K3s's one.
 *
 * Why, and what makes a lookup stay in its zone, is in
 * util/clusterDns.ts. This is the doing, in three parts.
 *
 * **Letting go of K3s's.** K3s is started with its CoreDNS disabled,
 * and a K3s that finds a component newly disabled deletes what it made
 * for it: the Deployment, the Service, the ConfigMap. On a running
 * cluster that's every pod without DNS until something puts it back.
 * K3s only deletes what carries its marks, though, so the marks are
 * taken off first, on the server, before the install that restarts
 * it. K3s then finds nothing of its own and deletes nothing, and
 * CoreDNS goes on answering, same pods and same address, until the
 * manifest here is applied over it. Tried on a three-node K3s both
 * ways: without this the three objects were gone within a minute of
 * the restart, and with it they were untouched.
 *
 * If the server can't be asked (K3s is stopped, say) there's nothing
 * to take the marks off, and the restart deletes K3s's CoreDNS after
 * all. The cluster-dns bundle then makes the installer's from nothing,
 * a few steps later in an install, and DNS is away for that long.
 *
 * **The nodes' names.** K3s kept a list of every node's name and
 * address for CoreDNS to answer with, and stops once its CoreDNS is
 * disabled. The list is written here instead, from the nodes the
 * cluster has, whenever this bundle runs and whenever a node is added
 * or removed.
 *
 * **Applying it.** Before Cilium in an install, as K3s's own was there
 * before any network: Hubble's relay finds its peers by name, so
 * Cilium doesn't report itself healthy on a cluster with no DNS. The
 * pods start once the network does. That's why the waiting and
 * checking here ask whether any node is Ready first, and say so rather
 * than fail when none is.
 *
 * Requires:
 * - a node with a type of "server" in the configuration
 * - the nodes labelled with their zones, which the nodeLabels bundle
 *   does
 */
import { CommandPurpose, CommandScope, CommandSpec, CommandTarget, OutputType } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import {
  DNS_DEPLOYMENT,
  DNS_NAMESPACE,
  DNS_POD_LABEL,
  DNS_SERVICE,
  K3S_COMPONENT,
  K3S_MARK_PREFIX,
  K3S_OBJECTS,
  NODE_NAMES_CONFIGMAP,
  NODE_NAMES_KEY,
  getDnsZones,
  type ClusterDnsValues,
} from "../../util/clusterDns.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { ZONE_LABEL } from "../../util/placement.ts";
import { getWaitSeconds, quoteForShell } from "../../util/shell.ts";
import { buildTemplateValues, renderInstallerFile } from "../../util/template.ts";
import { K3SInstallationType } from "../../util/types.ts";

// The manifest, in k8s/
const MANIFEST = "embed://networking/coredns/CoreDNS.yaml";

// How long a rollout gets. A pod is replaced one at a time, each
// pulling an image it usually already has, and the liveness probe
// waits a minute before its first ask.
const ROLLOUT_SECONDS = 300;

// K3s's record of a packaged component. While there's one for CoreDNS,
// K3s is applying its own manifest and would undo this one.
const K3S_ADDON = `kubectl -n ${DNS_NAMESPACE} get addons.k3s.cattle.io ${K3S_COMPONENT}`;

// Whether any node is Ready, which is to say whether there's a network
// for a pod to start on
const SOME_NODE_READY = `kubectl get nodes --no-headers 2>/dev/null | awk '$2 ~ /^Ready/ { found = 1 } END { exit !found }'`;

/**
 * A label key as kubectl's JSONPath wants it.
 *
 * @param key
 * @returns
 */
function jsonPathKey(key: string): string {
  return key.replace(/\./g, "\\.");
}

/**
 * Take K3s's marks off what it made for CoreDNS, so that disabling its
 * CoreDNS doesn't delete them. For the K3s bundle, on a server, before
 * the install that restarts K3s.
 */
export const ReleaseK3sCoreDnsCommands: CommandSpec[] = [
  {
    name: "release-k3s-coredns",
    description: "Keep K3s's CoreDNS running when K3s stops managing it",
    scope: CommandScope.EachServer,
    skipWhen: (_config: CloudConfig, context: any) => context?.node?.type !== K3SInstallationType.Server,
    env: buildKubeEnv,
    command: [
      // A machine K3s has never been on, or one where it isn't up
      `[ -n "$cc_kubectl" ] && kubectl get --raw /readyz > /dev/null 2>&1 || { echo "K3s isn't answering here, so there's no CoreDNS of its to keep"; exit 0; }`,
      `${K3S_ADDON} > /dev/null 2>&1 || { echo "K3s isn't managing CoreDNS here"; exit 0; }`,

      // The keys of one kind (annotations or labels) that are K3s's
      // marks, each with the trailing dash that removes it
      "marks() {",
      '  kind="$1"; shift',
      `  kubectl get "$@" -o go-template="{{range \\$key, \\$value := .metadata.$kind}}{{\\$key}}{{\\"\\\\n\\"}}{{end}}" | grep '^${K3S_MARK_PREFIX}' | sed 's/$/-/' | tr '\\n' ' '`,
      "}",
      "release() {",
      '  kubectl get "$@" > /dev/null 2>&1 || return 0',
      '  keys=$(marks annotations "$@")',
      '  [ -z "$keys" ] || kubectl annotate "$@" $keys > /dev/null || return 1',
      '  keys=$(marks labels "$@")',
      '  [ -z "$keys" ] || kubectl label "$@" $keys > /dev/null || return 1',
      "}",

      // Any one left marked is one K3s would delete, so a failure here
      // stops the install before it restarts K3s
      ...K3S_OBJECTS.map(
        (object) =>
          `release ${object.map(quoteForShell).join(" ")} || { echo "Couldn't take K3s's marks off ${object.slice(-2).join(" ")}, and K3s would delete it when its CoreDNS is disabled" >&2; exit 1; }`,
      ),
      'echo "K3s\'s CoreDNS is released: disabling it in K3s leaves it running"',
    ],
    output: OutputType.Raw,
  },
];

/**
 * Write every node's name and address where CoreDNS reads them.
 *
 * The whole list each time, from the nodes the cluster has, so a node
 * that's gone drops out and one that's joined appears. A node with two
 * addresses, on a dual-stack cluster, gets a line for each.
 */
export const NodeNamesCommands: CommandSpec[] = [
  {
    name: "write-node-names",
    description: "List every node's name and address for CoreDNS to answer with",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: [
      `names=$(kubectl get nodes -o jsonpath='{range .items[*]}{range .status.addresses[?(@.type=="InternalIP")]}{.address}{" "}{end}{.metadata.name}{"\\n"}{end}' | awk 'NF > 1 { for (i = 1; i < NF; i++) print $i, $NF }' | sort -k2)`,
      '[ -n "$names" ] || { echo "The cluster reported no nodes with an address, so there are no names to list" >&2; exit 1; }',
      `printf '%s\\n' "$names" | kubectl -n ${DNS_NAMESPACE} create configmap ${NODE_NAMES_CONFIGMAP} --from-file=${NODE_NAMES_KEY}=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - > /dev/null || { echo "Couldn't write the nodes' names to ${NODE_NAMES_CONFIGMAP}" >&2; exit 1; }`,
      `echo "$(printf '%s\\n' "$names" | wc -l | tr -d ' ') node names listed for CoreDNS"`,
    ],
    output: OutputType.Raw,
  },
];

export const ClusterDnsCommands: CommandSpec[] = [
  /**
   * Don't apply over a CoreDNS K3s is still managing: K3s would put
   * its own back the next time its manifest changed, an upgrade say,
   * and the two would take turns.
   */
  {
    name: "check-coredns-is-released",
    description: "Check K3s has stopped managing CoreDNS",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: `if ${K3S_ADDON} > /dev/null 2>&1; then echo "K3s is still managing CoreDNS on this cluster, and would undo what's applied here. Run the k3s bundle on the server first, which disables K3s's and keeps it running, then this again." >&2; exit 1; fi`,
    output: OutputType.Raw,
  },

  ...NodeNamesCommands,

  {
    name: "apply-coredns",
    description: "Apply CoreDNS, with a replica for each zone",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: `kubectl apply -f - || { echo "Couldn't apply CoreDNS" >&2; exit 1; }`,
    stdin: (config: CloudConfig) => renderInstallerFile(config, MANIFEST),
    output: OutputType.Raw,
  },

  {
    name: "wait-for-coredns",
    purpose: CommandPurpose.Settle,
    description: "Wait for CoreDNS to be running in every zone",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const seconds = getWaitSeconds(context, ROLLOUT_SECONDS);

      return [
        `${SOME_NODE_READY} || { echo "No node is Ready yet, so CoreDNS starts when the network does"; exit 0; }`,
        seconds > 0
          ? `kubectl -n ${DNS_NAMESPACE} rollout status deployment/${DNS_DEPLOYMENT} --timeout=${seconds}s`
          : "true",
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Check the cluster's DNS is what the configuration asks for: the
   * installer's own, a pod ready in each zone, lookups kept to their
   * zone, and every node's name listed.
   *
   * What's set is checked always. What's running is checked only once
   * a node is Ready, since in an install this comes before the network.
   */
  {
    name: "verify-cluster-dns",
    purpose: CommandPurpose.Verify,
    description: "Verify CoreDNS runs in every zone and lookups stay in theirs",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (config: CloudConfig) => {
      // As the manifest was rendered, so with whatever the
      // configuration's values say in place of the defaults
      const { dnsReplicas, dnsTrafficDistribution } = buildTemplateValues(config).Values as ClusterDnsValues;
      const zones = getDnsZones(config);
      const zone = jsonPathKey(ZONE_LABEL);

      return [
        // Everything wrong is said on one line, since a failure's
        // explanation is its first line
        "failed=''",
        'say() { failed="${failed:+$failed }$1"; }',

        `if ${K3S_ADDON} > /dev/null 2>&1; then say "K3s is still managing CoreDNS, one pod wherever it landed: run the k3s bundle on the server, then the cluster-dns bundle."; fi`,

        `if ! kubectl -n ${DNS_NAMESPACE} get deployment ${DNS_DEPLOYMENT} > /dev/null 2>&1; then echo "There's no CoreDNS, so nothing in the cluster can look anything up: run the cluster-dns bundle." >&2; exit 1; fi`,

        `replicas=$(kubectl -n ${DNS_NAMESPACE} get deployment ${DNS_DEPLOYMENT} -o jsonpath='{.spec.replicas}')`,
        `[ "$replicas" = "${dnsReplicas}" ] || say "CoreDNS is set to $replicas replicas, where the configuration's zones want ${dnsReplicas}: run the cluster-dns bundle."`,

        `distribution=$(kubectl -n ${DNS_NAMESPACE} get service ${DNS_SERVICE} -o jsonpath='{.spec.trafficDistribution}')`,
        `[ "$distribution" = ${quoteForShell(dnsTrafficDistribution)} ] || say "The ${DNS_SERVICE} Service doesn't keep lookups in their zone (trafficDistribution is \\"$distribution\\"): run the cluster-dns bundle."`,

        `if ! ${SOME_NODE_READY}; then`,
        '  [ -z "$failed" ] || { echo "$failed" >&2; exit 1; }',
        '  echo "CoreDNS is applied. No node is Ready yet, so it starts when the network does."',
        "  exit 0",
        "fi",

        `ready=$(kubectl -n ${DNS_NAMESPACE} get deployment ${DNS_DEPLOYMENT} -o jsonpath='{.status.readyReplicas}')`,
        `[ "\${ready:-0}" = "${dnsReplicas}" ] || say "\${ready:-0} of ${dnsReplicas} CoreDNS pods are ready."`,

        // Each zone should have a ready pod of its own. Every node's
        // zone once, then where the ready pods are.
        `zones=$(kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.metadata.labels.${zone}}{"\\n"}{end}')`,
        `on=$(kubectl -n ${DNS_NAMESPACE} get pods -l ${DNS_POD_LABEL} -o jsonpath='{range .items[*]}{.spec.nodeName}{" "}{.status.conditions[?(@.type=="Ready")].status}{"\\n"}{end}' | awk '$2 == "True" { print $1 }')`,
        `covered=$(printf '%s\\n' "$on" | while read -r node; do [ -z "$node" ] || printf '%s\\n' "$zones" | awk -v n="$node" '$1 == n { print $2 }'; done | sort -u)`,
        ...zones.map(
          (name) =>
            `printf '%s\\n' "$covered" | grep -qxF ${quoteForShell(name)} || say "No CoreDNS is ready in ${name}, so lookups there go to another zone."`,
        ),

        // A node the list doesn't have can't be found by name
        `listed=$(kubectl -n ${DNS_NAMESPACE} get configmap ${NODE_NAMES_CONFIGMAP} -o jsonpath='{.data.${NODE_NAMES_KEY}}' 2>/dev/null | awk '{ print $2 }' | sort -u)`,
        `unlisted=$(printf '%s\\n' "$zones" | awk 'NF { print $1 }' | while read -r node; do printf '%s\\n' "$listed" | grep -qxF "$node" || printf '%s ' "$node"; done)`,
        '[ -z "$unlisted" ] || say "CoreDNS has no name for ${unlisted% }: run the node-names bundle."',

        '[ -z "$failed" ] || { echo "$failed" >&2; exit 1; }',
        `echo "CoreDNS: $ready ready, in $(printf '%s\\n' "$covered" | awk 'NF' | wc -l | tr -d ' ') zone(s), lookups kept to their zone"`,
      ];
    },
    output: OutputType.Raw,
  },
];
