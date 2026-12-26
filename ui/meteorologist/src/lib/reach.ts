/**
 * @file
 * What the person asking can reach, worked out once for a request.
 *
 * The header and the page under it both need to know, and for someone
 * without the whole cluster it takes a request for each namespace there
 * is (lib/namespace/access.ts). React's cache has them share one
 * answer. It lasts for the request and is never shared between people.
 */
import { cache } from "react";
import "server-only";

import { getKube, getViewer } from "./kube";
import { settle } from "./kube/client";
import { isClusterAdmin, reachableNamespaces } from "./namespace/access";
import type { Reach } from "./navigation";
import { managedOrganizations } from "./organizations/agents";
import { storageNamespaces } from "./storage/namespaces";

/**
 * The namespaces the person can see, or why they couldn't be read.
 *
 * @returns
 */
export const getNamespaces = cache(async () => {
  const kube = await getKube();
  return settle(() => reachableNamespaces(kube));
});

/**
 * Those whose buckets and S3 users they can see.
 *
 * @returns
 */
export const getStorageNamespaces = cache(async () => {
  const [kube, namespaces] = await Promise.all([getKube(), getNamespaces()]);
  return namespaces.ok ? storageNamespaces(kube, namespaces.value) : [];
});

/**
 * Whether they're a cluster admin.
 *
 * @returns
 */
export const getIsAdmin = cache(async () => isClusterAdmin(await getKube()));

/**
 * What the header's links depend on.
 *
 * @returns
 */
export async function getReach(): Promise<Reach> {
  const [admin, storage, viewer] = await Promise.all([getIsAdmin(), getStorageNamespaces(), getViewer()]);
  return { admin, storage: storage.length > 0, agents: managedOrganizations(viewer?.groups ?? []).length > 0 };
}
