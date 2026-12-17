/**
 * @file
 * An organization as its pages describe it: how it's doing, how much of
 * its limits is used, and what deleting it takes away.
 *
 * All of it is from what Cirrus reports in the status
 * (operators/cirrus/src/organizations/controller.rs).
 */
import type { BadgeState } from "@/components/HealthBadge";
import { formatBytes, parseQuantity } from "../quantity";
import type { Limits, MemberState, NamespaceState, Organization, OrganizationPlan } from "./types";

// Worst first, for sorting
export const ORGANIZATION_STATES = ["Problem", "Deleting", "Waiting", "Ready"] as const;

/**
 * What it's called: its title, or its name.
 *
 * @param resource an Organization or an OrganizationPlan
 * @returns
 */
export function titleOf(resource: Pick<Organization | OrganizationPlan, "metadata" | "spec">): string {
  return resource.spec.title?.trim() || resource.metadata.name;
}

/**
 * @param name
 * @returns
 */
export function organizationHref(name: string): string {
  return `/organizations/${encodeURIComponent(name)}`;
}

/**
 * Whether Cirrus has yet to look at the organization as it now is.
 *
 * @param organization
 * @returns
 */
export function isUnsettled({ metadata, status }: Organization): boolean {
  return metadata.deletionTimestamp !== undefined || (status?.observedGeneration ?? 0) < (metadata.generation ?? 1);
}

/**
 * How it's doing. Being over its limits counts as a problem: Cirrus
 * says that apart from Ready, since everything asked for is in place.
 *
 * @param organization
 * @returns
 */
export function organizationHealth(organization: Organization): BadgeState {
  const conditions = organization.status?.conditions ?? [];
  const ready = conditions.find((each) => each.type === "Ready");
  if (organization.metadata.deletionTimestamp !== undefined) {
    return {
      state: "Deleting",
      tone: "warning",
      label: "Being deleted",
      message: ready?.reason === "AuthentikUnavailable" ? ready.message : undefined,
    };
  }
  if (isUnsettled(organization) || ready === undefined) {
    return { state: "Waiting", tone: "primary", label: "Waiting for Cirrus" };
  }
  if (ready.status !== "True") {
    return { state: "Problem", tone: "danger", label: "Needs attention", message: ready.message || ready.reason };
  }
  const within = conditions.find((each) => each.type === "WithinLimits");
  if (within?.status === "False") {
    return { state: "Problem", tone: "warning", label: "Over its limits", message: within.message || undefined };
  }
  return { state: "Ready", tone: "success", label: "Ready" };
}

export interface LimitUse {
  key: string;
  label: string;
  used: string;
  limit: string;
  // 0 to 1, and nothing for a limit of none
  fraction?: number;
}

// What each limit is called, in the order they're shown, by the name a
// ResourceQuota has for it (pool.rs)
const LIMIT_KEYS: { key: string; label: string; format: (value: number) => string }[] = [
  { key: "requests.cpu", label: "CPU", format: (value) => `${Number(value.toFixed(2))}` },
  { key: "limits.memory", label: "Memory", format: formatBytes },
  { key: "requests.storage", label: "Storage", format: formatBytes },
  { key: "requests.nvidia.com/gpu", label: "NVIDIA GPUs", format: String },
  { key: "requests.amd.com/gpu", label: "AMD GPUs", format: String },
];

/**
 * How much of each limit in force its namespaces use together. A GPU
 * limit of none, which every organization has unless given some, is
 * left out unless something is using one.
 *
 * @param organization
 * @returns
 */
export function limitUse({ status }: Organization): LimitUse[] {
  return LIMIT_KEYS.flatMap(({ key, label, format }) => {
    const limit = parseQuantity(status?.limits?.[key]);
    const used = parseQuantity(status?.used?.[key]) ?? 0;
    if (limit === undefined || (limit === 0 && used === 0 && key.endsWith("/gpu"))) return [];
    return [
      {
        key,
        label,
        used: format(used),
        limit: format(limit),
        fraction: limit > 0 ? Math.min(1, used / limit) : undefined,
      },
    ];
  });
}

/**
 * Limits as a line: "4 CPUs, 8Gi memory, no storage limit".
 *
 * @param limits
 * @returns
 */
export function describeLimits(limits: Limits): string {
  return [
    limits.cpu ? `${limits.cpu} CPU` : "no CPU limit",
    limits.memory ? `${limits.memory} memory` : "no memory limit",
    limits.storage ? `${limits.storage} storage` : "no storage limit",
    ...(limits.nvidiaGpu ? [`${limits.nvidiaGpu} NVIDIA GPU`] : []),
    ...(limits.amdGpu ? [`${limits.amdGpu} AMD GPU`] : []),
  ].join(", ");
}

export const MEMBER_BADGES: Record<MemberState, Omit<BadgeState, "state">> = {
  Joined: { tone: "success", label: "Joined" },
  Invited: { tone: "primary", label: "Invited" },
  Unsent: { tone: "warning", label: "Invitation not sent" },
  Lapsed: { tone: "warning", label: "Invitation lapsed" },
  Gone: { tone: "warning", label: "Account gone" },
  Refused: { tone: "danger", label: "Refused" },
};

export const NAMESPACE_BADGES: Record<NamespaceState, Omit<BadgeState, "state">> = {
  Ready: { tone: "success", label: "Ready" },
  Refused: { tone: "danger", label: "Refused" },
  Terminating: { tone: "warning", label: "Being deleted" },
  Detached: { tone: "neutral", label: "Off the list" },
};

/**
 * What deleting an organization takes away and leaves
 * (controller.rs, cleanup).
 *
 * @param organization
 * @returns
 */
export function organizationDeletion({ spec, status }: Organization): { removed: string[]; kept: string[] } {
  const namespaces = (status?.namespaces ?? [])
    .filter(({ state }) => state === "Ready" || state === "Detached")
    .map(({ name }) => name);
  return {
    removed: [
      "Its people's access to its namespaces, at once.",
      "Its groups in Authentik, and any invitations not used yet.",
    ],
    kept: [
      ...(namespaces.length > 0
        ? [
            `${namespaces.join(", ")}: still running, with ${namespaces.length === 1 ? "its" : "their"} data and limits.`,
          ]
        : []),
      ...(spec.members?.length ? ["Its people's Authentik accounts."] : []),
    ],
  };
}
