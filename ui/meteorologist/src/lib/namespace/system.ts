/**
 * @file
 * Which namespaces are the cluster's own machinery rather than a
 * tenant's: Kubernetes' (kube-system and the rest), the operators'
 * (cnpg-system, cert-manager, cilium-secrets), and Community Cloud's
 * own infrastructure. They're left out of namespace lists and pickers,
 * where they're only in the way: nothing a person makes belongs in
 * one, and someone with access to them can still open each by name,
 * or show them on the Namespaces page.
 *
 * Nothing labels them consistently (Helm, kustomize and the installer
 * each label their own way, and a tenant's namespace can carry the
 * same labels as the installer's), so it's by name: kube-*, *-system,
 * and those below. Anything else can be marked with SYSTEM_LABEL.
 */
import type { Namespace } from "../kube/types";

/**
 * Marks a namespace as the cluster's own, for one the names below
 * don't catch.
 */
export const SYSTEM_LABEL = "community-cloud.technology/system";

// Kubernetes', the operators', and Community Cloud's infrastructure
// that doesn't fit kube-* or *-system
const SYSTEM_NAMES = new Set([
  "default",
  "cert-manager",
  "cilium-secrets",
  "external-dns",
  "nvidia-device-plugin",
  "amd-gpu-device-plugin",
  "community-cloud",
  "seaweedfs",
]);

/**
 * Whether a namespace is the cluster's own.
 *
 * @param namespace
 * @returns
 */
export function isSystemNamespace(namespace: Pick<Namespace, "metadata">): boolean {
  const { name, labels } = namespace.metadata;
  const marked = labels?.[SYSTEM_LABEL];
  if (marked === "true") return true;
  if (marked === "false") return false;
  return name.startsWith("kube-") || name.endsWith("-system") || SYSTEM_NAMES.has(name);
}

/**
 * The namespaces that aren't the cluster's own, keeping any of them
 * already chosen so a choice never vanishes from under someone.
 *
 * @param namespaces
 * @param keep a namespace to keep whatever it is, such as the one
 *   being shown or edited
 * @returns
 */
export function tenantNamespaces<T extends Pick<Namespace, "metadata">>(namespaces: T[], keep?: string): T[] {
  return namespaces.filter((namespace) => namespace.metadata.name === keep || !isSystemNamespace(namespace));
}
