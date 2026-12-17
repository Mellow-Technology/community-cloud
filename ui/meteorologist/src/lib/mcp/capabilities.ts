/**
 * @file
 * What Cirrus can give applications in a namespace, as it reports it,
 * and what that means for the MCP tools.
 *
 * Cirrus keeps it in each namespace's cirrus-capabilities ConfigMap
 * (operators/cirrus/src/capabilities), which an agent's token may read
 * and nothing else besides its applications. The tools use it three
 * ways:
 *
 * - get_capabilities hands it over, for an agent to plan with and to
 *   tell a person what to ask for
 * - tools/list leaves out of create and update what isn't available,
 *   so an agent isn't offered a database the cluster can't make
 * - create and update refuse what isn't available, with Cirrus's
 *   reason, rather than leave a rollout stuck in Provisioned: False
 *
 * Where there's no report (a Cirrus from before it wrote one, or one
 * that hasn't got to the namespace yet), nothing is held back: Cirrus
 * says what's wrong when it provisions, as it always has.
 */
import type { DomainsReport } from "../domains/types";
import { isForbidden, settle, type KubeClient } from "../kube/client";
import type { ConfigMap } from "../kube/types";
import { apiNames } from "../offerings/apis";
import type { ApplicationChanges } from "./changes";

export const CAPABILITIES_CONFIG_MAP = "cirrus-capabilities";
export const CAPABILITIES_KEY = "capabilities.json";

export interface Availability {
  available: boolean;
  reason?: string;
}

/**
 * The report, as operators/cirrus/src/capabilities/mod.rs writes it.
 */
/**
 * How a namespace's place on the cluster's own Forgejo is.
 */
export interface ForgeReport {
  kind: string;
  url: string;
  organization: string;
  registry: string;
  // The Secret with the bot's token
  connection: string;
  ready: boolean;
  problem?: string;
  // Its builder, once the rest is ready (operators/cirrus/src/forge/builder.rs)
  builds?: {
    ready: boolean;
    // build-node: on nodes kept for builds; shared: alongside everything else
    placement: string;
    // cc-buildkit, or unconfined where that profile isn't loaded
    apparmor: string;
    problem?: string;
  };
}

/**
 * How a namespace's GitLab builder is: the runner Cirrus keeps for it.
 */
export interface GitLabBuilderReport {
  // The GitLab its runner answers to
  url: string;
  // The tag its jobs ask for
  tag: string;
  builds: NonNullable<ForgeReport["builds"]>;
}

export interface Capabilities {
  version: number;
  namespace: string;
  services: { postgres: Availability; rabbitmq: Availability; bucket: Availability };
  // Each type's nodes: where a volume of it can be. Missing from a
  // Cirrus before 0.14.
  storage: Array<{ type: string; storageClass?: string; available: boolean; nodes?: string[] }>;
  ingress: Availability;
  egress: { restricted: boolean; policies?: string[]; clusterPolicies?: string[] };
  // Whether the namespace is closed to the others on the network, and
  // why not when it isn't: not labelled for it, or one of the
  // cluster's own. "failed" is one meant to be closed that
  // isn't. Missing from a Cirrus before namespaces were closed
  // (operators/cirrus/src/isolation.rs)
  isolation?: { state: "closed" | "open" | "failed"; reason?: string };
  // The domains the namespace holds, and whether its applications'
  // hostnames have to be under one. Missing from a Cirrus before
  // domains were held (operators/cirrus/src/domains).
  domains?: DomainsReport;
  offerings: Array<{
    name: string;
    namespace: string;
    title: string;
    description?: string;
    protocol: string;
    // The well-known APIs it speaks, by name. Missing from a Cirrus
    // before 0.12, and from an offering that says none.
    apis?: string[];
    ready: boolean;
  }>;
  // The namespace's shared values: a plain one's value, a secret one's
  // name alone. Missing from a Cirrus before 0.7.
  shared?: Array<{ name: string; kind: "plain" | "secret"; value?: string }>;
  // Each vendor's GPUs across the cluster. Missing from a Cirrus
  // before GPUs.
  gpus?: Gpus[];
  // Its place on the cluster's own Forgejo, when it has the Forgejo
  // capability (operators/cirrus/src/forge/provision.rs)
  forge?: ForgeReport;
  // Its GitLab builder, when it has a runner's token
  // (operators/cirrus/src/forge/gitlab_builder.rs)
  gitlabBuilder?: GitLabBuilderReport;
}

/**
 * One vendor's GPUs, as the nodes' device plugins offer them.
 */
export interface Gpus {
  vendor: string;
  resource: string;
  cards: number;
  // How many pods hold now, across the cluster. Missing from a Cirrus
  // before it counted them.
  inUse?: number;
  regions?: string[];
  // The nodes offering them. Missing from a Cirrus before 0.13.
  nodes?: string[];
  available: boolean;
  reason?: string;
}

export const SERVICES = ["postgres", "rabbitmq", "bucket"] as const;

/**
 * The report in a ConfigMap, or nothing when it doesn't hold one.
 *
 * @param configMap
 * @returns
 */
export function parseCapabilities(configMap: ConfigMap | undefined): Capabilities | undefined {
  const text = configMap?.data?.[CAPABILITIES_KEY];
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Capabilities;
    return typeof parsed !== "object" || parsed === null || parsed.services === undefined ? undefined : parsed;
  } catch {
    // A report that isn't JSON is no report
    return undefined;
  }
}

/**
 * The namespace's report, or nothing when there isn't one to read.
 *
 * The report's own offerings are replaced with the namespace's as they
 * are now. Cirrus writes the report every few minutes, so an
 * application that has just offered itself wouldn't be in it yet, and
 * connecting another to it straight away would be refused. Whoever can
 * read the report can list the namespace's own offerings. Those shared
 * from other namespaces can't be listed from here, so they're the
 * report's.
 *
 * @param kube
 * @param namespace
 * @returns
 */
export async function readCapabilities(
  kube: Pick<KubeClient, "getConfigMap" | "listServiceOfferings">,
  namespace: string,
): Promise<Capabilities | undefined> {
  let report: Capabilities | undefined;
  try {
    report = parseCapabilities(await kube.getConfigMap(namespace, CAPABILITIES_CONFIG_MAP));
  } catch (error) {
    // An older Cirrus's roles don't grant reading it
    if (isForbidden(error)) return undefined;
    throw error;
  }
  if (report === undefined) return undefined;

  const own = await settle(() => kube.listServiceOfferings(namespace));
  if (!own.ok) return report;
  return {
    ...report,
    offerings: [
      ...report.offerings.filter((offering) => offering.namespace !== namespace),
      ...own.value.map((offering) => ({
        name: offering.metadata.name,
        namespace,
        title: offering.spec.title,
        ...(offering.spec.description ? { description: offering.spec.description } : {}),
        protocol: offering.spec.protocol ?? "http",
        ...(offering.spec.apis?.length ? { apis: apiNames(offering.spec.apis) } : {}),
        ready: offering.status?.conditions?.some((each) => each.type === "Ready" && each.status === "True") ?? false,
      })),
    ].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)),
  };
}

/**
 * What a change asks for that the namespace can't have, each with why.
 * Only what it adds counts: a database an application already has
 * isn't asked for again.
 *
 * @param changes
 * @param capabilities nothing when there's no report, which allows all
 * @param has what the application already has
 * @param has.services
 * @param has.connections the offerings it's connected to, as
 *   namespace/name
 * @returns
 */
export function unavailable(
  changes: ApplicationChanges,
  capabilities: Capabilities | undefined,
  has: { services: ReadonlySet<string>; connections: ReadonlySet<string> },
): string[] {
  if (capabilities === undefined) return [];
  const problems: string[] = [];

  for (const service of SERVICES) {
    const asked = changes[service] === true || (service === "bucket" && typeof changes.bucket === "object");
    const availability = capabilities.services[service];
    if (asked && !has.services.has(service) && !availability.available) {
      problems.push(`${service} isn't available here: ${availability.reason ?? "Cirrus says it can't provide one."}`);
    }
  }

  if (changes.gpu !== undefined && changes.gpu !== null && capabilities.gpus !== undefined) {
    const gpus = capabilities.gpus.find((each) => each.vendor === changes.gpu?.vendor);
    if (gpus !== undefined && !gpus.available) {
      problems.push(`There are no ${gpus.resource} here: ${gpus.reason ?? "no node offers one."}`);
    }
  }

  for (const volume of changes.volumes ?? []) {
    const type = volume.type ?? "fast";
    const storage = capabilities.storage.find((each) => each.type === type);
    if (storage !== undefined && !storage.available) {
      const others = capabilities.storage.filter((each) => each.available).map((each) => each.type);
      problems.push(
        `The volume ${volume.name} can't be ${type}: this cluster has no ${storage.storageClass ?? type} StorageClass. Use ${others.join(", ") || "another type"}.`,
      );
    }
  }

  if (capabilities.shared !== undefined) {
    for (const shared of changes.shared ?? []) {
      if (!capabilities.shared.some((each) => each.name === shared.name)) {
        problems.push(
          `The namespace shares no value called ${shared.name}. get_capabilities lists what it shares; a person adds more on the namespace's Environment tab.`,
        );
      }
    }
  }

  for (const connection of changes.connections ?? []) {
    const namespace = connection.namespace ?? capabilities.namespace;
    const id = `${namespace}/${connection.offering}`;
    const offered = capabilities.offerings.some(
      (offering) => offering.name === connection.offering && offering.namespace === namespace,
    );
    if (!offered && !has.connections.has(id)) {
      problems.push(`${id} isn't offered to this namespace. get_capabilities lists what is.`);
    }
  }

  return problems;
}

/**
 * The create and update tools' fields with what isn't available taken
 * out: a service that can't be had, and storage types without their
 * StorageClass. The schema given is left alone.
 *
 * @param properties
 * @param capabilities nothing when there's no report, which leaves
 *   them as they are
 * @returns
 */
export function availableProperties(
  properties: Record<string, unknown>,
  capabilities: Capabilities | undefined,
): Record<string, unknown> {
  if (capabilities === undefined) return properties;
  const trimmed = structuredClone(properties) as Record<string, Record<string, unknown>>;
  for (const service of SERVICES) {
    if (!capabilities.services[service].available) delete trimmed[service];
  }
  if (capabilities.gpus !== undefined && trimmed.gpu !== undefined) {
    const vendors = capabilities.gpus.filter((each) => each.available).map((each) => each.vendor);
    const vendor = (trimmed.gpu.properties as Record<string, { enum?: string[] }> | undefined)?.vendor;
    if (vendors.length === 0) delete trimmed.gpu;
    else if (vendor !== undefined) vendor.enum = vendors;
  }
  const types = capabilities.storage.filter((each) => each.available).map((each) => each.type);
  const volumeType = (trimmed.volumes?.items as { properties?: Record<string, { enum?: string[] }> } | undefined)
    ?.properties?.type;
  if (volumeType !== undefined) volumeType.enum = types;
  if (trimmed.connections !== undefined) {
    const offered = capabilities.offerings.map((offering) =>
      offering.namespace === capabilities.namespace
        ? offering.name
        : `${offering.name} (namespace ${offering.namespace})`,
    );
    trimmed.connections.description = `${String(trimmed.connections.description)} Offered here: ${offered.join(", ") || "none"}.`;
  }
  return trimmed;
}
