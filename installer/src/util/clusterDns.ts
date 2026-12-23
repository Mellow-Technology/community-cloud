/**
 * @file
 * The cluster's DNS: a CoreDNS in every zone, each answering its own.
 *
 * K3s runs one CoreDNS pod, wherever it lands. In a cluster across
 * regions that's a long way from most pods, and every lookup pays the
 * distance: an application 200 ms from it took over 800 ms to resolve
 * an outside name, four round trips, because a pod tries the cluster's
 * three search suffixes before the name itself. An application that
 * gave an outside service 600 ms to answer could never reach it.
 *
 * So there's a CoreDNS for each zone the nodes are in, and a lookup is
 * answered by the one in the asker's zone. Three things make that
 * true, and it takes all of them:
 *
 * - as many replicas as zones, held to one a zone
 * - trafficDistribution on the kube-dns Service, which has Kubernetes
 *   mark each pod as being for its own zone
 * - Cilium following those marks (loadBalancer.serviceTopology in
 *   Cilium.values.yaml). On a test cluster with one of the two and not
 *   the other, lookups went to any pod; with both, every one stayed in
 *   its zone, and went to the others when its own pod was away.
 *
 * K3s puts its own manifest back whenever it changes, so none of this
 * can be done to K3s's CoreDNS and expected to stay. The installer
 * starts K3s with CoreDNS disabled and applies its own, in
 * k8s/networking/coredns. See ClusterDns.ts for how a cluster that has
 * K3s's is moved across without losing DNS on the way.
 *
 * A pod per node, each answering only its own node, was the other way
 * to do it. It's a little quicker still, but a node then has no DNS
 * whenever its own pod restarts, and it's a pod on every node for
 * what a pod in every zone already does.
 *
 * Zones rather than regions because that's what Kubernetes routes by.
 * A region with two zones gets two pods, which costs little.
 */
import CloudConfig from "./CloudConfig.ts";
import { NodeRole } from "./types.ts";

// Where CoreDNS and its Service live, and what they're called: K3s's
// names, which the kubelet's resolver address and everything that
// scrapes or selects "kube-dns" already expect
export const DNS_NAMESPACE = "kube-system";
export const DNS_DEPLOYMENT = "coredns";
export const DNS_SERVICE = "kube-dns";
export const DNS_POD_LABEL = "k8s-app=kube-dns";

// The ConfigMap the nodes' names and addresses are kept in, for the
// hosts plugin. The installer's own rather than a key in CoreDNS's
// ConfigMap, where K3s kept them, so that writing the list and
// applying the manifest never undo each other.
export const NODE_NAMES_CONFIGMAP = "coredns-nodes";
export const NODE_NAMES_KEY = "NodeHosts";

// K3s's own packaged component, as it names it for --disable and as
// the Addon it's tracked by
export const K3S_COMPONENT = "coredns";

// What K3s made for its CoreDNS, which the installer's manifest takes
// over under the same names
export const K3S_OBJECTS: string[][] = [
  ["-n", DNS_NAMESPACE, "deployment", DNS_DEPLOYMENT],
  ["-n", DNS_NAMESPACE, "service", DNS_SERVICE],
  ["-n", DNS_NAMESPACE, "configmap", "coredns"],
  ["-n", DNS_NAMESPACE, "serviceaccount", "coredns"],
  ["clusterrole", "system:coredns"],
  ["clusterrolebinding", "system:coredns"],
];

// The marks K3s finds its own objects by. One without them isn't
// K3s's to delete.
export const K3S_MARK_PREFIX = "objectset.rio.cattle.io/";

// The image K3s ran up to 1.36.6, from the mirror K3s itself pulls
// from, so a cluster moving over from one of those already has it on
// the node CoreDNS was on. K3s ships 1.15.0 from 1.36.7, which hasn't
// been tried here.
const DEFAULT_COREDNS_IMAGE = "rancher/mirrored-coredns-coredns:1.14.7";

// K3s's defaults, for a cluster whose extraServerArgs don't say
// otherwise: the tenth address of its default service range
const DEFAULT_DNS_ADDRESS = "10.43.0.10";
const DEFAULT_CLUSTER_DOMAIN = "cluster.local";

// "Same zone first, any other when it has none", by its name since
// Kubernetes 1.34. Before that it was PreferClose, which a cluster on
// an older K3s can be given as values.dnsTrafficDistribution.
const DEFAULT_TRAFFIC_DISTRIBUTION = "PreferSameZone";

/**
 * What the CoreDNS manifest is rendered with.
 */
export interface ClusterDnsValues {
  dnsReplicas: number;
  dnsZoneSpread: "DoNotSchedule" | "ScheduleAnyway";
  dnsMaxSurge: number;
  dnsMaxUnavailable: number;
  dnsTrafficDistribution: string;
  clusterDnsAddress: string;
  clusterDomain: string;
  corednsImage: string;
}

/**
 * The value of a flag among K3s's extra server arguments, written
 * either as --flag=value or as --flag value.
 *
 * @param config
 * @param flag without the dashes
 * @returns
 */
function serverArg(config: CloudConfig, flag: string): string | undefined {
  const k3s = config.getConfig().k3s;
  const args: unknown[] = Array.isArray(k3s?.extraServerArgs) ? k3s.extraServerArgs : [];
  const words = args.flatMap((arg) => (typeof arg === "string" ? arg.trim().split(/\s+/) : []));

  for (const [index, word] of words.entries()) {
    if (word.startsWith(`--${flag}=`)) {
      return word.slice(flag.length + 3);
    }
    if (word === `--${flag}`) {
      return words[index + 1];
    }
  }

  return undefined;
}

/**
 * The zones CoreDNS can run in: those with a node that takes ordinary
 * pods. A build node is tainted against everything but builds, so a
 * zone with nothing else in it has nowhere for CoreDNS to go, and a
 * replica counted for it would wait for ever.
 *
 * @param config
 * @returns sorted
 */
export function getDnsZones(config: CloudConfig): string[] {
  const { nodes } = config.getConfig();
  const zones = new Set<string>();

  for (const node of Array.isArray(nodes) ? nodes : []) {
    const roles: unknown[] = Array.isArray(node?.roles) ? node.roles : [];

    if (typeof node?.zone === "string" && node.zone !== "" && !roles.includes(NodeRole.Build)) {
      zones.add(node.zone);
    }
  }

  return [...zones].toSorted();
}

/**
 * The values the CoreDNS manifest needs, from the configuration.
 *
 * With zones, a replica for each and a rule that holds them one to a
 * zone. With none, one replica and a rule that only prefers: a node
 * without the zone label can't satisfy one that must hold.
 *
 * @param config
 * @returns
 */
export function getClusterDnsValues(config: CloudConfig): ClusterDnsValues {
  const zones = getDnsZones(config);
  const replicas = Math.max(zones.length, 1);

  return {
    dnsReplicas: replicas,
    dnsZoneSpread: zones.length > 0 ? "DoNotSchedule" : "ScheduleAnyway",

    // See the Deployment's strategy in CoreDNS.yaml for why these
    // swap over between one pod and several
    dnsMaxSurge: replicas === 1 ? 1 : 0,
    dnsMaxUnavailable: replicas === 1 ? 0 : 1,

    dnsTrafficDistribution: DEFAULT_TRAFFIC_DISTRIBUTION,
    clusterDnsAddress: serverArg(config, "cluster-dns") ?? DEFAULT_DNS_ADDRESS,
    clusterDomain: serverArg(config, "cluster-domain") ?? DEFAULT_CLUSTER_DOMAIN,
    corednsImage: DEFAULT_COREDNS_IMAGE,
  };
}
