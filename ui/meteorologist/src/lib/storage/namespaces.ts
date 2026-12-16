/**
 * @file
 * Which namespaces Storage is about.
 *
 * Those an administrator has turned Buckets on for, and no others.
 * SeaweedFS's own namespace has buckets too, for the cluster's services,
 * and a namespace that had Buckets turned off keeps what it made; neither
 * is somewhere buckets are offered, so listing them there only
 * misleads.
 *
 * The capability isn't enough by itself. Kubernetes's "edit" and "view"
 * say nothing about SeaweedFS's kinds, so someone can have a namespace
 * and not its buckets.
 */
import { getCapability, hasCapability } from "../capabilities";
import type { KubeClient } from "../kube/client";
import type { Namespace } from "../kube/types";
import { namespacesAllowing } from "../namespace/access";
import { BUCKET_GROUP, BUCKET_PLURAL } from "./types";

/**
 * The namespaces with Buckets on whose buckets the person may list.
 *
 * @param kube
 * @param namespaces the ones they can see
 * @returns
 */
export async function storageNamespaces(kube: Pick<KubeClient, "canI">, namespaces: Namespace[]): Promise<Namespace[]> {
  const offered = namespaces.filter((ns) => hasCapability(ns.metadata.labels, getCapability("buckets")));
  if (offered.length === 0) return [];
  const readable = await namespacesAllowing(
    kube,
    { verb: "list", resource: BUCKET_PLURAL, group: BUCKET_GROUP },
    offered.map((ns) => ns.metadata.name),
  );
  return offered.filter((ns) => readable.has(ns.metadata.name));
}
