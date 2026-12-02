/**
 * @file
 * The cluster's own Forgejo, from the installer's record of it.
 *
 * The forgejo package's record (`cc-package-forgejo` in
 * community-cloud) has a `forge` block saying where Forgejo is, inside
 * the cluster and out (installer/src/cli/commands/PackageRecord.ts).
 * Meteorologist reads it to offer the Forgejo capability at all, and
 * to reach Forgejo's API inside the cluster rather than through the
 * Gateway. Only the addresses are read: the administrator's Secret is
 * Cirrus's business.
 */
import { RECORD_KEY, RECORD_LABEL, RECORD_NAMESPACE } from "../office";
import type { KubeClient } from "../kube/client";
import type { ConfigMap } from "../kube/types";

export interface BuiltinForgejo {
  // Its public address, without a trailing slash
  url: string;
  // Where it's reached inside the cluster
  apiUrl: string;
  // Its container registry's host
  registry: string;
}

/**
 * The Forgejo in a package record, if it has one.
 *
 * @param configMap
 * @returns
 */
export function forgejoFromRecord(configMap: ConfigMap): BuiltinForgejo | undefined {
  const text = configMap.data?.[RECORD_KEY];
  if (text === undefined) return undefined;
  try {
    const raw = JSON.parse(text) as { forge?: Record<string, unknown> };
    const forge = raw.forge;
    if (
      forge?.kind !== "forgejo" ||
      typeof forge.url !== "string" ||
      typeof forge.apiUrl !== "string" ||
      typeof forge.registry !== "string"
    ) {
      return undefined;
    }
    return {
      url: forge.url.replace(/\/+$/, ""),
      apiUrl: forge.apiUrl.replace(/\/+$/, ""),
      registry: forge.registry,
    };
  } catch {
    return undefined;
  }
}

/**
 * The cluster's own Forgejo, or nothing when it has none, or the
 * records can't be read.
 *
 * @param kube
 * @returns
 */
export async function findBuiltinForgejo(
  kube: Pick<KubeClient, "listConfigMaps">,
): Promise<BuiltinForgejo | undefined> {
  try {
    const records = await kube.listConfigMaps(RECORD_NAMESPACE, RECORD_LABEL);
    for (const record of records) {
      const found = forgejoFromRecord(record);
      if (found !== undefined) return found;
    }
  } catch {
    // Someone who can't read the records doesn't see the capability
  }
  return undefined;
}
