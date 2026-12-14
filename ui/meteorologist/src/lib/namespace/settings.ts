/**
 * @file
 * A namespace's settings, as a form, and the resources they become.
 *
 * Three things are set for a namespace as a whole, each the way
 * Kubernetes itself does it, so they hold for everything in it — what
 * Cirrus makes, CloudNativePG's Postgres, and anything applied by hand:
 *
 * - How much it may use in total: a ResourceQuota. CPU is capped by
 *   what's reserved (requests) rather than by limits, so applications
 *   aren't throttled to stay under it; memory by limits, since memory
 *   can't be taken back once used. Storage covers every volume,
 *   Postgres's included. GPUs are counted per vendor, as their device
 *   plugins offer them: a quota is the only way to say how many of
 *   the cluster's few a namespace may hold.
 * - What each container gets when it doesn't say: a LimitRange. A
 *   quota on CPU or memory makes Kubernetes refuse any pod that
 *   doesn't state them, and plenty don't — CloudNativePG's Postgres,
 *   for one — so a quota needs these defaults to be usable.
 * - Which registries it can pull private images from: Secrets, named
 *   on the namespace's default ServiceAccount, which Kubernetes adds
 *   to every pod that runs as it and doesn't name its own.
 *
 * And, optionally, the region it runs in, as the same labels the
 * installer's "placement" sets: the region, and whether pods must run
 * there or only should. The installer's admission policy reads them
 * when each pod is made (installer/src/util/placement.ts).
 *
 * The quota and the LimitRange are one of each, under one name, so
 * Meteorologist only ever changes its own and leaves any others a
 * person has made alone.
 */
import { regionName } from "../regions";
import { CAPABILITIES, capabilityLabelPatch } from "../capabilities";
import type { LimitRange, ObjectMeta, ResourceQuota, ServiceAccount } from "../kube/types";
import { QUANTITY, parseQuantity } from "../quantity";

// The ResourceQuota and LimitRange Meteorologist manages
export const SETTINGS_NAME = "community-cloud";

// Who made something, for the next person to find
export const CREATED_BY = { "app.kubernetes.io/created-by": "meteorologist" };

// The namespace's ServiceAccount pods run as unless they say otherwise
export const DEFAULT_SERVICE_ACCOUNT = "default";

// What the installer's placement policy reads off a namespace
export const NAMESPACE_REGION_LABEL = "placement.community-cloud.technology/region";
export const NAMESPACE_AFFINITY_LABEL = "placement.community-cloud.technology/affinity";

// Whether a placed namespace's pods must be in its region, or only
// should be. Required is what a namespace without the label gets.
export const AFFINITIES = ["required", "preferred"] as const;
export type Affinity = (typeof AFFINITIES)[number];

// What placed a namespace before the policy, for the PodNodeSelector
// admission plugin, and the node label it selected on. Still read, so
// a namespace placed that way shows its region, and taken off when
// the namespace is saved.
export const LEGACY_PLACEMENT_ANNOTATION = "scheduler.alpha.kubernetes.io/node-selector";
export const REGION_LABEL = "topology.kubernetes.io/region";

// What a quota calls each vendor's GPUs. An extended resource can
// only be capped by its requests, which for one are its limits.
export const NVIDIA_GPU_QUOTA = "requests.nvidia.com/gpu";
export const AMD_GPU_QUOTA = "requests.amd.com/gpu";

// The type of Secret Kubernetes reads registry credentials from
export const PULL_SECRET_TYPE = "kubernetes.io/dockerconfigjson";

// What has Cirrus close a namespace to the others on the network: only
// its own pods, the Gateway and the cluster's operators get in
// (operators/cirrus/src/isolation.rs). A namespace made here is a
// tenant's, so it's closed from the start. One made any other way is
// left open until someone labels it.
export const ISOLATION_LABEL = "network.community-cloud.technology/isolation";
export const ISOLATED = { [ISOLATION_LABEL]: "on" };

// A namespace name is an RFC 1123 label
const NAMESPACE_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

// Names that already mean something to the cluster
const RESERVED_PREFIXES = ["kube-", "cc-"];

/**
 * Credentials for a private registry, to be made into a pull Secret.
 */
export interface RegistryRow {
  server: string;
  username: string;
  password: string;
}

/**
 * Everything the namespace form edits. Quantities are kept as typed,
 * and empty means "no limit" or "no default".
 */
export interface NamespaceForm {
  name: string;
  // Only when creating; afterwards they're switches of their own
  capabilities: Record<string, boolean>;
  region: string;
  affinity: Affinity;

  quotaCpu: string;
  quotaMemory: string;
  quotaStorage: string;
  // Cards, as nvidia.com/gpu and amd.com/gpu; empty for no limit
  quotaNvidiaGpu: string;
  quotaAmdGpu: string;

  defaultCpuRequest: string;
  defaultCpuLimit: string;
  defaultMemoryRequest: string;
  defaultMemoryLimit: string;

  // Pull Secrets already in the namespace, to keep as defaults
  pullSecrets: string[];
  // New registries, to make pull Secrets for
  registries: RegistryRow[];
}

export type NamespaceFormErrors = Partial<Record<keyof NamespaceForm, string>>;

// What a new namespace may use unless whoever makes it says otherwise.
// A namespace is a tenant's, and one with no quota can take every
// CPU, all the memory and all the disk the cluster has, from everyone
// else on it. These are room for a handful of small applications and
// a database: 4 CPUs reserved, 8Gi of memory, 50Gi of volumes. GPUs
// are none, since a cluster has few and a quota is the only thing that
// says who gets them. Each is a field on the form, there to be raised,
// or emptied for no limit.
export const DEFAULT_QUOTA = {
  quotaCpu: "4",
  quotaMemory: "8Gi",
  quotaStorage: "50Gi",
  quotaNvidiaGpu: "0",
  quotaAmdGpu: "0",
} as const;

/**
 * A form for a new namespace. The quota starts at DEFAULT_QUOTA, and
 * the container defaults are filled in, since a quota is unusable
 * without them.
 *
 * @returns
 */
export function emptyNamespaceForm(): NamespaceForm {
  return {
    name: "",
    capabilities: Object.fromEntries(CAPABILITIES.map((capability) => [capability.id, false])),
    region: "",
    affinity: "required",
    ...DEFAULT_QUOTA,
    defaultCpuRequest: "100m",
    defaultCpuLimit: "",
    defaultMemoryRequest: "128Mi",
    defaultMemoryLimit: "512Mi",
    pullSecrets: [],
    registries: [],
  };
}

/**
 * The region a namespace was placed in for PodNodeSelector.
 *
 * @param annotations
 * @returns the region, or "" when there's no selector or it's on
 *   something other than region
 */
function legacyRegionOf(annotations: Record<string, string> | undefined): string {
  const selector = annotations?.[LEGACY_PLACEMENT_ANNOTATION] ?? "";
  const prefix = `${REGION_LABEL}=`;
  return selector.startsWith(prefix) && !selector.includes(",") ? selector.slice(prefix.length) : "";
}

/**
 * Where a namespace is placed, from its labels, or from the annotation
 * it was placed with before them.
 *
 * @param metadata the namespace's
 * @returns the region, "" when it isn't placed, and the affinity
 */
export function placementOf(metadata: Pick<ObjectMeta, "labels" | "annotations">): {
  region: string;
  affinity: Affinity;
} {
  const region = metadata.labels?.[NAMESPACE_REGION_LABEL];
  if (region !== undefined && region !== "") {
    return { region, affinity: metadata.labels?.[NAMESPACE_AFFINITY_LABEL] === "preferred" ? "preferred" : "required" };
  }
  // PodNodeSelector's was always strict
  return { region: legacyRegionOf(metadata.annotations), affinity: "required" };
}

/**
 * Where a namespace is placed, said briefly.
 *
 * @param metadata the namespace's
 * @returns
 */
export function describePlacement(metadata: Pick<ObjectMeta, "labels" | "annotations">): string {
  const { region, affinity } = placementOf(metadata);
  if (region === "") {
    return "Anywhere";
  }
  const name = regionName(region);
  return affinity === "preferred" ? `${name}, preferred` : name;
}

/**
 * The form for an existing namespace, from what's in the cluster.
 *
 * @param name
 * @param metadata the namespace's, for where it's placed
 * @param quota Meteorologist's quota, if there is one
 * @param limitRange Meteorologist's LimitRange, if there is one
 * @param serviceAccount the default ServiceAccount, if it's there yet
 * @returns
 */
export function toNamespaceForm(
  name: string,
  metadata: Pick<ObjectMeta, "labels" | "annotations">,
  quota: ResourceQuota | undefined,
  limitRange: LimitRange | undefined,
  serviceAccount: ServiceAccount | undefined,
): NamespaceForm {
  const hard = quota?.spec?.hard ?? {};
  const container = limitRange?.spec.limits.find((item) => item.type === "Container");
  return {
    ...emptyNamespaceForm(),
    name,
    ...placementOf(metadata),
    quotaCpu: hard["requests.cpu"] ?? "",
    quotaMemory: hard["limits.memory"] ?? "",
    quotaStorage: hard["requests.storage"] ?? "",
    quotaNvidiaGpu: hard[NVIDIA_GPU_QUOTA] ?? "",
    quotaAmdGpu: hard[AMD_GPU_QUOTA] ?? "",
    defaultCpuRequest: container?.defaultRequest?.cpu ?? "",
    defaultCpuLimit: container?.default?.cpu ?? "",
    defaultMemoryRequest: container?.defaultRequest?.memory ?? "",
    defaultMemoryLimit: container?.default?.memory ?? "",
    pullSecrets: (serviceAccount?.imagePullSecrets ?? []).map((secret) => secret.name),
  };
}

/**
 * Only the non-empty entries, trimmed.
 *
 * @param entries
 * @returns
 */
function present(entries: Record<string, string>): Record<string, string> | undefined {
  const kept = Object.entries(entries)
    .map(([key, value]) => [key, value.trim()] as const)
    .filter(([, value]) => value !== "");
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * The quota, or undefined when nothing is limited.
 *
 * @param form
 * @returns
 */
export function toResourceQuota(form: NamespaceForm): ResourceQuota | undefined {
  const hard = present({
    "requests.cpu": form.quotaCpu,
    "limits.memory": form.quotaMemory,
    "requests.storage": form.quotaStorage,
    [NVIDIA_GPU_QUOTA]: form.quotaNvidiaGpu,
    [AMD_GPU_QUOTA]: form.quotaAmdGpu,
  });
  return hard === undefined
    ? undefined
    : {
        metadata: { name: SETTINGS_NAME, namespace: form.name.trim(), labels: CREATED_BY },
        spec: { hard },
      };
}

/**
 * The LimitRange, or undefined when there are no defaults.
 *
 * @param form
 * @returns
 */
export function toLimitRange(form: NamespaceForm): LimitRange | undefined {
  const defaults = present({ cpu: form.defaultCpuLimit, memory: form.defaultMemoryLimit });
  const defaultRequest = present({ cpu: form.defaultCpuRequest, memory: form.defaultMemoryRequest });
  if (defaults === undefined && defaultRequest === undefined) {
    return undefined;
  }
  return {
    metadata: { name: SETTINGS_NAME, namespace: form.name.trim(), labels: CREATED_BY },
    spec: {
      limits: [
        {
          type: "Container",
          ...(defaults !== undefined ? { default: defaults } : {}),
          ...(defaultRequest !== undefined ? { defaultRequest } : {}),
        },
      ],
    },
  };
}

/**
 * The labels a new namespace starts with: what made it, and the
 * capabilities chosen.
 *
 * @param form
 * @returns
 */
export function initialLabels(form: NamespaceForm): Record<string, string> {
  const labels: Record<string, string> = { ...CREATED_BY, ...ISOLATED };
  for (const capability of CAPABILITIES) {
    if (form.capabilities[capability.id]) {
      Object.assign(labels, capabilityLabelPatch(capability, true));
    }
  }
  return labels;
}

/**
 * The merge patches placing a namespace, or un-placing it.
 *
 * PodNodeSelector's annotation comes off either way, so a namespace
 * placed before the labels is moved over to them; but only one on
 * region, which this form could have set, so a selector written by
 * hand on some other label survives.
 *
 * @param form
 * @param current the namespace's metadata now, if it exists
 * @returns the labels and annotations parts, each empty when there's
 *   nothing to change
 */
export function placementPatch(
  form: NamespaceForm,
  current: Pick<ObjectMeta, "labels" | "annotations"> | undefined,
): { labels: Record<string, string | null>; annotations: Record<string, string | null> } {
  const region = form.region.trim();
  const annotations: Record<string, string | null> =
    legacyRegionOf(current?.annotations) !== "" ? { [LEGACY_PLACEMENT_ANNOTATION]: null } : {};

  if (region !== "") {
    return { labels: { [NAMESPACE_REGION_LABEL]: region, [NAMESPACE_AFFINITY_LABEL]: form.affinity }, annotations };
  }

  const placed =
    current?.labels !== undefined &&
    (NAMESPACE_REGION_LABEL in current.labels || NAMESPACE_AFFINITY_LABEL in current.labels);
  return {
    labels: placed ? { [NAMESPACE_REGION_LABEL]: null, [NAMESPACE_AFFINITY_LABEL]: null } : {},
    annotations,
  };
}

/**
 * The Secret name for a registry: its host, made into a name.
 *
 * @param server
 * @returns
 */
export function pullSecretName(server: string): string {
  const host = server
    .trim()
    .replace(/^https?:\/\//, "")
    .split("/")[0]!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `pull-${host}`.slice(0, 253).replace(/-+$/, "");
}

/**
 * A registry's credentials as the .dockerconfigjson a pull Secret
 * holds.
 *
 * @param registry
 * @returns
 */
export function dockerConfigJson(registry: RegistryRow): string {
  const server = registry.server.trim().replace(/\/+$/, "");
  const username = registry.username.trim();
  // btoa only takes Latin-1, and a password may not be
  const bytes = new TextEncoder().encode(`${username}:${registry.password}`);
  const auth = btoa(String.fromCharCode(...bytes));
  return JSON.stringify({ auths: { [server]: { username, password: registry.password, auth } } });
}

/**
 * Every pull Secret the default ServiceAccount should name: the kept
 * ones, then the new.
 *
 * @param form
 * @returns
 */
export function defaultPullSecrets(form: NamespaceForm): string[] {
  const names = [...form.pullSecrets, ...form.registries.map((registry) => pullSecretName(registry.server))];
  return names.filter((name, index) => name !== "" && names.indexOf(name) === index);
}

/**
 * What's wrong with the form. Empty when nothing is.
 *
 * @param form
 * @param creating whether the namespace is being made, when its name
 *   has to be a good one
 * @returns
 */
export function validateNamespaceForm(form: NamespaceForm, creating: boolean): NamespaceFormErrors {
  const errors: NamespaceFormErrors = {};
  const name = form.name.trim();

  if (creating) {
    if (name === "") {
      errors.name = "Give the namespace a name.";
    } else if (name.length > 63 || !NAMESPACE_NAME.test(name)) {
      errors.name = "Lower-case letters, digits and hyphens, no longer than 63 characters.";
    } else if (RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      errors.name = "Names starting kube- and cc- are the cluster's own.";
    }
  }

  if (form.region.trim() !== "" && !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(form.region.trim())) {
    errors.region = "A region code, such as sea.";
  }

  if (!(AFFINITIES as readonly string[]).includes(form.affinity)) {
    errors.affinity = "Required or preferred.";
  }

  const quantities = [
    "quotaCpu",
    "quotaMemory",
    "quotaStorage",
    "defaultCpuRequest",
    "defaultCpuLimit",
    "defaultMemoryRequest",
    "defaultMemoryLimit",
  ] as const;
  for (const field of quantities) {
    const value = form[field].trim();
    if (value !== "" && !QUANTITY.test(value)) {
      errors[field] = "A Kubernetes quantity, such as 500m, 2, 512Mi or 20Gi.";
    }
  }

  for (const field of ["quotaNvidiaGpu", "quotaAmdGpu"] as const) {
    const value = form[field].trim();
    if (value !== "" && !/^\d+$/.test(value)) {
      errors[field] = "A whole number of cards; 0 allows none.";
    }
  }

  // A quota on something makes every pod state it; these are what
  // states it for a pod that doesn't
  if (form.quotaCpu.trim() !== "" && form.defaultCpuRequest.trim() === "" && !errors.defaultCpuRequest) {
    errors.defaultCpuRequest = "With a CPU quota, containers need a CPU request, or those without one are refused.";
  }
  if (form.quotaMemory.trim() !== "" && form.defaultMemoryLimit.trim() === "" && !errors.defaultMemoryLimit) {
    errors.defaultMemoryLimit =
      "With a memory quota, containers need a memory limit, or those without one are refused.";
  }

  for (const [request, limit] of [
    ["defaultCpuRequest", "defaultCpuLimit"],
    ["defaultMemoryRequest", "defaultMemoryLimit"],
  ] as const) {
    const low = parseQuantity(form[request]);
    const high = parseQuantity(form[limit]);
    if (low !== undefined && high !== undefined && low > high && !errors[limit]) {
      errors[limit] = "The limit can't be lower than the request.";
    }
  }

  const rows = form.registries;
  if (rows.some((row) => row.server.trim() === "" || row.username.trim() === "" || row.password === "")) {
    errors.registries = "Each registry needs its address, a username and a password or token.";
  } else {
    const names = rows.map((row) => pullSecretName(row.server));
    const repeated = names.find(
      (secret, index) => names.indexOf(secret) !== index || form.pullSecrets.includes(secret),
    );
    if (repeated !== undefined) {
      errors.registries = `There's already a pull Secret called ${repeated}.`;
    }
  }

  return errors;
}
