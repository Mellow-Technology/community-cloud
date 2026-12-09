/**
 * @file
 * The cluster's own address ranges: where pods and Services get their
 * addresses.
 *
 * K3s is started with them (K3s.ts), Cilium hands pod addresses out of
 * the first (clusterPoolIPv4PodCIDRList in the Cilium values), and the
 * Nebula mesh must never carry them as underlay addresses
 * (NebulaNetwork.ts's cluster tag). Kept here so those can't disagree.
 */
import CloudConfig from "./CloudConfig.ts";

// The pod CIDR. Cilium hands out pod IPs from its own pool, so this
// wants to agree with clusterPoolIPv4PodCIDRList in the Cilium values.
export const DEFAULT_CLUSTER_CIDR = "10.42.0.0/16";

// K3s's default for Services, which the installer doesn't change
export const SERVICE_CIDR = "10.43.0.0/16";

/**
 * The pod CIDR this cluster uses: k3s.clusterCidr, or the default.
 *
 * @param config
 * @returns
 */
export function getClusterCidr(config: CloudConfig): string {
  const { k3s } = config.getConfig();
  const configured = k3s !== undefined && k3s !== null ? k3s.clusterCidr : undefined;
  return typeof configured === "string" && configured !== "" ? configured : DEFAULT_CLUSTER_CIDR;
}
