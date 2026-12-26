/**
 * @file
 * A pretend cluster, held in memory, for working on Meteorologist
 * without one.
 *
 * It holds a few namespaces and applications chosen to show every
 * state the pages have to draw: an application that's healthy, one
 * mid-migration, one blocked because its namespace can't have buckets,
 * one Cirrus hasn't looked at yet. A namespace has a Postgres that's
 * up, another one still starting, and a third a quota too small for
 * one. The office applications are a few of the installer's records,
 * with one of each kind of administrator: a password to show, one
 * the viewer isn't allowed to see, and one nobody was made. Changes
 * made through the pages
 * stick until the server restarts, so the forms can be tried end to
 * end. Nothing here ever reaches a real API server.
 *
 * The store hangs off globalThis so it survives Next reloading this
 * module in development.
 */
import { CREATED_BY_ANNOTATION, EXPIRES_ANNOTATION, type Agent } from "../agents/tokens";
import { ENV_LABEL, SHARED_ENV } from "../environment";
import { getCapability, hasCapability, type CapabilityId } from "../capabilities";
import {
  CAPABILITIES_CONFIG_MAP,
  CAPABILITIES_KEY,
  SERVICES,
  type Capabilities,
  type ForgeReport,
} from "../mcp/capabilities";
import {
  BUILTIN_ANNOTATION as FORGEJO_BUILTIN_ANNOTATION,
  BUILTIN_CONNECTION as FORGEJO_BUILTIN_CONNECTION,
  CONNECTION_LABEL as FORGEJO_CONNECTION_LABEL,
  FORGE_ANNOTATION,
  ORG_ANNOTATION as FORGEJO_ORG_ANNOTATION,
  REGISTRY_ANNOTATION as FORGEJO_REGISTRY_ANNOTATION,
  URL_ANNOTATION as FORGEJO_URL_ANNOTATION,
} from "../forgejo/connections";
import type { NodeUsage } from "../cluster";
import type { MapNode } from "../map/sites";
import { DNS_API_VERSION, DNS_KIND, DNS_NAMESPACE, type DnsProvider } from "../dns/types";
import { CONNECTION_LABEL, URL_ANNOTATION } from "../gitlab/connections";
import { RECORD_KEY, RECORD_LABEL, RECORD_NAMESPACE, type PackageRecord } from "../office";
import { parseQuantity } from "../quantity";
import type { Domain } from "../domains/types";
import type { ServiceOffering } from "../offerings/types";
import { TRUSTED_LABEL } from "../namespace/isolation";
import { ISOLATED, ISOLATION_LABEL } from "../namespace/settings";
import {
  AGENT_KIND,
  NAMESPACES_KEY,
  ORGANIZATION_KEY,
  SCOPE_NAME,
  TITLE_KEY,
  agentsNamespace,
  type OrganizationAgent,
} from "../organizations/agents";
import { ORGANIZATION_LABEL, type Organization, type OrganizationPlan } from "../organizations/types";
import type { Bucket, S3CredentialsSummary, S3Identity } from "../storage/types";
import { CIRRUS_REPORTER, type KubeEvent } from "../webapp/events";
import { API_VERSION, GROUP, KIND, PLURAL, type WebApplication } from "../webapp/types";
import { KubeError, type KubeClient } from "./client";
import type {
  Certificate,
  Condition,
  ConfigMap,
  LimitRange,
  Namespace,
  PostgresCluster,
  ResourceQuota,
  ServiceAccount,
  Workload,
} from "./types";

interface FixtureStore {
  namespaces: Map<string, Namespace>;
  webapps: Map<string, WebApplication>;
  // By namespace/name
  secrets: Map<string, FixtureSecret>;
  dnsProviders: Map<string, DnsProvider>;
  quotas: Map<string, ResourceQuota>;
  limitRanges: Map<string, LimitRange>;
  serviceAccounts: Map<string, ServiceAccount>;
  // By namespace/name
  agents: Map<string, Agent>;
  postgres: Map<string, PostgresCluster>;
  certificates: Map<string, Certificate>;
  configMaps: Map<string, ConfigMap>;
  buckets: Map<string, Bucket>;
  organizations: Map<string, Organization>;
  organizationPlans: Map<string, OrganizationPlan>;
  // By namespace/name, as their owners wrote them: the status is
  // worked out when one is read
  organizationAgents: Map<string, OrganizationAgent>;
  s3Identities: S3Identity[];
  s3Credentials: S3CredentialsSummary[];
  offerings: ServiceOffering[];
  domains: Domain[];
  workloads: Map<string, Workload>;
  regions: string[];
  version: number;
}

/**
 * A Secret, as far as the pretend cluster keeps one.
 */
interface FixtureSecret {
  type: string;
  data: Record<string, string>;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  creationTimestamp: string;
  // Refused to whoever asks, as RBAC would refuse someone who isn't a
  // cluster admin
  forbidden?: boolean;
}

// How often a watch looks for changes
const WATCH_INTERVAL_MS = 500;

// When the fixtures were "made", so ages on the page look plausible
const CREATED = "2026-10-01T09:00:00Z";

// A rollout a few minutes long, some while after everything was made
const FIXTURE_ROLLOUT_STARTED = "2026-10-01T09:10:00Z";
const FIXTURE_ROLLOUT_FINISHED = "2026-10-01T09:12:30Z";

/**
 * A namespace with the given labels.
 *
 * @param name
 * @param labels
 * @returns
 */
function namespace(
  name: string,
  labels: Record<string, string> = {},
  annotations: Record<string, string> = {},
): Namespace {
  return {
    metadata: {
      name,
      labels: { "kubernetes.io/metadata.name": name, ...labels },
      annotations,
      creationTimestamp: CREATED,
    },
    status: { phase: "Active" },
  };
}

/**
 * The Postgres Cirrus would have made in a namespace.
 *
 * @param namespaceName
 * @param phase
 * @param ready
 * @returns
 */
function postgres(namespaceName: string, phase: string, ready: number): PostgresCluster {
  return {
    metadata: { name: "cirrus-postgres", namespace: namespaceName, creationTimestamp: CREATED },
    spec: { instances: 1, storage: { size: "20Gi", storageClass: "cc-local-ssd-fast" } },
    status: { phase, instances: 1, readyInstances: ready },
  };
}

/**
 * The Certificate cert-manager would have made for an application.
 *
 * @param namespaceName
 * @param app
 * @param condition how it's going
 * @returns
 */
function certificate(namespaceName: string, app: string, condition: Condition): Certificate {
  return {
    metadata: { name: `${app}-tls`, namespace: namespaceName, creationTimestamp: CREATED },
    spec: { secretName: `${app}-tls`, issuerRef: { kind: "ClusterIssuer", name: "cc-lets-encrypt" } },
    status: {
      conditions: [condition],
      ...(condition.type === "Ready" ? { notAfter: "2099-01-01T00:00:00Z", renewalTime: "2098-12-02T00:00:00Z" } : {}),
    },
  };
}

/**
 * A node as its kubelet would report it.
 *
 * @param name
 * @param cores its capacity
 * @param memory GiB of capacity
 * @param usedCores
 * @param usedMemory GiB in use
 * @returns
 */
// A pretend cluster across three sites, one of them placed by
// annotation and the others by their zones' countries
export const FIXTURE_MAP_NODES: MapNode[] = [
  {
    name: "fra-1",
    zone: "eur-de-1",
    region: "eur",
    ready: true,
    roles: ["gateway", "worker"],
    annotations: {
      "location.community-cloud.technology/latitude": "50.1",
      "location.community-cloud.technology/longitude": "8.7",
      "location.community-cloud.technology/site": "Frankfurt",
    },
    addresses: ["100.100.0.1"],
    podCidrs: ["10.42.0.0/24"],
  },
  {
    name: "sea-1",
    zone: "sea-th-1",
    region: "sea",
    ready: true,
    roles: ["worker", "worker-gpu"],
    annotations: {},
    addresses: ["100.100.0.2"],
    podCidrs: ["10.42.1.0/24"],
  },
  {
    name: "sea-2",
    zone: "sea-th-1",
    region: "sea",
    ready: false,
    roles: ["storage", "worker"],
    annotations: {},
    addresses: ["100.100.0.3"],
    podCidrs: ["10.42.2.0/24"],
  },
  {
    name: "nyc-1",
    zone: "nam-us-1",
    region: "nam",
    ready: true,
    roles: ["gateway", "worker"],
    annotations: {},
    addresses: ["100.100.0.4"],
    podCidrs: ["10.42.3.0/24"],
  },
];

function fixtureNode(name: string, cores: number, memory: number, usedCores: number, usedMemory: number): NodeUsage {
  return {
    name,
    cpuCores: cores,
    memoryBytes: memory * 2 ** 30,
    summary: {
      cpu: { usageNanoCores: usedCores * 1e9 },
      memory: { rssBytes: usedMemory * 2 ** 30 },
      network: { interfaces: [{ name: "defined1", rxBytes: cores * 61 * 2 ** 30, txBytes: cores * 23 * 2 ** 30 }] },
    },
  };
}

/**
 * The labels that turn a capability on.
 *
 * @param ids
 * @returns
 */
function capabilityLabels(...ids: CapabilityId[]): Record<string, string> {
  return Object.fromEntries(ids.map((id) => [getCapability(id).label, getCapability(id).value]));
}

/**
 * One of the installer's package records, as it writes them.
 *
 * @param record
 * @returns
 */
function packageRecord(record: Omit<PackageRecord, "description"> & { description?: string }): ConfigMap {
  const { chartVersion, ...rest } = record;
  return {
    metadata: {
      name: `cc-package-${record.name}`,
      namespace: RECORD_NAMESPACE,
      labels: { [RECORD_LABEL]: record.name },
    },
    data: {
      [RECORD_KEY]: JSON.stringify({
        version: 1,
        description: "",
        ...rest,
        ...(chartVersion !== undefined ? { chart: { version: chartVersion } } : {}),
        installer: "1.0.0",
      }),
    },
  };
}

/**
 * A workload with so many replicas ready.
 *
 * @param kind
 * @param name
 * @param ready
 * @param desired
 * @returns
 */
function workload(kind: Workload["kind"], name: string, ready: number, desired = 1): Workload {
  return { kind, name, namespace: "cc-office", ready, desired };
}

/**
 * A Bucket as SeaweedFS's operator would have it, Ready and counted
 * unless told otherwise.
 *
 * @param namespace
 * @param name
 * @param parts
 * @param parts.labels
 * @param parts.ownerReferences
 * @param parts.spec
 * @param parts.status
 * @returns
 */
function fixtureBucket(
  namespace: string,
  name: string,
  parts: {
    labels?: Record<string, string>;
    ownerReferences?: Bucket["metadata"]["ownerReferences"];
    spec?: Partial<Bucket["spec"]>;
    status?: Bucket["status"];
  },
): Bucket {
  const spec: Bucket["spec"] = {
    clusterRef: { name: "seaweed", namespace: "seaweedfs" },
    anonymousRead: false,
    objectLock: false,
    reclaimPolicy: "Retain",
    versioning: "Off",
    ...parts.spec,
  };
  const quota = spec.quota?.size === undefined ? undefined : parseQuantity(String(spec.quota.size));
  return {
    apiVersion: "seaweed.seaweedfs.com/v1",
    kind: "Bucket",
    metadata: {
      name,
      namespace,
      generation: 1,
      resourceVersion: "1",
      creationTimestamp: CREATED,
      labels: parts.labels,
      ownerReferences: parts.ownerReferences,
    },
    spec,
    status: {
      bucketName: spec.name ?? name,
      phase: "Ready",
      versioning: spec.versioning,
      objectLockEnabled: spec.objectLock,
      observedGeneration: 1,
      conditions: [{ type: "Ready", status: "True", reason: "Reconciled", lastTransitionTime: CREATED }],
      ...(quota === undefined ? {} : { quota: { enforced: spec.quota?.enforce ?? true, sizeBytes: quota } }),
      ...parts.status,
      usage: parts.status?.usage ? { lastUpdated: CREATED, ...parts.status.usage } : undefined,
    },
  };
}

/**
 * An S3Identity as SeaweedFS's operator would have it: Ready, its user
 * named for the resource unless it says otherwise.
 *
 * @param namespace
 * @param name
 * @param parts
 * @param parts.labels
 * @param parts.ownerReferences
 * @param parts.spec
 * @returns
 */
function fixtureIdentity(
  namespace: string,
  name: string,
  parts: {
    labels?: Record<string, string>;
    ownerReferences?: S3Identity["metadata"]["ownerReferences"];
    spec?: Partial<S3Identity["spec"]>;
  } = {},
): S3Identity {
  const spec: S3Identity["spec"] = {
    seaweedRef: { name: "seaweed", namespace: "seaweedfs" },
    disabled: false,
    reclaimPolicy: "Delete",
    ...parts.spec,
  };
  return {
    apiVersion: "seaweed.seaweedfs.com/v1",
    kind: "S3Identity",
    metadata: {
      name,
      namespace,
      generation: 1,
      resourceVersion: "1",
      creationTimestamp: CREATED,
      labels: parts.labels,
      ownerReferences: parts.ownerReferences,
    },
    spec,
    status: {
      identityName: spec.name ?? name,
      phase: "Ready",
      observedGeneration: 1,
      conditions: [{ type: "Ready", status: "True", reason: "Reconciled", lastTransitionTime: CREATED }],
    },
  };
}

/**
 * A key pair as SeaweedFS's operator would report it: Ready, with an
 * access key's ID. Made-up IDs, nothing real.
 *
 * @param namespace
 * @param name
 * @param identity
 * @param secretName
 * @param accessKey
 * @returns
 */
function fixtureCredentials(
  namespace: string,
  name: string,
  identity: string,
  secretName: string,
  accessKey: string,
): S3CredentialsSummary {
  return {
    namespace,
    name,
    identity,
    secretName,
    accessKeyField: "accessKey",
    secretKeyField: "secretKey",
    accessKey,
    phase: "Ready",
    reclaimPolicy: "Delete",
    createdAt: CREATED,
  };
}

/**
 * A Domain as Cirrus would report it, proved or still waiting.
 *
 * @param namespace
 * @param name the domain
 * @param state
 * @returns
 */
function fixtureDomain(namespace: string, name: string, state: "verified" | "pending" | "missing"): Domain {
  const record = `_community-cloud.${name}`;
  const value = "community-cloud-verification=3f9a1c7e5b2d4086a1f0c3e9d7b65a42";
  const how = `add a TXT record named ${record} with the value ${value}`;
  const condition = {
    verified: { status: "True" as const, reason: "Verified", message: "" },
    pending: { status: "False" as const, reason: "Pending", message: `To prove ${name} is this namespace's, ${how}.` },
    missing: {
      status: "True" as const,
      reason: "RecordMissing",
      message: `The TXT record that proved ${name} has gone. The domain stays this namespace's until 2026-12-20T09:00:00Z; to keep it, ${how}.`,
    },
  }[state];
  return {
    apiVersion: "community-cloud.technology/v1alpha1",
    kind: "Domain",
    metadata: { name, namespace, generation: 1, creationTimestamp: CREATED },
    spec: { domain: name },
    status: {
      record,
      value,
      verified: state !== "pending",
      ...(state !== "pending" ? { verifiedDomain: name, verifiedAt: CREATED, lastSeen: CREATED } : {}),
      lastChecked: CREATED,
      conditions: [{ type: "Verified", ...condition, lastTransitionTime: CREATED }],
    },
  };
}

/**
 * A ServiceOffering as Cirrus would report it: its Service found, ready.
 *
 * @param namespace
 * @param name
 * @param parts
 * @param parts.spec
 * @param parts.port the Service's port
 * @param parts.consumers
 * @param parts.ownerReferences
 * @returns
 */
function fixtureOffering(
  namespace: string,
  name: string,
  parts: {
    spec: ServiceOffering["spec"];
    port: number;
    consumers?: NonNullable<ServiceOffering["status"]>["consumers"];
    ownerReferences?: ServiceOffering["metadata"]["ownerReferences"];
  },
): ServiceOffering {
  const host = `${parts.spec.service.name}.${namespace}.svc.cluster.local`;
  const scheme = parts.spec.protocol === "postgres" ? "postgresql" : (parts.spec.protocol ?? "http");
  return {
    apiVersion: "community-cloud.technology/v1alpha1",
    kind: "ServiceOffering",
    metadata: { name, namespace, generation: 1, creationTimestamp: CREATED, ownerReferences: parts.ownerReferences },
    spec: parts.spec,
    status: {
      host,
      port: parts.port,
      uri: `${scheme}://${host}:${parts.port}${parts.spec.path ?? ""}`,
      binding: { name: `${name}-binding` },
      consumers: parts.consumers ?? [],
      conditions: [{ type: "Ready", status: "True", reason: "Ready", lastTransitionTime: CREATED }],
    },
  };
}

/**
 * An OrganizationPlan.
 *
 * @param name
 * @param title
 * @param limits
 * @returns
 */
function fixturePlan(name: string, title: string, limits: OrganizationPlan["spec"]["limits"]): OrganizationPlan {
  return {
    apiVersion: API_VERSION,
    kind: "OrganizationPlan",
    metadata: { name, generation: 1, resourceVersion: "1", creationTimestamp: CREATED },
    spec: { title, limits },
  };
}

// One that's well, with someone still to join, and one Cirrus has
// trouble with
const FIXTURE_ORGANIZATIONS: Organization[] = [
  {
    apiVersion: API_VERSION,
    kind: "Organization",
    metadata: { name: "acme", generation: 2, resourceVersion: "1", creationTimestamp: CREATED },
    spec: {
      title: "Acme Ltd",
      plan: "small",
      limits: { storage: "100Gi" },
      namespaces: ["team-shop", "agency"],
      members: [
        { email: "ana@acme.example", role: "owner" },
        { email: "ben@acme.example", role: "member" },
        { email: "cat@acme.example", role: "viewer" },
      ],
    },
    status: {
      observedGeneration: 2,
      limits: {
        "requests.cpu": "4",
        "limits.memory": "8Gi",
        "requests.storage": "100Gi",
        "requests.nvidia.com/gpu": "0",
        "requests.amd.com/gpu": "0",
      },
      used: { "requests.cpu": "1250m", "limits.memory": "6656Mi", "requests.storage": "45Gi" },
      namespaces: [
        { name: "team-shop", state: "Ready" },
        { name: "agency", state: "Ready" },
      ],
      agentsNamespace: "cirrus-org-acme",
      groups: ["owner", "admin", "member", "viewer"].map((role) => ({ role, group: `k8s-org-acme-${role}` })),
      members: [
        { email: "ana@acme.example", role: "owner", state: "Joined" },
        { email: "ben@acme.example", role: "member", state: "Invited", invitedUntil: "2026-12-23T09:00:00Z" },
        { email: "cat@acme.example", role: "viewer", state: "Lapsed", invitedUntil: "2026-12-01T09:00:00Z" },
      ],
      conditions: [
        { type: "NamespacesReady", status: "True", reason: "Done", lastTransitionTime: CREATED },
        { type: "LimitsApplied", status: "True", reason: "Done", lastTransitionTime: CREATED },
        { type: "WithinLimits", status: "True", reason: "Within", lastTransitionTime: CREATED },
        { type: "Ready", status: "True", reason: "Ready", lastTransitionTime: CREATED },
      ],
    },
  },
  {
    apiVersion: API_VERSION,
    kind: "Organization",
    metadata: { name: "globex", generation: 1, resourceVersion: "1", creationTimestamp: CREATED },
    spec: { limits: { cpu: "2", memory: "4Gi" }, namespaces: ["sandbox"] },
    status: {
      observedGeneration: 1,
      limits: { "requests.cpu": "2", "limits.memory": "4Gi" },
      used: { "requests.cpu": "0", "limits.memory": "0" },
      namespaces: [
        {
          name: "sandbox",
          state: "Refused",
          message:
            "it was there already; label it community-cloud.technology/organization=globex to give it, and what's in it, to this organization",
        },
      ],
      conditions: [
        {
          type: "Ready",
          status: "False",
          reason: "NamespacesUnavailable",
          message:
            "sandbox: it was there already; label it community-cloud.technology/organization=globex to give it, and what's in it, to this organization",
          lastTransitionTime: CREATED,
        },
      ],
    },
  },
];

/**
 * An organization as Cirrus would leave it a moment after it's saved,
 * with every namespace given and everyone new invited. Nothing is
 * checked, so a real Cirrus may find fault with one this doesn't.
 *
 * @param organization
 * @returns
 */
function settledOrganization(organization: Organization): Organization {
  const { metadata, spec, status } = organization;
  const limits = { ...store().organizationPlans.get(spec.plan ?? "")?.spec.limits, ...spec.limits };
  const inForce = Object.fromEntries(
    [
      ["requests.cpu", limits.cpu],
      ["limits.memory", limits.memory],
      ["requests.storage", limits.storage],
      ["requests.nvidia.com/gpu", String(limits.nvidiaGpu ?? 0)],
      ["requests.amd.com/gpu", String(limits.amdGpu ?? 0)],
    ].filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    ...organization,
    status: {
      ...status,
      observedGeneration: metadata.generation,
      limits: inForce,
      used: Object.fromEntries(Object.keys(inForce).map((key) => [key, status?.used?.[key] ?? "0"])),
      namespaces: (spec.namespaces ?? []).map((name) => ({ name, state: "Ready" })),
      agentsNamespace: agentsNamespace(metadata.name),
      groups: ["owner", "admin", "member", "viewer"].map((role) => ({
        role,
        group: `k8s-org-${metadata.name}-${role}`,
      })),
      members: (spec.members ?? []).map(({ email, role }) => ({
        ...(status?.members?.find((each) => each.email === email.toLowerCase()) ?? {
          state: "Invited" as const,
          invitedUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        }),
        email: email.toLowerCase(),
        role,
      })),
      conditions: [{ type: "Ready", status: "True", reason: "Ready", lastTransitionTime: now() }],
    },
  };
}

// One for every namespace its organization has, and one for some
const FIXTURE_ORGANIZATION_AGENTS: OrganizationAgent[] = [
  {
    apiVersion: API_VERSION,
    kind: AGENT_KIND,
    metadata: {
      name: "claude",
      namespace: "cirrus-org-acme",
      generation: 1,
      resourceVersion: "1",
      creationTimestamp: CREATED,
      annotations: { [CREATED_BY_ANNOTATION]: "ana@acme.example" },
    },
    spec: {},
  },
  {
    apiVersion: API_VERSION,
    kind: AGENT_KIND,
    metadata: {
      name: "staging-bot",
      namespace: "cirrus-org-acme",
      generation: 1,
      resourceVersion: "1",
      creationTimestamp: CREATED,
      annotations: { [CREATED_BY_ANNOTATION]: "ana@acme.example" },
    },
    spec: { namespaces: ["agency"] },
  },
];

/**
 * The organization whose agents a namespace is kept for, if it's one.
 *
 * @param namespace
 * @returns
 */
function organizationOfAgents(namespace: string): Organization | undefined {
  return [...store().organizations.values()].find((each) => agentsNamespace(each.metadata.name) === namespace);
}

/**
 * An agent as Cirrus would leave it a moment after it's written: let
 * in to what it lists of its organization's namespaces, or to all of
 * them, and refused the rest.
 *
 * @param agent
 * @returns
 */
function settledAgent(agent: OrganizationAgent): OrganizationAgent {
  const organization = organizationOfAgents(agent.metadata.namespace ?? "");
  if (organization === undefined) return agent;
  const all = organization.spec.namespaces ?? [];
  const listed = agent.spec.namespaces ?? [];
  const refused = listed.filter((each) => !all.includes(each));
  return {
    ...agent,
    status: {
      observedGeneration: agent.metadata.generation,
      organization: organization.metadata.name,
      serviceAccount: agent.metadata.name,
      namespaces: (listed.length === 0 ? all : listed.filter((each) => all.includes(each))).toSorted(),
      refused: refused.map((name) => ({
        name,
        message: "it isn't one of the organization's namespaces that its people are let in to",
      })),
      conditions: [
        refused.length === 0
          ? { type: "Ready", status: "True", reason: "Done", lastTransitionTime: CREATED }
          : {
              type: "Ready",
              status: "False",
              reason: "NamespacesRefused",
              message: `not let in to ${refused.join(", ")}: only the organization's own namespaces can be given`,
              lastTransitionTime: CREATED,
            },
      ],
    },
  };
}

/**
 * The cluster as it starts.
 *
 * @returns
 */
function seed(): FixtureStore {
  const namespaces = [
    namespace("cc-office", {
      ...capabilityLabels("gateway", "buckets"),
      ...ISOLATED,
      "app.kubernetes.io/managed-by": "community-cloud",
    }),
    namespace("team-shop", {
      ...ISOLATED,
      [ORGANIZATION_LABEL]: "acme",
      ...capabilityLabels("gateway", "forgejo"),
      "placement.community-cloud.technology/region": "sea",
      "placement.community-cloud.technology/affinity": "required",
    }),
    namespace("sandbox"),
    // Each way of not being closed: never decided, left open by an
    // admin (and let in to the others), and closed to no effect
    namespace("legacy-tools"),
    namespace("backups", { [ISOLATION_LABEL]: "off", [TRUSTED_LABEL]: "true" }),
    namespace("agency", { ...ISOLATED, [ORGANIZATION_LABEL]: "acme" }),
    // The cluster's own, which lists leave out
    namespace("kube-system"),
    namespace("cert-manager"),
    namespace("cnpg-system"),
    namespace("seaweedfs"),
  ];

  const condition = (type: string, ok: boolean, reason: string, message = "") => ({
    type,
    status: ok ? ("True" as const) : ("False" as const),
    reason,
    message,
    observedGeneration: 1,
    lastTransitionTime: "2026-10-27T08:00:00Z",
  });

  const webapps: WebApplication[] = [
    {
      apiVersion: API_VERSION,
      kind: KIND,
      metadata: { name: "shop", namespace: "team-shop", generation: 1, creationTimestamp: CREATED, uid: "fixture-1" },
      spec: {
        image: { repository: "registry.gitlab.com/acme/shop", tag: "main" },
        replicas: 2,
        port: 3000,
        healthCheck: { path: "/healthz" },
        hostnames: ["shop.example.org"],
        postgres: {},
        connections: [
          { offering: "tracker", namespace: "cc-office", name: "projects" },
          { offering: "cache", namespace: "cc-office" },
        ],
        env: [
          { name: "NODE_ENV", value: "production" },
          { name: "STRIPE_KEY", valueFrom: { secretKeyRef: { name: "shop-stripe", key: "key" } } },
        ],
        resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "512Mi" } },
        migrations: { command: ["npm", "run", "migrate"], timeoutSeconds: 600 },
        source: {
          gitlab: {
            url: "https://gitlab.com",
            project: "acme/shop",
            ref: "main",
            tokenSecret: { name: "shop-gitlab-token", key: "token" },
            imageTag: "{commit_sha}",
          },
        },
      },
      status: {
        observedGeneration: 1,
        conditions: [
          condition("Provisioned", true, "Provisioned"),
          condition("WebhookRegistered", true, "Registered"),
          condition("ReleaseChecked", true, "Checked"),
          condition("RolledOut", true, "RolledOut"),
          condition("Healthy", true, "PodsReady"),
          condition("Ready", true, "Ready"),
        ],
        release: {
          commit: "9f2c1e4b7a",
          tag: "9f2c1e4b7a",
          digest: "sha256:4be2a1c0de",
          repository: "registry.gitlab.com/acme/shop",
        },
        deployedImage: "registry.gitlab.com/acme/shop@sha256:4be2a1c0de",
        deployedAt: "2026-10-27T08:41:00Z",
        url: "https://shop.example.org",
        webhook: { hookId: 4242, url: "https://cirrus.example.org/hooks/velvet-lantern-harbor-pebble-walnut" },
        lastChecked: "2026-10-27T08:55:00Z",
        // Its image's labels connect it to a service speaking OpenAI's
        // chat completions, wherever it's deployed
        detected: {
          image: "registry.gitlab.com/acme/shop@sha256:4be2a1c0de",
          labels: { "technology.community-cloud.connects": "llm=openai.chat-completions" },
          applied: [
            {
              field: "connections.llm",
              value: "cc-office/models",
              evidence: "image label",
              image: "registry.gitlab.com/acme/shop@sha256:4be2a1c0de",
              apis: ["openai.chat-completions"],
            },
          ],
        },
      },
    },
    {
      apiVersion: API_VERSION,
      kind: KIND,
      metadata: {
        name: "tracker",
        namespace: "cc-office",
        generation: 1,
        creationTimestamp: CREATED,
        uid: "fixture-2",
      },
      spec: {
        // No port: Cirrus reads it from the image
        image: { repository: "ghcr.io/acme/tracker", tag: "v1.2.0" },
        hostnames: ["tracker.example.org"],
        postgres: {},
        bucket: { quota: "20Gi" },
        rabbitmq: {},
        migrations: { command: ["./bin/docker-entrypoint-migrator.sh"] },
        volumes: [{ name: "attachments", mountPath: "/srv/attachments", size: "20Gi" }],
        offers: {
          title: "Tracker API",
          description: "Issues and milestones. Token auth: an API key from its settings, in X-API-Key.",
          path: "/api/v1",
          shareWith: ["team-shop"],
        },
      },
      status: {
        observedGeneration: 1,
        conditions: [
          condition("Provisioned", true, "Provisioned"),
          condition("RolledOut", false, "Migrating", "running tracker-migrate-7c1d for ghcr.io/acme/tracker:v1.2.0"),
          // The old image's pods, still serving while the migration runs
          condition("Healthy", true, "PodsReady"),
          condition("Ready", false, "NotReady"),
        ],
        port: 8000,
        imagePorts: [{ image: "ghcr.io/acme/tracker:v1.2.0", port: 8000 }],
        deployedImage: "ghcr.io/acme/tracker:v1.1.4",
        deployedAt: "2026-10-20T14:05:00Z",
        migrationJob: "tracker-migrate-7c1d",
        url: "https://tracker.example.org",
        // On a node without an NVIDIA card, for the form's warning
        volumes: [{ name: "attachments", claim: "tracker-attachments", node: "brahma" }],
      },
    },
    {
      apiVersion: API_VERSION,
      kind: KIND,
      // Asked to move its volume to a node with an NVIDIA card, and the
      // copy failed: back on the old one, waiting to be tried again
      metadata: {
        name: "trainer",
        namespace: "team-shop",
        generation: 2,
        creationTimestamp: CREATED,
        uid: "fixture-9",
      },
      spec: {
        image: { repository: "ghcr.io/acme/trainer", tag: "main" },
        port: 8080,
        gpu: { vendor: "nvidia" },
        volumes: [{ name: "data", mountPath: "/data", size: "20Gi", node: "guandi" }],
      },
      status: {
        observedGeneration: 2,
        conditions: [
          condition("Provisioned", true, "Provisioned"),
          condition(
            "VolumesPlaced",
            false,
            "MoveFailed",
            "Moving data to guandi failed, so it's still on cleverswing: rsync didn't get through after 30 tries",
          ),
          condition("RolledOut", true, "RolledOut"),
          condition("Healthy", true, "PodsReady"),
          condition("Ready", true, "Ready"),
        ],
        deployedImage: "ghcr.io/acme/trainer:main",
        volumes: [
          {
            name: "data",
            claim: "trainer-data",
            node: "cleverswing",
            moving: {
              to: "guandi",
              fromClaim: "trainer-data",
              toClaim: "trainer-data-2",
              phase: "Failed",
              message: "rsync didn't get through after 30 tries",
              started: CREATED,
            },
          },
        ],
      },
    },
    {
      apiVersion: API_VERSION,
      kind: KIND,
      metadata: { name: "files", namespace: "team-shop", generation: 1, creationTimestamp: CREATED, uid: "fixture-3" },
      spec: {
        image: { repository: "ghcr.io/acme/files", tag: "latest" },
        bucket: {},
        volumes: [
          { name: "uploads", mountPath: "/srv/files/uploads", size: "200Gi", type: "hdd" },
          { name: "thumbs", mountPath: "/srv/files/thumbs", size: "10Gi" },
          { name: "scratch", mountPath: "/tmp/scratch", size: "512Mi", type: "ram" },
        ],
      },
      status: {
        observedGeneration: 1,
        conditions: [
          condition(
            "Provisioned",
            false,
            "Blocked",
            "namespace team-shop isn't labelled storage.community-cloud.technology/buckets=true, so it can't have buckets",
          ),
          condition("RolledOut", false, "WaitingForDependencies"),
          condition("Ready", false, "NotReady"),
        ],
      },
    },
    {
      apiVersion: API_VERSION,
      kind: KIND,
      // Rolled out, then one of its pods started crash looping, and its
      // token can't register a webhook: degraded, and polling only
      metadata: { name: "api", namespace: "team-shop", generation: 1, creationTimestamp: CREATED, uid: "fixture-5" },
      spec: {
        image: { repository: "registry.gitlab.com/acme/api", tag: "main" },
        replicas: 2,
        port: 8080,
        gpu: { vendor: "amd" },
        source: {
          gitlab: {
            project: "acme/api",
            tokenSecret: { name: "shop-gitlab-token", key: "token" },
            imageTag: "{short_sha}",
          },
        },
      },
      status: {
        observedGeneration: 1,
        conditions: [
          condition("Provisioned", true, "Provisioned"),
          condition(
            "WebhookRegistered",
            false,
            "NotRegistered",
            "forge: saving the webhook on acme/api was refused (403 Forbidden): the token's scope allows it, but its user doesn't: it needs the Maintainer role on the project, or above. GitLab said: 403 Forbidden",
          ),
          condition("ReleaseChecked", true, "Checked"),
          condition("RolledOut", true, "RolledOut"),
          condition(
            "Healthy",
            false,
            "PodsDegraded",
            "1 of 2 pods ready. api-5d8f7c9b4-x2kqp: CrashLoopBackOff (last OOMKilled, exit code 137)",
          ),
          condition("Ready", true, "Ready"),
        ],
        release: {
          commit: "c41e9a02",
          tag: "c41e9a02",
          digest: "sha256:91ab77e0f3",
          repository: "registry.gitlab.com/acme/api",
        },
        deployedImage: "registry.gitlab.com/acme/api@sha256:91ab77e0f3",
        deployedAt: "2026-10-26T16:30:00Z",
        port: 8080,
        lastChecked: "2026-10-27T08:50:00Z",
      },
    },
    {
      apiVersion: API_VERSION,
      kind: KIND,
      metadata: { name: "notes", namespace: "sandbox", generation: 1, creationTimestamp: CREATED, uid: "fixture-4" },
      spec: { image: { repository: "ghcr.io/acme/notes", tag: "0.1.0" } },
    },
  ];

  // A copy of the shop that takes each new image first, a commit ahead
  // of it, so there's something to promote
  webapps.push({
    apiVersion: API_VERSION,
    kind: KIND,
    metadata: {
      name: "shop-staging",
      namespace: "team-shop",
      generation: 1,
      creationTimestamp: CREATED,
      uid: "fixture-shop-staging",
    },
    spec: {
      environment: { of: "shop", name: "staging" },
      image: { repository: "registry.gitlab.com/acme/shop", tag: "main" },
      port: 3000,
      hostnames: ["staging.shop.example.org"],
      postgres: {},
      source: {
        gitlab: {
          url: "https://gitlab.com",
          project: "acme/shop",
          ref: "main",
          tokenSecret: { name: "shop-gitlab-token", key: "token" },
          imageTag: "{commit_sha}",
        },
      },
    },
    status: {
      observedGeneration: 1,
      conditions: [
        condition("Separated", true, "Separated"),
        condition("SignInRequired", true, "Required", "people in k8s-org-acme-owner can open it, once signed in"),
        condition("Provisioned", true, "Provisioned"),
        condition("WebhookRegistered", true, "Registered"),
        condition("ReleaseChecked", true, "Checked"),
        condition("RolledOut", true, "RolledOut"),
        condition("Healthy", true, "PodsReady"),
        condition("Ready", true, "Ready"),
      ],
      release: {
        commit: "b71d03c95e",
        tag: "b71d03c95e",
        digest: "sha256:7c09f3ab21",
        repository: "registry.gitlab.com/acme/shop",
      },
      deployedImage: "registry.gitlab.com/acme/shop@sha256:7c09f3ab21",
      deployedAt: "2026-10-27T08:20:00Z",
      url: "https://staging.shop.example.org",
      lastChecked: "2026-10-27T08:55:00Z",
    },
  });

  return {
    agents: new Map([["team-shop/deploy-bot", { name: "deploy-bot", createdAt: CREATED, createdBy: "fixtures" }]]),
    namespaces: new Map(namespaces.map((ns) => [ns.metadata.name, ns])),
    webapps: new Map(webapps.map((app) => [key(app.metadata.namespace ?? "", app.metadata.name), app])),
    secrets: new Map<string, FixtureSecret>([
      [
        "cc-office/methods-s3",
        {
          type: "Opaque",
          data: { accessKey: "FXMETHODS00000000001", secretKey: "fixture-secret-for-methods" },
          creationTimestamp: CREATED,
        },
      ],
      // What Cirrus made for two applications' own services. The
      // tracker's bucket keys are left out, as while SeaweedFS is still
      // making them.
      [
        "team-shop/shop-postgres",
        {
          type: "Opaque",
          data: {
            DATABASE_URL: "postgres://shop:fixture-not-a-real-password@cc-postgres-rw.team-shop.svc:5432/shop",
            PGDATABASE: "shop",
            PGHOST: "cc-postgres-rw.team-shop.svc",
            PGPASSWORD: "fixture-not-a-real-password",
            PGPORT: "5432",
            PGUSER: "shop",
          },
          creationTimestamp: CREATED,
        },
      ],
      [
        "cc-office/tracker-postgres",
        {
          type: "Opaque",
          data: {
            DATABASE_URL: "postgres://tracker:fixture-not-a-real-password@cc-postgres-rw.cc-office.svc:5432/tracker",
            PGDATABASE: "tracker",
            PGHOST: "cc-postgres-rw.cc-office.svc",
            PGPASSWORD: "fixture-not-a-real-password",
            PGPORT: "5432",
            PGUSER: "tracker",
          },
          creationTimestamp: CREATED,
        },
      ],
      [
        "cc-office/tracker-rabbitmq",
        {
          type: "Opaque",
          data: {
            AMQP_URL:
              "amqp://cc-office-tracker:fixture-not-a-real-password@rabbitmq.cc-office.svc:5672/cc-office-tracker",
            RABBITMQ_HOST: "rabbitmq.cc-office.svc",
            RABBITMQ_PASSWORD: "fixture-not-a-real-password",
            RABBITMQ_PORT: "5672",
            RABBITMQ_USERNAME: "cc-office-tracker",
            RABBITMQ_VHOST: "cc-office-tracker",
          },
          creationTimestamp: CREATED,
        },
      ],
      [
        `team-shop/${SHARED_ENV}`,
        {
          type: "Opaque",
          data: { SENDGRID_API_KEY: "SG.fixture-not-a-real-key" },
          labels: { [ENV_LABEL]: "namespace" },
          creationTimestamp: CREATED,
        },
      ],
      [
        "team-shop/shop-gitlab-token",
        {
          type: "Opaque",
          data: { token: "glpat-fixture" },
          labels: { [CONNECTION_LABEL]: "true" },
          annotations: { [URL_ANNOTATION]: "https://gitlab.com" },
          creationTimestamp: CREATED,
        },
      ],
      fixtureForgejoConnection("team-shop"),
      [
        "team-shop/pull-registry-gitlab-com",
        {
          type: "kubernetes.io/dockerconfigjson",
          // Made by hand, so without Meteorologist's annotation: the
          // form has to read the registry out of it
          data: { ".dockerconfigjson": JSON.stringify({ auths: { "https://registry.gitlab.com": {} } }) },
          creationTimestamp: CREATED,
        },
      ],
      [
        `${DNS_NAMESPACE}/cirrus-dns-acme`,
        { type: "Opaque", data: { CF_API_TOKEN: "fixture" }, creationTimestamp: CREATED },
      ],
      [
        "cc-office/projectsend-admin",
        {
          type: "kubernetes.io/basic-auth",
          data: { username: "fixture", password: "correct horse battery staple" },
          creationTimestamp: CREATED,
        },
      ],
      [
        "cc-office/picoclaw-launcher",
        {
          type: "kubernetes.io/basic-auth",
          data: { username: "fixture", password: "pc-fixture-token" },
          creationTimestamp: CREATED,
        },
      ],
    ]),
    dnsProviders: new Map([
      [
        "acme",
        {
          apiVersion: DNS_API_VERSION,
          kind: DNS_KIND,
          metadata: { name: "acme", generation: 1, creationTimestamp: CREATED },
          spec: {
            provider: "cloudflare",
            domains: ["example.org"],
            namespaces: ["cc-office", "team-shop"],
            credentialsSecret: "cirrus-dns-acme",
            policy: "sync",
          },
          status: {
            observedGeneration: 1,
            conditions: [condition("Ready", true, "Ready")],
            instances: [
              { namespace: "cc-office", deployment: "cirrus-dns-acme-cc-office", ready: true },
              { namespace: "team-shop", deployment: "cirrus-dns-acme-team-shop", ready: true },
            ],
          },
        },
      ],
    ]),
    quotas: new Map([
      [
        "sandbox/community-cloud",
        {
          metadata: { name: "community-cloud", namespace: "sandbox" },
          spec: { hard: { "requests.cpu": "1", "limits.memory": "2Gi", "requests.storage": "10Gi" } },
          status: {
            hard: { "requests.cpu": "1", "limits.memory": "2Gi", "requests.storage": "10Gi" },
            used: { "requests.cpu": "100m", "limits.memory": "256Mi", "requests.storage": "0" },
          },
        },
      ],
    ]),
    limitRanges: new Map([
      [
        "sandbox/community-cloud",
        {
          metadata: { name: "community-cloud", namespace: "sandbox" },
          spec: {
            limits: [
              {
                type: "Container",
                default: { memory: "512Mi" },
                defaultRequest: { cpu: "100m", memory: "128Mi" },
              },
            ],
          },
        },
      ],
    ]),
    serviceAccounts: new Map(
      namespaces.map((ns) => [
        key(ns.metadata.name, "default"),
        {
          metadata: { name: "default", namespace: ns.metadata.name },
          ...(ns.metadata.name === "team-shop" ? { imagePullSecrets: [{ name: "pull-registry-gitlab-com" }] } : {}),
        },
      ]),
    ),
    postgres: new Map([
      ["team-shop/cirrus-postgres", postgres("team-shop", "Cluster in healthy state", 1)],
      ["cc-office/cirrus-postgres", postgres("cc-office", "Setting up primary", 0)],
    ]),
    certificates: new Map([
      ["team-shop/shop-tls", certificate("team-shop", "shop", { type: "Ready", status: "True", reason: "Ready" })],
      [
        "cc-office/tracker-tls",
        certificate("cc-office", "tracker", {
          type: "Issuing",
          status: "False",
          reason: "Failed",
          message:
            'The certificate request has failed to complete and will be retried: Failed to wait for order resource "tracker-tls-1-1" to become ready: order is in "invalid" state',
        }),
      ],
    ]),
    configMaps: new Map([
      ...[
        packageRecord({
          name: "authentik",
          namespace: "cc-office",
          chartVersion: "2026.5.6",
          rollout: [],
          updated: CREATED,
          app: {
            title: "Authentik",
            url: "https://auth.example.test/",
            signIn: "own",
            admin: {
              how: "The administrator, akadmin, is given a password on Authentik's initial setup page, /if/flow/initial-setup/, the first time it's opened. Anyone in the authentik Admins group administers it too.",
            },
          },
        }),
        packageRecord({
          name: "projectsend",
          namespace: "cc-office",
          rollout: ["statefulset/redis", "deployment/projectsend"],
          updated: CREATED,
          app: {
            title: "ProjectSend",
            url: "https://files.example.test/",
            signIn: "authentik",
            admin: {
              secret: { namespace: "cc-office", name: "projectsend-admin", key: "password" },
              login: "admin@example.test",
            },
            note: "The administrator can also sign in through Authentik, with an Authentik account that has the same address.",
          },
        }),
        packageRecord({
          name: "twenty",
          namespace: "cc-office",
          rollout: ["deployment/twenty-server", "deployment/twenty-worker"],
          updated: CREATED,
          app: {
            title: "Twenty",
            url: "https://crm.example.test/",
            signIn: "own",
            admin: {
              how: "The first person to sign up makes the workspace, and administers it. They invite everyone else from its settings.",
            },
          },
        }),
        packageRecord({
          name: "picoclaw",
          namespace: "cc-office",
          rollout: ["deployment/picoclaw", "deployment/picoclaw-gate"],
          updated: CREATED,
          app: {
            title: "Picoclaw",
            url: "https://agent.example.test/",
            signIn: "gate",
            admin: { secret: { namespace: "cc-office", name: "picoclaw-launcher", key: "password" } },
          },
        }),
        withForge(
          packageRecord({
            name: "forgejo",
            namespace: "cc-office",
            rollout: ["deployment/forgejo"],
            updated: CREATED,
            app: {
              title: "Forgejo",
              url: `${FIXTURE_FORGEJO.url}/`,
              signIn: "authentik",
              admin: {
                secret: { namespace: "cc-office", name: "forgejo-admin", key: "password" },
                login: "admin@example.test",
              },
            },
          }),
        ),
        // Not an application, so not on the Office page
        packageRecord({ name: "cert-manager", namespace: "cert-manager", chartVersion: "v1.19.1", rollout: [] }),
      ].map((each): [string, ConfigMap] => [key(RECORD_NAMESPACE, each.metadata.name), each]),
      // What Cirrus says each can have. sandbox has none, as if Cirrus
      // were from before it reported, so nothing is held back there.
      ...[
        capabilitiesFor(
          "team-shop",
          {
            bucket:
              'This namespace can\'t have buckets until a person gives it the label storage.community-cloud.technology/buckets="true" (the Buckets capability in Meteorologist).',
          },
          [
            { name: "SMTP_HOST", kind: "plain", value: "smtp.example.org" },
            { name: "SMTP_PORT", kind: "plain", value: "587" },
            { name: "SENDGRID_API_KEY", kind: "secret" },
          ],
          fixtureForgeReport("team-shop"),
        ),
        capabilitiesFor("cc-office", {}),
        capabilitiesFor("legacy-tools", {}),
        capabilitiesFor("backups", {}),
        capabilitiesFor("agency", {}),
        {
          metadata: { name: SHARED_ENV, namespace: "team-shop", labels: { [ENV_LABEL]: "namespace" } },
          data: { SMTP_HOST: "smtp.example.org", SMTP_PORT: "587" },
        },
      ].map((each): [string, ConfigMap] => [key(each.metadata.namespace ?? "", each.metadata.name), each]),
    ]),
    organizationPlans: new Map(
      [
        fixturePlan("small", "Small", { cpu: "4", memory: "8Gi", storage: "50Gi" }),
        fixturePlan("large", "Large", { cpu: "32", memory: "128Gi", storage: "1Ti", nvidiaGpu: 1 }),
      ].map((each) => [each.metadata.name, each]),
    ),
    organizations: new Map(FIXTURE_ORGANIZATIONS.map((each) => [each.metadata.name, copy(each)])),
    organizationAgents: new Map(
      FIXTURE_ORGANIZATION_AGENTS.map((each) => [key(each.metadata.namespace ?? "", each.metadata.name), copy(each)]),
    ),
    buckets: new Map(
      [
        fixtureBucket("cc-office", "authentik", {
          labels: { "app.kubernetes.io/managed-by": "community-cloud" },
          spec: {
            access: [{ user: "authentik", actions: ["Read", "Write", "List", "Tagging"] }],
            quota: { size: "20Gi", enforce: true },
            anonymousRead: true,
          },
          status: { usage: { sizeBytes: 563160, objectCount: 41 } },
        }),
        fixtureBucket("cc-office", "methods", {
          labels: { "app.kubernetes.io/managed-by": "community-cloud" },
          spec: {
            access: [{ user: "methods", actions: ["Read", "Write", "List", "Tagging"] }],
            quota: { size: "20Gi", enforce: true },
          },
          status: { usage: { sizeBytes: 4975208, objectCount: 230 } },
        }),
        fixtureBucket("cc-office", "cc-office-tracker", {
          ownerReferences: [
            { apiVersion: "community-cloud.technology/v1alpha1", kind: "WebApplication", name: "tracker" },
          ],
          spec: {
            name: "cc-office-tracker",
            access: [{ user: "cc-office-tracker", actions: ["Read", "Write", "List", "Tagging"] }],
            quota: { size: "20Gi", enforce: true },
          },
          status: { usage: { sizeBytes: 15.2 * 1024 ** 3, objectCount: 18210 } },
        }),
        fixtureBucket("cc-office", "archive", {
          spec: {
            name: "cc-office-archive",
            access: [{ user: "reporting", actions: ["Read", "List"] }],
            versioning: "Enabled",
            objectLock: true,
            reclaimPolicy: "Retain",
            placement: { replication: "001" },
          },
          status: {
            phase: "Failed",
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: "CreateFailed",
                message: "object lock needs a bucket made with it from the start",
                lastTransitionTime: CREATED,
              },
            ],
          },
        }),
        fixtureBucket("seaweedfs", "toadbase", {
          spec: { access: [{ user: "anvAdmin", actions: ["Admin"] }] },
          status: { usage: { sizeBytes: 5433028304, objectCount: 1204 } },
        }),
      ].map((each) => [key(each.metadata.namespace ?? "", each.metadata.name), each]),
    ),
    s3Identities: [
      fixtureIdentity("cc-office", "authentik", { labels: { "app.kubernetes.io/managed-by": "community-cloud" } }),
      fixtureIdentity("cc-office", "methods", { labels: { "app.kubernetes.io/managed-by": "community-cloud" } }),
      fixtureIdentity("cc-office", "cc-office-tracker", {
        ownerReferences: [
          { apiVersion: "community-cloud.technology/v1alpha1", kind: "WebApplication", name: "tracker" },
        ],
      }),
      fixtureIdentity("cc-office", "reporting", {
        spec: { account: { displayName: "Reporting jobs", email: "ops@example.test" } },
      }),
      fixtureIdentity("seaweedfs", "anvadmin", { spec: { name: "anvAdmin" } }),
      fixtureIdentity("seaweedfs", "old-backups", { spec: { disabled: true } }),
    ],
    // One proved, one still waiting for its record, and one whose
    // record has gone
    domains: [
      fixtureDomain("team-shop", "shop.example.org", "verified"),
      fixtureDomain("team-shop", "acme-outdoors.example", "pending"),
      fixtureDomain("team-shop", "old-shop.example", "missing"),
    ],
    offerings: [
      fixtureOffering("cc-office", "tracker", {
        ownerReferences: [{ kind: "WebApplication", name: "tracker" }],
        spec: {
          title: "Tracker API",
          description: "Issues and milestones. Token auth: an API key from its settings, in X-API-Key.",
          protocol: "http",
          service: { name: "tracker", port: "http" },
          path: "/api/v1",
          shareWith: ["team-shop"],
        },
        port: 8000,
        consumers: [{ namespace: "team-shop", name: "shop", allowed: true }],
      }),
      fixtureOffering("cc-office", "cache", {
        spec: {
          title: "Shared Redis",
          description:
            "Redis for caches and sessions. Nothing in it is kept, and keys should be prefixed with your app's name.",
          protocol: "redis",
          service: { name: "redis" },
          shareWith: ["team-shop"],
          secret: "redis-password",
        },
        port: 6379,
        consumers: [{ namespace: "team-shop", name: "shop", allowed: true }],
      }),
      fixtureOffering("cc-office", "models", {
        spec: {
          title: "Local models",
          description:
            "Language models on the cluster's GPU, behind one OpenAI-compatible API. GET /models lists them.",
          protocol: "http",
          service: { name: "models" },
          path: "/v1",
          apis: [{ name: "openai.chat-completions" }, { name: "openai.embeddings" }, { name: "rerank" }],
          shareWith: ["team-shop"],
        },
        port: 80,
      }),
      fixtureOffering("cc-office", "mariadb", {
        spec: {
          title: "Shared MariaDB",
          description: "MySQL-compatible, for applications that need it. Ask for a database and user first.",
          protocol: "mysql",
          service: { name: "cc-mariadb" },
          secret: "mariadb-app",
        },
        port: 3306,
      }),
    ],
    s3Credentials: [
      fixtureCredentials("cc-office", "authentik", "authentik", "authentik-s3", "FXAUTHENTIK000000001"),
      fixtureCredentials("cc-office", "methods", "methods", "methods-s3", "FXMETHODS00000000001"),
      fixtureCredentials("cc-office", "cc-office-tracker", "cc-office-tracker", "tracker-s3", "FXTRACKER0000000001"),
      {
        ...fixtureCredentials("seaweedfs", "anvadmin", "anvadmin", "seaweedfs-legacy-anvadmin", "FXANVADMIN000000001"),
        secretNamespace: "community-cloud",
        reclaimPolicy: "Retain",
      },
    ],
    workloads: new Map(
      [
        workload("statefulset", "redis", 1),
        workload("deployment", "projectsend", 1),
        workload("deployment", "twenty-server", 1),
        workload("deployment", "twenty-worker", 1, 2),
        workload("deployment", "picoclaw", 0),
        workload("deployment", "picoclaw-gate", 1),
      ].map((each) => [key(each.namespace, `${each.kind}/${each.name}`), each]),
    ),
    regions: ["eur", "sea"],
    version: 100,
  };
}

/**
 * How an application is filed in the store.
 *
 * @param namespace
 * @param name
 * @returns
 */
function key(namespace: string, name: string): string {
  return `${namespace}/${name}`;
}

/**
 * Labels or annotations with a merge patch applied: null removes.
 *
 * @param current
 * @param patch
 * @returns
 */
function merged(
  current: Record<string, string> | undefined,
  patch: Record<string, string | null>,
): Record<string, string> {
  const result = { ...current };
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[name];
    } else {
      result[name] = value;
    }
  }
  return result;
}

/**
 * What's in one namespace of a store map, or in all of them.
 *
 * @param map
 * @param namespace
 * @returns
 */
function inNamespace<T extends { metadata: { namespace?: string } }>(map: Map<string, T>, namespace?: string): T[] {
  return [...map.values()].filter((item) => namespace === undefined || item.metadata.namespace === namespace);
}

// The cluster's own Forgejo, as fixtures has it
const FIXTURE_FORGEJO = {
  url: "https://git.example.org",
  apiUrl: "http://forgejo.cc-office.svc.cluster.local:3000",
  registry: "git.example.org",
};

/**
 * A package record with the forge block the installer gives Forgejo's.
 *
 * @param record
 * @returns
 */
function withForge(record: ConfigMap): ConfigMap {
  const text = record.data?.[RECORD_KEY] ?? "{}";
  const forge = {
    kind: "forgejo",
    url: `${FIXTURE_FORGEJO.url}/`,
    apiUrl: `${FIXTURE_FORGEJO.apiUrl}/`,
    registry: FIXTURE_FORGEJO.registry,
    admin: { secret: { namespace: "cc-office", name: "forgejo-admin", key: "password" }, username: "forgejo-admin" },
  };
  return { ...record, data: { [RECORD_KEY]: JSON.stringify({ ...JSON.parse(text), forge }) } };
}

/**
 * The connection Cirrus makes for a namespace with the Forgejo
 * capability.
 *
 * @param namespace
 * @returns
 */
function fixtureForgejoConnection(namespace: string): [string, FixtureSecret] {
  return [
    key(namespace, FORGEJO_BUILTIN_CONNECTION),
    {
      type: "Opaque",
      data: { token: "forgejo-fixture-token", username: `cirrus-${namespace}` },
      labels: { [FORGEJO_CONNECTION_LABEL]: "true", "app.kubernetes.io/managed-by": "cirrus" },
      annotations: {
        [FORGE_ANNOTATION]: "forgejo",
        [FORGEJO_URL_ANNOTATION]: FIXTURE_FORGEJO.url,
        [FORGEJO_BUILTIN_ANNOTATION]: "true",
        [FORGEJO_ORG_ANNOTATION]: namespace,
        [FORGEJO_REGISTRY_ANNOTATION]: FIXTURE_FORGEJO.registry,
      },
      creationTimestamp: CREATED,
    },
  ];
}

/**
 * What Cirrus reports once it's set a namespace up on Forgejo.
 *
 * @param namespace
 * @returns
 */
function fixtureForgeReport(namespace: string): ForgeReport {
  return {
    kind: "forgejo",
    url: FIXTURE_FORGEJO.url,
    organization: namespace,
    registry: FIXTURE_FORGEJO.registry,
    connection: FORGEJO_BUILTIN_CONNECTION,
    ready: true,
    builds: { ready: true, placement: "shared", apparmor: "unconfined" },
  };
}

// The domains each namespace holds: cc-office the cluster's own, by
// its annotation, less the part team-shop proved for itself
const FIXTURE_HELD: Record<string, NonNullable<Capabilities["domains"]>["held"]> = {
  "cc-office": [{ domain: "example.org", source: "granted", except: ["shop.example.org"] }],
  "team-shop": [
    { domain: "old-shop.example", source: "verified" },
    { domain: "shop.example.org", source: "verified" },
  ],
};

// What each namespace's isolation label starts as, where it isn't "on"
const FIXTURE_ISOLATION: Record<string, "off" | "unlabelled"> = { "legacy-tools": "unlabelled", backups: "off" };

/**
 * Cirrus's report on whether a namespace is closed, for its label.
 * agency's never takes, to show what that looks like.
 *
 * @param namespace
 * @param label
 * @returns
 */
function fixtureIsolation(namespace: string, label: string): NonNullable<Capabilities["isolation"]> {
  if (label === "on") {
    return namespace === "agency"
      ? { state: "failed", reason: "Its policy couldn't be written: admission webhook denied the request" }
      : { state: "closed" };
  }
  return {
    state: "open",
    reason:
      label === "off"
        ? `The namespace is labelled ${ISOLATION_LABEL}="off", so any pod in the cluster can reach it.`
        : `The namespace isn't labelled ${ISOLATION_LABEL}="on", so any pod in the cluster can reach it.`,
  };
}

/**
 * A cirrus-capabilities ConfigMap, as Cirrus writes it, with
 * everything available but the services given, which aren't for the
 * reason given, and hard disks, which this cluster hasn't got.
 *
 * @param namespace
 * @param missing reasons, by service
 * @returns
 */
function capabilitiesFor(
  namespace: string,
  missing: Partial<Record<(typeof SERVICES)[number], string>>,
  shared: NonNullable<Capabilities["shared"]> = [],
  forge?: ForgeReport,
): ConfigMap {
  const availability = (service: (typeof SERVICES)[number]) =>
    missing[service] === undefined ? { available: true } : { available: false, reason: missing[service] };
  const report: Capabilities = {
    version: 1,
    namespace,
    services: {
      postgres: availability("postgres"),
      rabbitmq: availability("rabbitmq"),
      bucket: availability("bucket"),
    },
    storage: [
      {
        type: "fast",
        storageClass: "cc-local-ssd-fast",
        available: true,
        nodes: ["brahma", "cleverswing", "guandi", "mamoru-bkk"],
      },
      { type: "sata", storageClass: "cc-local-ssd-sata", available: true, nodes: [] },
      { type: "hdd", storageClass: "cc-local-hdd", available: false, nodes: ["guandi", "krishna"] },
      { type: "ram", available: true },
    ],
    ingress: { available: true, reason: "A person gives an application its hostnames, in Meteorologist." },
    egress: { restricted: false },
    isolation: fixtureIsolation(namespace, FIXTURE_ISOLATION[namespace] ?? "on"),
    domains: { ownership: "enforce", held: FIXTURE_HELD[namespace] ?? [] },
    offerings: [
      { name: "tracker", namespace: "cc-office", title: "Tracker API", protocol: "http", ready: true },
      { name: "cache", namespace: "cc-office", title: "Shared Redis", protocol: "redis", ready: true },
      {
        name: "models",
        namespace: "cc-office",
        title: "Local models",
        protocol: "http",
        apis: ["openai.chat-completions", "openai.embeddings", "rerank"],
        ready: true,
      },
    ],
    shared,
    ...(forge !== undefined ? { forge } : {}),
    gpus: [
      {
        vendor: "nvidia",
        resource: "nvidia.com/gpu",
        cards: 8,
        inUse: 2,
        regions: ["sea"],
        nodes: ["guandi", "mamoru-bkk"],
        available: true,
      },
      {
        vendor: "amd",
        resource: "amd.com/gpu",
        cards: 1,
        inUse: 1,
        regions: ["sea"],
        nodes: ["cleverswing"],
        available: true,
        reason:
          "All 1 in use. An AMD card is one pod's at a time, so another copy waits until a pod holding one stops.",
      },
    ],
  };
  return {
    metadata: { name: CAPABILITIES_CONFIG_MAP, namespace, labels: { "app.kubernetes.io/managed-by": "cirrus" } },
    data: { [CAPABILITIES_KEY]: JSON.stringify(report, null, 2) },
  };
}

/**
 * The store, made on first use.
 *
 * @returns
 */
function store(): FixtureStore {
  const holder = globalThis as typeof globalThis & { __meteorologistFixtures?: FixtureStore };
  // A store from before this module last changed shape is started
  // again rather than read half-formed
  if (holder.__meteorologistFixtures?.organizationAgents === undefined) {
    holder.__meteorologistFixtures = seed();
  }
  return holder.__meteorologistFixtures;
}

/**
 * Now, as the API server writes times.
 *
 * @returns
 */
function now(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

/**
 * A copy, so callers can't change the store by changing what they got.
 *
 * @param value
 * @returns
 */
function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * A namespace from the store, or the 404 the API server would give.
 *
 * @param name
 * @returns
 */
function requireNamespace(name: string): Namespace {
  const found = store().namespaces.get(name);
  if (found === undefined) {
    throw new KubeError(404, `namespaces "${name}" not found`, "NotFound");
  }
  return found;
}

/**
 * The client as someone would have it who's been given the "edit" role
 * in some namespaces and nothing else: the shape of what RBAC lets
 * them do, including the 403s for anything cluster-wide.
 *
 * @param client
 * @param allowed the namespaces they have access to
 * @returns
 */
export function limitedToNamespaces(client: KubeClient, allowed: string[]): KubeClient {
  const refuse = (resource: string, namespace?: string): never => {
    const where = namespace === undefined ? "at the cluster scope" : `in the namespace "${namespace}"`;
    throw new KubeError(403, `${resource} is forbidden: User "fixture" cannot do that ${where}`, "Forbidden");
  };
  const within = (resource: string, namespace: string | undefined) => {
    if (namespace === undefined || !allowed.includes(namespace)) {
      refuse(resource, namespace);
    }
  };
  // A read that takes an optional namespace, refused without one
  const scoped =
    <T>(resource: string, read: (namespace?: string) => Promise<T>) =>
    async (namespace?: string) => {
      within(resource, namespace);
      return read(namespace);
    };

  return {
    ...client,
    canI: async ({ verb, resource, group, namespace }) =>
      namespace !== undefined &&
      allowed.includes(namespace) &&
      // What the "edit" role has, as Cirrus's aggregated roles extend it
      (resource === "secrets" || (group === GROUP && resource === PLURAL)) &&
      verb !== "impersonate",
    listNamespaces: async () => refuse("namespaces"),
    getNamespace: async (name) => {
      within("namespaces", name);
      return client.getNamespace(name);
    },
    patchNamespaceLabels: async (name) => refuse("namespaces", name),
    patchNamespaceAnnotations: async (name) => refuse("namespaces", name),
    createNamespace: async () => refuse("namespaces"),
    listRegions: async () => refuse("nodes"),
    getClusterUsage: async () => refuse("nodes"),
    listMapNodes: async () => refuse("nodes"),
    listDnsProviders: async () => refuse("dnsproviders"),
    applyResourceQuota: async (quota) => refuse("resourcequotas", quota.metadata.namespace),
    applyLimitRange: async (limitRange) => refuse("limitranges", limitRange.metadata.namespace),
    listResourceQuotas: scoped("resourcequotas", client.listResourceQuotas),
    listPostgresClusters: scoped("clusters", client.listPostgresClusters),
    listCertificates: scoped("certificates", client.listCertificates),
    listWebApplications: scoped("webapplications", client.listWebApplications),
    listConfigMaps: async (namespace, labelSelector) => {
      within("configmaps", namespace);
      return client.listConfigMaps(namespace, labelSelector);
    },
    listConfigMapsNamed: async (name, namespace) => {
      within("configmaps", namespace);
      return client.listConfigMapsNamed(name, namespace);
    },
    getConfigMap: async (namespace, name) => {
      within("configmaps", namespace);
      return client.getConfigMap(namespace, name);
    },
    saveConfigMap: async (configMap) => {
      within("configmaps", configMap.metadata.namespace);
      return client.saveConfigMap(configMap);
    },
    listWorkloads: async (namespace) => {
      within("deployments", namespace);
      return client.listWorkloads(namespace);
    },
    listAgents: async (namespace) => {
      within("serviceaccounts", namespace);
      return client.listAgents(namespace);
    },
    // "edit" can't bind roles, so can't make agents
    createAgent: async (namespace) => refuse("rolebindings", namespace),
    requestAgentToken: async (namespace) => refuse("serviceaccounts/token", namespace),
    deleteAgent: async (namespace) => refuse("serviceaccounts", namespace),
    // An organization's agents are its owners', in a namespace nobody
    // is given with "edit"
    listOrganizationAgents: async (namespace) => refuse("organizationagents", namespace),
    getOrganizationAgent: async (namespace) => refuse("organizationagents", namespace),
    createOrganizationAgent: async (agent) => refuse("organizationagents", agent.metadata.namespace),
    setOrganizationAgentNamespaces: async (namespace) => refuse("organizationagents", namespace),
    requestOrganizationAgentToken: async (namespace) => refuse("serviceaccounts/token", namespace),
    deleteOrganizationAgent: async (namespace) => refuse("organizationagents", namespace),
    listSecretKeys: async (namespace, name) => {
      within("secrets", namespace);
      return client.listSecretKeys(namespace, name);
    },
    patchEnvironmentSecret: async (namespace, name, changes, labels, owner) => {
      within("secrets", namespace);
      return client.patchEnvironmentSecret(namespace, name, changes, labels, owner);
    },
    listSecrets: async (namespace) => {
      within("secrets", namespace);
      return client.listSecrets(namespace);
    },
    listOrganizations: async () => refuse("organizations"),
    getOrganization: async () => refuse("organizations"),
    createOrganization: async () => refuse("organizations"),
    replaceOrganization: async () => refuse("organizations"),
    deleteOrganization: async () => refuse("organizations"),
    listOrganizationPlans: async () => refuse("organizationplans"),
    getOrganizationPlan: async () => refuse("organizationplans"),
    createOrganizationPlan: async () => refuse("organizationplans"),
    replaceOrganizationPlan: async () => refuse("organizationplans"),
    deleteOrganizationPlan: async () => refuse("organizationplans"),
    listBuckets: scoped("buckets", client.listBuckets),
    listDomains: async (namespace) => {
      within("domains", namespace);
      return client.listDomains(namespace);
    },
    createDomain: async (domain) => {
      within("domains", domain.metadata.namespace);
      return client.createDomain(domain);
    },
    deleteDomain: async (namespace, name) => {
      within("domains", namespace);
      return client.deleteDomain(namespace, name);
    },
    listServiceOfferings: scoped("serviceofferings", client.listServiceOfferings),
    getServiceOffering: async (namespace, name) => {
      within("serviceofferings", namespace);
      return client.getServiceOffering(namespace, name);
    },
    createServiceOffering: async (offering) => {
      within("serviceofferings", offering.metadata.namespace);
      return client.createServiceOffering(offering);
    },
    replaceServiceOffering: async (offering) => {
      within("serviceofferings", offering.metadata.namespace);
      return client.replaceServiceOffering(offering);
    },
    getBucket: async (namespace, name) => {
      within("buckets", namespace);
      return client.getBucket(namespace, name);
    },
    createBucket: async (bucket) => {
      within("buckets", bucket.metadata.namespace);
      return client.createBucket(bucket);
    },
    replaceBucket: async (bucket) => {
      within("buckets", bucket.metadata.namespace);
      return client.replaceBucket(bucket);
    },
    deleteBucket: async (namespace, name) => {
      within("buckets", namespace);
      return client.deleteBucket(namespace, name);
    },
    listS3Identities: scoped("s3identities", client.listS3Identities),
    listS3Credentials: scoped("s3credentials", client.listS3Credentials),
    createS3Credentials: async (credentials) => {
      within("s3credentials", credentials.namespace);
      return client.createS3Credentials(credentials);
    },
    deleteS3Credentials: async (namespace, name) => {
      within("s3credentials", namespace);
      return client.deleteS3Credentials(namespace, name);
    },
    getS3Identity: async (namespace, name) => {
      within("s3identities", namespace);
      return client.getS3Identity(namespace, name);
    },
    createS3Identity: async (identity) => {
      within("s3identities", identity.metadata.namespace);
      return client.createS3Identity(identity);
    },
    replaceS3Identity: async (identity) => {
      within("s3identities", identity.metadata.namespace);
      return client.replaceS3Identity(identity);
    },
    getWebApplication: async (namespace, name) => {
      within("webapplications", namespace);
      return client.getWebApplication(namespace, name);
    },
    listApplicationEvents: async (namespace, name) => {
      within("events", namespace);
      return client.listApplicationEvents(namespace, name);
    },
    createWebApplication: async (app) => {
      within("webapplications", app.metadata.namespace);
      return client.createWebApplication(app);
    },
    watchWebApplications: async (scope, onChange, onEnd) => {
      within("webapplications", scope.namespace);
      return client.watchWebApplications(scope, onChange, onEnd);
    },
  };
}

/**
 * The in-memory client.
 *
 * @returns
 */
export function fixtureClient(): KubeClient {
  return {
    canI: async () => true,

    listNamespaces: async () => copy([...store().namespaces.values()]),

    listNamespaceNames: async () => [...store().namespaces.keys()],

    // Every change through the pages moves the store's version, so
    // that's what's watched. Cirrus isn't here to change anything else,
    // so after a change every matching application is said to have
    // changed, and those no longer there to have gone.
    watchWebApplications: async ({ namespace, name }, onChange) => {
      const matching = () =>
        [...store().webapps.values()].filter(
          (app) =>
            (namespace === undefined || app.metadata.namespace === namespace) &&
            (name === undefined || app.metadata.name === name),
        );
      const keyOf = (app: WebApplication) => `${app.metadata.namespace}/${app.metadata.name}`;
      let known = new Map(matching().map((app) => [keyOf(app), copy(app)]));
      known.forEach((app) => onChange({ type: "ADDED", app }));
      let seen = store().version;
      const timer = setInterval(() => {
        if (store().version === seen) return;
        seen = store().version;
        const now = new Map(matching().map((app) => [keyOf(app), copy(app)]));
        now.forEach((app, key) => onChange({ type: known.has(key) ? "MODIFIED" : "ADDED", app }));
        known.forEach((app, key) => {
          if (!now.has(key)) onChange({ type: "DELETED", app });
        });
        known = now;
      }, WATCH_INTERVAL_MS);
      return () => clearInterval(timer);
    },

    getNamespace: async (name) => copy(requireNamespace(name)),

    patchNamespaceLabels: async (name, patch) => {
      const ns = requireNamespace(name);
      ns.metadata.labels = merged(ns.metadata.labels, patch);
      // Nor is it here to close a namespace, or to say it has
      const reported = store().configMaps.get(key(name, CAPABILITIES_CONFIG_MAP));
      if (ISOLATION_LABEL in patch && reported?.data?.[CAPABILITIES_KEY] !== undefined) {
        const parsed = JSON.parse(reported.data[CAPABILITIES_KEY]) as Capabilities;
        const isolation = fixtureIsolation(name, patch[ISOLATION_LABEL] ?? "unlabelled");
        reported.data = { [CAPABILITIES_KEY]: JSON.stringify({ ...parsed, isolation }, null, 2) };
      }
      // Cirrus isn't here, so its part of the Forgejo capability is
      // done straight away: the connection, and the report saying so
      if (hasCapability(ns.metadata.labels, getCapability("forgejo"))) {
        const [secretKey, secret] = fixtureForgejoConnection(name);
        if (!store().secrets.has(secretKey)) store().secrets.set(secretKey, secret);
        const reportKey = key(name, CAPABILITIES_CONFIG_MAP);
        const existing = store().configMaps.get(reportKey);
        const report = existing?.data?.[CAPABILITIES_KEY];
        if (existing !== undefined && report !== undefined) {
          const parsed = JSON.parse(report) as Capabilities;
          existing.data = {
            [CAPABILITIES_KEY]: JSON.stringify({ ...parsed, forge: fixtureForgeReport(name) }, null, 2),
          };
        } else {
          store().configMaps.set(reportKey, capabilitiesFor(name, {}, [], fixtureForgeReport(name)));
        }
        store().version += 1;
      }
      return copy(ns);
    },

    listDomains: async (namespace) => copy(store().domains.filter((each) => each.metadata.namespace === namespace)),

    createDomain: async (domain) => {
      const namespace = domain.metadata.namespace ?? "";
      requireNamespace(namespace);
      if (
        store().domains.some(
          (each) => each.metadata.namespace === namespace && each.metadata.name === domain.metadata.name,
        )
      ) {
        throw new KubeError(409, `domains "${domain.metadata.name}" already exists`, "AlreadyExists");
      }
      // As Cirrus leaves a new one: the record to add, and waiting
      const created = fixtureDomain(namespace, domain.spec.domain, "pending");
      store().domains.push(created);
      return copy(created);
    },

    deleteDomain: async (namespace, name) => {
      store().domains = store().domains.filter(
        (each) => !(each.metadata.namespace === namespace && each.metadata.name === name),
      );
    },

    listServiceOfferings: async (namespace) =>
      copy(store().offerings.filter((each) => namespace === undefined || each.metadata.namespace === namespace)),

    getServiceOffering: async (namespace, name) => {
      const found = store().offerings.find(
        (each) => each.metadata.namespace === namespace && each.metadata.name === name,
      );
      if (found === undefined) {
        throw new KubeError(404, `serviceofferings "${name}" not found`, "NotFound");
      }
      return copy(found);
    },

    createServiceOffering: async (offering) => {
      const namespace = offering.metadata.namespace ?? "";
      requireNamespace(namespace);
      if (
        store().offerings.some(
          (each) => each.metadata.namespace === namespace && each.metadata.name === offering.metadata.name,
        )
      ) {
        throw new KubeError(409, `serviceofferings "${offering.metadata.name}" already exists`, "AlreadyExists");
      }
      // As Cirrus would leave it: not ready until it has found its Service
      const created: ServiceOffering = copy({
        ...offering,
        metadata: {
          ...offering.metadata,
          generation: 1,
          creationTimestamp: now(),
          resourceVersion: String((store().version += 1)),
        },
        status: {
          conditions: [{ type: "Ready", status: "False", reason: "Pending", message: "", lastTransitionTime: now() }],
        },
      });
      store().offerings.push(created);
      return copy(created);
    },

    replaceServiceOffering: async (offering) => {
      const at = store().offerings.findIndex(
        (each) =>
          each.metadata.namespace === offering.metadata.namespace && each.metadata.name === offering.metadata.name,
      );
      const existing = store().offerings[at];
      if (existing === undefined) {
        throw new KubeError(404, `serviceofferings "${offering.metadata.name}" not found`, "NotFound");
      }
      if (
        offering.metadata.resourceVersion !== undefined &&
        existing.metadata.resourceVersion !== undefined &&
        offering.metadata.resourceVersion !== existing.metadata.resourceVersion
      ) {
        throw new KubeError(409, "the object has been modified", "Conflict");
      }
      const replaced = copy({
        ...existing,
        spec: offering.spec,
        metadata: { ...existing.metadata, resourceVersion: String((store().version += 1)) },
      });
      store().offerings[at] = replaced;
      return copy(replaced);
    },

    listOrganizations: async () => copy([...store().organizations.values()]),

    getOrganization: async (name) => {
      const found = store().organizations.get(name);
      if (found === undefined) {
        throw new KubeError(404, `organizations.community-cloud.technology "${name}" not found`, "NotFound");
      }
      return copy(found);
    },

    createOrganization: async (organization) => {
      const { name } = organization.metadata;
      if (store().organizations.has(name)) {
        throw new KubeError(409, `organizations.community-cloud.technology "${name}" already exists`, "AlreadyExists");
      }
      const created = settledOrganization({
        ...copy(organization),
        metadata: {
          ...organization.metadata,
          creationTimestamp: now(),
          generation: 1,
          resourceVersion: String((store().version += 1)),
        },
      });
      store().organizations.set(name, created);
      return copy(created);
    },

    replaceOrganization: async (organization) => {
      const existing = store().organizations.get(organization.metadata.name);
      if (existing === undefined) {
        throw new KubeError(
          404,
          `organizations.community-cloud.technology "${organization.metadata.name}" not found`,
          "NotFound",
        );
      }
      if (organization.metadata.resourceVersion !== existing.metadata.resourceVersion) {
        throw new KubeError(409, "the object has been modified", "Conflict");
      }
      const replaced = settledOrganization({
        ...existing,
        spec: copy(organization.spec),
        metadata: {
          ...existing.metadata,
          generation: (existing.metadata.generation ?? 1) + 1,
          resourceVersion: String((store().version += 1)),
        },
      });
      store().organizations.set(organization.metadata.name, replaced);
      return copy(replaced);
    },

    deleteOrganization: async (name) => {
      store().organizations.delete(name);
      // Its agents' namespace is the organization's, and goes with it
      for (const [id, agent] of store().organizationAgents) {
        if (agent.metadata.namespace === agentsNamespace(name)) store().organizationAgents.delete(id);
      }
    },

    listOrganizationPlans: async () => copy([...store().organizationPlans.values()]),

    getOrganizationPlan: async (name) => {
      const found = store().organizationPlans.get(name);
      if (found === undefined) {
        throw new KubeError(404, `organizationplans.community-cloud.technology "${name}" not found`, "NotFound");
      }
      return copy(found);
    },

    createOrganizationPlan: async (plan) => {
      const { name } = plan.metadata;
      if (store().organizationPlans.has(name)) {
        throw new KubeError(
          409,
          `organizationplans.community-cloud.technology "${name}" already exists`,
          "AlreadyExists",
        );
      }
      const created = {
        ...copy(plan),
        metadata: {
          ...plan.metadata,
          creationTimestamp: now(),
          generation: 1,
          resourceVersion: String((store().version += 1)),
        },
      };
      store().organizationPlans.set(name, created);
      return copy(created);
    },

    replaceOrganizationPlan: async (plan) => {
      const existing = store().organizationPlans.get(plan.metadata.name);
      if (existing === undefined) {
        throw new KubeError(
          404,
          `organizationplans.community-cloud.technology "${plan.metadata.name}" not found`,
          "NotFound",
        );
      }
      if (plan.metadata.resourceVersion !== existing.metadata.resourceVersion) {
        throw new KubeError(409, "the object has been modified", "Conflict");
      }
      const replaced = {
        ...existing,
        spec: copy(plan.spec),
        metadata: {
          ...existing.metadata,
          generation: (existing.metadata.generation ?? 1) + 1,
          resourceVersion: String((store().version += 1)),
        },
      };
      store().organizationPlans.set(plan.metadata.name, replaced);
      return copy(replaced);
    },

    deleteOrganizationPlan: async (name) => {
      store().organizationPlans.delete(name);
    },

    listBuckets: async (namespace) =>
      copy(
        [...store().buckets.values()].filter(
          (bucket) => namespace === undefined || bucket.metadata.namespace === namespace,
        ),
      ),

    getBucket: async (namespace, name) => {
      const found = store().buckets.get(key(namespace, name));
      if (found === undefined) {
        throw new KubeError(404, `buckets.seaweed.seaweedfs.com "${name}" not found`, "NotFound");
      }
      return copy(found);
    },

    // As SeaweedFS's operator would leave it a moment later: Ready, with
    // the name and settings it was asked for
    createBucket: async (bucket) => {
      const namespace = bucket.metadata.namespace ?? "";
      requireNamespace(namespace);
      const id = key(namespace, bucket.metadata.name);
      if (store().buckets.has(id)) {
        throw new KubeError(
          409,
          `buckets.seaweed.seaweedfs.com "${bucket.metadata.name}" already exists`,
          "AlreadyExists",
        );
      }
      store().version += 1;
      const created = fixtureBucket(namespace, bucket.metadata.name, {
        labels: bucket.metadata.labels,
        spec: bucket.spec,
      });
      created.metadata.resourceVersion = String(store().version);
      store().buckets.set(id, created);
      return copy(created);
    },

    replaceBucket: async (bucket) => {
      const id = key(bucket.metadata.namespace ?? "", bucket.metadata.name);
      const existing = store().buckets.get(id);
      if (existing === undefined) {
        throw new KubeError(404, `buckets.seaweed.seaweedfs.com "${bucket.metadata.name}" not found`, "NotFound");
      }
      if (bucket.metadata.resourceVersion !== existing.metadata.resourceVersion) {
        throw new KubeError(409, "the object has been modified", "Conflict");
      }
      store().version += 1;
      const quota = bucket.spec.quota?.size === undefined ? undefined : parseQuantity(String(bucket.spec.quota.size));
      const replaced: Bucket = copy({
        ...existing,
        metadata: {
          ...existing.metadata,
          labels: bucket.metadata.labels,
          annotations: bucket.metadata.annotations,
          generation: (existing.metadata.generation ?? 1) + 1,
          resourceVersion: String(store().version),
        },
        spec: bucket.spec,
        status: {
          ...existing.status,
          versioning: bucket.spec.versioning,
          quota: quota === undefined ? undefined : { enforced: bucket.spec.quota?.enforce ?? true, sizeBytes: quota },
        },
      });
      store().buckets.set(id, replaced);
      return copy(replaced);
    },

    deleteBucket: async (namespace, name) => {
      store().buckets.delete(key(namespace, name));
    },

    listS3Identities: async (namespace) =>
      copy(store().s3Identities.filter((each) => namespace === undefined || each.metadata.namespace === namespace)),

    getS3Identity: async (namespace, name) => {
      const found = store().s3Identities.find(
        (each) => each.metadata.namespace === namespace && each.metadata.name === name,
      );
      if (found === undefined) {
        throw new KubeError(404, `s3identities.seaweed.seaweedfs.com "${name}" not found`, "NotFound");
      }
      return copy(found);
    },

    // As SeaweedFS's operator would leave it a moment later: Ready
    createS3Identity: async (identity) => {
      const namespace = identity.metadata.namespace ?? "";
      requireNamespace(namespace);
      if (
        store().s3Identities.some(
          (each) => each.metadata.namespace === namespace && each.metadata.name === identity.metadata.name,
        )
      ) {
        throw new KubeError(
          409,
          `s3identities.seaweed.seaweedfs.com "${identity.metadata.name}" already exists`,
          "AlreadyExists",
        );
      }
      store().version += 1;
      const created = fixtureIdentity(namespace, identity.metadata.name, {
        labels: identity.metadata.labels,
        spec: identity.spec,
      });
      created.metadata.resourceVersion = String(store().version);
      store().s3Identities.push(created);
      return copy(created);
    },

    replaceS3Identity: async (identity) => {
      const at = store().s3Identities.findIndex(
        (each) =>
          each.metadata.namespace === identity.metadata.namespace && each.metadata.name === identity.metadata.name,
      );
      const existing = store().s3Identities[at];
      if (existing === undefined) {
        throw new KubeError(
          404,
          `s3identities.seaweed.seaweedfs.com "${identity.metadata.name}" not found`,
          "NotFound",
        );
      }
      if (identity.metadata.resourceVersion !== existing.metadata.resourceVersion) {
        throw new KubeError(409, "the object has been modified", "Conflict");
      }
      if ((identity.spec.name ?? "") !== (existing.spec.name ?? "") && (existing.spec.name ?? "") !== "") {
        throw new KubeError(422, "spec.name: identity name is immutable once set", "Invalid");
      }
      store().version += 1;
      const replaced: S3Identity = copy({
        ...existing,
        metadata: {
          ...existing.metadata,
          labels: identity.metadata.labels,
          annotations: identity.metadata.annotations,
          generation: (existing.metadata.generation ?? 1) + 1,
          resourceVersion: String(store().version),
        },
        spec: identity.spec,
      });
      store().s3Identities[at] = replaced;
      return copy(replaced);
    },

    listS3Credentials: async (namespace) =>
      copy(store().s3Credentials.filter((each) => namespace === undefined || each.namespace === namespace)),

    // As SeaweedFS's operator would leave it a moment later: Ready, with
    // a made-up key pair in its Secret
    createS3Credentials: async (credentials) => {
      requireNamespace(credentials.namespace);
      if (
        store().s3Credentials.some((each) => each.namespace === credentials.namespace && each.name === credentials.name)
      ) {
        throw new KubeError(
          409,
          `s3credentials.seaweed.seaweedfs.com "${credentials.name}" already exists`,
          "AlreadyExists",
        );
      }
      store().version += 1;
      const accessKey =
        `FX${String(store().version).padStart(4, "0")}${credentials.name.toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(
          0,
          20,
        );
      const created: S3CredentialsSummary = {
        ...fixtureCredentials(
          credentials.namespace,
          credentials.name,
          credentials.identity,
          credentials.secretName,
          accessKey,
        ),
        reclaimPolicy: credentials.reclaimPolicy,
        createdAt: now(),
      };
      store().s3Credentials.push(created);
      store().secrets.set(key(credentials.namespace, credentials.secretName), {
        type: "Opaque",
        data: { accessKey, secretKey: `fixture-secret-for-${credentials.name}` },
        creationTimestamp: now(),
      });
      return copy(created);
    },

    deleteS3Credentials: async (namespace, name) => {
      const found = store().s3Credentials.find((each) => each.namespace === namespace && each.name === name);
      store().s3Credentials = store().s3Credentials.filter((each) => each !== found);
      // The Secret is the S3Credentials', so it goes with it
      if (found?.secretName && !found.secretNamespace) {
        store().secrets.delete(key(namespace, found.secretName));
      }
    },

    listWebApplications: async (namespace) =>
      copy(
        [...store().webapps.values()].filter((app) => namespace === undefined || app.metadata.namespace === namespace),
      ),

    getWebApplication: async (namespace, name) => {
      const found = store().webapps.get(key(namespace, name));
      if (found === undefined) {
        throw new KubeError(404, `webapplications "${name}" not found`, "NotFound");
      }
      return copy(found);
    },

    // What Cirrus would have written for an application as it stands:
    // the last rollout of what it runs, and whatever its conditions
    // say is wrong now
    listApplicationEvents: async (namespace, name) => {
      const app = store().webapps.get(key(namespace, name));
      if (app === undefined) {
        return [];
      }
      const events: KubeEvent[] = [];
      const image = app.status?.deployedImage;
      if (image !== undefined) {
        events.push(
          {
            type: "Normal",
            action: "RolledOut",
            reason: "Progressing",
            message: `rolling out ${image}`,
            eventTime: FIXTURE_ROLLOUT_STARTED,
            reportingComponent: CIRRUS_REPORTER,
          },
          {
            type: "Normal",
            action: "RolledOut",
            reason: "RolledOut",
            message: `rolled out ${image}`,
            eventTime: FIXTURE_ROLLOUT_FINISHED,
            reportingComponent: CIRRUS_REPORTER,
          },
        );
      }
      for (const condition of app.status?.conditions ?? []) {
        if (condition.status === "False" && condition.type !== "Ready") {
          events.push({
            type: "Warning",
            action: condition.type,
            reason: condition.reason,
            message: condition.message,
            eventTime: condition.lastTransitionTime,
            reportingComponent: CIRRUS_REPORTER,
          });
        }
      }
      return events;
    },

    createWebApplication: async (app) => {
      const namespace = app.metadata.namespace ?? "";
      requireNamespace(namespace);
      const id = key(namespace, app.metadata.name);
      if (store().webapps.has(id)) {
        throw new KubeError(409, `webapplications "${app.metadata.name}" already exists`, "AlreadyExists");
      }
      const created: WebApplication = copy({
        ...app,
        metadata: {
          ...app.metadata,
          generation: 1,
          uid: `fixture-${store().version}`,
          resourceVersion: String((store().version += 1)),
          creationTimestamp: new Date().toISOString(),
        },
      });
      delete created.status;
      store().webapps.set(id, created);
      return copy(created);
    },

    replaceWebApplication: async (app) => {
      const id = key(app.metadata.namespace ?? "", app.metadata.name);
      const existing = store().webapps.get(id);
      if (existing === undefined) {
        throw new KubeError(404, `webapplications "${app.metadata.name}" not found`, "NotFound");
      }
      if (
        app.metadata.resourceVersion !== undefined &&
        existing.metadata.resourceVersion !== undefined &&
        app.metadata.resourceVersion !== existing.metadata.resourceVersion
      ) {
        throw new KubeError(409, "the object has been modified", "Conflict");
      }
      const replaced: WebApplication = copy({
        ...app,
        metadata: {
          ...existing.metadata,
          labels: app.metadata.labels,
          annotations: app.metadata.annotations,
          generation: (existing.metadata.generation ?? 1) + 1,
          resourceVersion: String((store().version += 1)),
        },
        status: existing.status,
      });
      store().webapps.set(id, replaced);
      return copy(replaced);
    },

    // Gone at once, as if Cirrus had already cleaned up
    deleteWebApplication: async (namespace, name) => {
      store().webapps.delete(key(namespace, name));
    },

    createSecret: async (namespace, name, data, labels, type = "Opaque", annotations) => {
      requireNamespace(namespace);
      const id = key(namespace, name);
      if (store().secrets.has(id)) {
        throw new KubeError(409, `secrets "${name}" already exists`, "AlreadyExists");
      }
      store().secrets.set(id, { type, data: { ...data }, labels, annotations, creationTimestamp: now() });
    },

    applySecret: async (namespace, name, data, labels, annotations) => {
      if (namespace !== DNS_NAMESPACE) {
        requireNamespace(namespace);
      }
      const id = key(namespace, name);
      const existing = store().secrets.get(id);
      store().secrets.set(id, {
        type: existing?.type ?? "Opaque",
        data: { ...existing?.data, ...data },
        labels: { ...existing?.labels, ...labels },
        annotations: { ...existing?.annotations, ...annotations },
        creationTimestamp: existing?.creationTimestamp ?? now(),
      });
    },

    readSecretValue: async (namespace, name, secretKey) => {
      const secret = store().secrets.get(key(namespace, name));
      if (secret?.forbidden === true) {
        throw new KubeError(
          403,
          `secrets "${name}" is forbidden: User "fixture" cannot get resource "secrets" in API group "" in the namespace "${namespace}"`,
          "Forbidden",
        );
      }
      return secret?.data[secretKey];
    },

    deleteSecret: async (namespace, name) => {
      store().secrets.delete(key(namespace, name));
    },

    listSecretKeys: async (namespace, name) => {
      const secret = store().secrets.get(key(namespace, name));
      return secret === undefined ? undefined : Object.keys(secret.data).sort();
    },

    patchEnvironmentSecret: async (namespace, name, changes, labels) => {
      requireNamespace(namespace);
      const id = key(namespace, name);
      const existing = store().secrets.get(id);
      if (existing !== undefined && existing.labels?.[ENV_LABEL] === undefined) {
        throw new KubeError(
          409,
          `There's already a Secret called ${name} in ${namespace} that Meteorologist didn't make, so it's left alone.`,
          "AlreadyExists",
        );
      }
      const data = { ...existing?.data };
      for (const [each, value] of Object.entries(changes)) {
        if (value === null) delete data[each];
        else data[each] = value;
      }
      store().secrets.set(id, {
        type: "Opaque",
        data,
        labels: { ...existing?.labels, ...labels },
        creationTimestamp: existing?.creationTimestamp ?? now(),
      });
      store().version += 1;
    },

    listDnsProviders: async () => copy([...store().dnsProviders.values()]),

    applyDnsProvider: async (provider) => {
      const existing = store().dnsProviders.get(provider.metadata.name);
      const generation = (existing?.metadata.generation ?? 0) + 1;
      const namespaces = provider.spec.namespaces ?? [];
      // As Cirrus would report it, straight away
      store().dnsProviders.set(
        provider.metadata.name,
        copy({
          ...provider,
          metadata: {
            ...existing?.metadata,
            ...provider.metadata,
            generation,
            creationTimestamp: existing?.metadata.creationTimestamp ?? now(),
          },
          spec: { ...existing?.spec, ...provider.spec },
          status: {
            observedGeneration: generation,
            conditions: [
              {
                type: "Ready",
                status: "True",
                reason: "Ready",
                observedGeneration: generation,
                lastTransitionTime: now(),
              },
            ],
            instances: namespaces.map((namespace) => ({
              namespace,
              deployment: `cirrus-dns-${provider.metadata.name}-${namespace}`,
              ready: true,
            })),
          },
        }),
      );
    },

    deleteDnsProvider: async (name) => {
      store().dnsProviders.delete(name);
    },

    patchNamespaceAnnotations: async (name, patch) => {
      const ns = requireNamespace(name);
      ns.metadata.annotations = merged(ns.metadata.annotations, patch);
      return copy(ns);
    },

    createNamespace: async (name, labels, annotations) => {
      if (store().namespaces.has(name)) {
        throw new KubeError(409, `namespaces "${name}" already exists`, "AlreadyExists");
      }
      const created = namespace(name, labels, annotations);
      created.metadata.creationTimestamp = new Date().toISOString();
      store().namespaces.set(name, created);
      // What Kubernetes makes in every namespace, moments later
      store().serviceAccounts.set(key(name, "default"), { metadata: { name: "default", namespace: name } });
      return copy(created);
    },

    whoAmI: async () => ({ username: "fixtures", groups: [] }),

    listRegions: async () => [...store().regions],

    listMapNodes: async () => FIXTURE_MAP_NODES.map((node) => copy(node)),

    getClusterUsage: async () => ({
      nodes: [fixtureNode("fra-1", 16, 64, 5.2, 38), fixtureNode("sea-1", 8, 32, 1.4, 11)],
      podPhases: [...Array.from({ length: 61 }, () => "Running"), "Succeeded", "Succeeded", "Failed"],
    }),

    listResourceQuotas: async (namespace) => copy(inNamespace(store().quotas, namespace)),

    applyResourceQuota: async (quota) => {
      const namespace = quota.metadata.namespace ?? "";
      requireNamespace(namespace);
      const id = key(namespace, quota.metadata.name);
      const used = store().quotas.get(id)?.status?.used ?? {};
      store().quotas.set(id, copy({ ...quota, status: { hard: quota.spec?.hard, used } }));
    },

    deleteResourceQuota: async (namespace, name) => {
      store().quotas.delete(key(namespace, name));
    },

    getLimitRange: async (namespace, name) => copy(store().limitRanges.get(key(namespace, name))),

    applyLimitRange: async (limitRange) => {
      const namespace = limitRange.metadata.namespace ?? "";
      requireNamespace(namespace);
      store().limitRanges.set(key(namespace, limitRange.metadata.name), copy(limitRange));
    },

    deleteLimitRange: async (namespace, name) => {
      store().limitRanges.delete(key(namespace, name));
    },

    listAgents: async (namespace) =>
      copy([...store().agents.entries()].filter(([id]) => id.startsWith(`${namespace}/`)).map(([, agent]) => agent)),

    createAgent: async (namespace, name, createdBy) => {
      requireNamespace(namespace);
      const id = key(namespace, name);
      if (store().agents.has(id) || store().serviceAccounts.has(id)) {
        throw new KubeError(409, `serviceaccounts "${name}" already exists`, "AlreadyExists");
      }
      store().agents.set(id, { name, createdAt: now(), createdBy });
    },

    requestAgentToken: async (namespace, name, seconds) => {
      const agent = store().agents.get(key(namespace, name));
      if (agent === undefined) {
        throw new KubeError(404, `${name} isn't an agent in ${namespace}.`, "NotFound");
      }
      const expiresAt = new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
      agent.tokenExpires = expiresAt;
      // Not a real token: in fixtures mode, /mcp takes its namespace
      // from the address and ignores this
      return { token: `fixture-token-${namespace}-${name}`, expiresAt };
    },

    deleteAgent: async (namespace, name) => {
      store().agents.delete(key(namespace, name));
    },

    listOrganizationAgents: async (namespace) =>
      copy(
        [...store().organizationAgents.values()]
          .filter((agent) => agent.metadata.namespace === namespace)
          .map(settledAgent),
      ),

    getOrganizationAgent: async (namespace, name) => {
      const found = store().organizationAgents.get(key(namespace, name));
      return found === undefined ? undefined : copy(settledAgent(found));
    },

    createOrganizationAgent: async (agent) => {
      const namespace = agent.metadata.namespace ?? "";
      if (organizationOfAgents(namespace) === undefined) {
        throw new KubeError(404, `namespaces "${namespace}" not found`, "NotFound");
      }
      const id = key(namespace, agent.metadata.name);
      if (store().organizationAgents.has(id)) {
        throw new KubeError(
          409,
          `organizationagents.community-cloud.technology "${agent.metadata.name}" already exists`,
          "AlreadyExists",
        );
      }
      const created = {
        ...copy(agent),
        metadata: {
          ...agent.metadata,
          creationTimestamp: now(),
          generation: 1,
          resourceVersion: String((store().version += 1)),
        },
      };
      store().organizationAgents.set(id, created);
      return copy(settledAgent(created));
    },

    setOrganizationAgentNamespaces: async (namespace, name, namespaces) => {
      const agent = store().organizationAgents.get(key(namespace, name));
      if (agent === undefined) {
        throw new KubeError(404, `organizationagents.community-cloud.technology "${name}" not found`, "NotFound");
      }
      agent.spec = { namespaces: [...namespaces] };
      agent.metadata.generation = (agent.metadata.generation ?? 1) + 1;
    },

    requestOrganizationAgentToken: async (namespace, name, seconds) => {
      const agent = store().organizationAgents.get(key(namespace, name));
      if (agent === undefined) {
        throw new KubeError(404, `organizationagents.community-cloud.technology "${name}" not found`, "NotFound");
      }
      const expiresAt = new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
      agent.metadata.annotations = { ...agent.metadata.annotations, [EXPIRES_ANNOTATION]: expiresAt };
      // Not a real token: in fixtures mode, /mcp takes its agent from
      // the address and ignores this
      return { token: `fixture-token-${namespace}-${name}`, expiresAt };
    },

    deleteOrganizationAgent: async (namespace, name) => {
      store().organizationAgents.delete(key(namespace, name));
    },

    getServiceAccount: async (namespace, name) => copy(store().serviceAccounts.get(key(namespace, name))),

    setImagePullSecrets: async (namespace, name, secrets) => {
      requireNamespace(namespace);
      store().serviceAccounts.set(key(namespace, name), {
        metadata: { name, namespace },
        imagePullSecrets: secrets.map((secret) => ({ name: secret })),
      });
    },

    listSecrets: async (namespace) =>
      [...store().secrets.entries()]
        .filter(([id]) => id.startsWith(`${namespace}/`))
        .map(([id, secret]) => ({
          name: id.slice(namespace.length + 1),
          type: secret.type,
          labels: secret.labels,
          annotations: secret.annotations,
          creationTimestamp: secret.creationTimestamp,
        })),

    listPostgresClusters: async (namespace) => copy(inNamespace(store().postgres, namespace)),

    listCertificates: async (namespace) => copy(inNamespace(store().certificates, namespace)),

    listConfigMapsNamed: async (name, namespace) =>
      copy(
        [...store().configMaps.values()].filter(
          ({ metadata }) => metadata.name === name && (namespace === undefined || metadata.namespace === namespace),
        ),
      ),

    getConfigMap: async (namespace, name) => {
      // What Cirrus keeps beside an organization's agents
      const organization = name === SCOPE_NAME ? organizationOfAgents(namespace) : undefined;
      if (organization !== undefined) {
        return {
          metadata: { name, namespace },
          data: {
            [ORGANIZATION_KEY]: organization.metadata.name,
            ...(organization.spec.title ? { [TITLE_KEY]: organization.spec.title } : {}),
            [NAMESPACES_KEY]: JSON.stringify((organization.spec.namespaces ?? []).toSorted()),
          },
        };
      }
      return copy(store().configMaps.get(key(namespace, name)));
    },

    saveConfigMap: async (configMap) => {
      const namespace = configMap.metadata.namespace ?? "";
      requireNamespace(namespace);
      const id = key(namespace, configMap.metadata.name);
      const existing = store().configMaps.get(id);
      if (
        configMap.metadata.resourceVersion === undefined
          ? existing !== undefined
          : existing?.metadata.resourceVersion !== configMap.metadata.resourceVersion
      ) {
        throw new KubeError(
          409,
          existing === undefined
            ? `configmaps "${configMap.metadata.name}" not found`
            : `Operation cannot be fulfilled on configmaps "${configMap.metadata.name}": the object has been modified`,
          "Conflict",
        );
      }
      store().version += 1;
      store().configMaps.set(
        id,
        copy({ ...configMap, metadata: { ...configMap.metadata, resourceVersion: String(store().version) } }),
      );
    },

    listConfigMaps: async (namespace, labelSelector) =>
      copy(
        inNamespace(store().configMaps, namespace).filter(
          // Only "label" and "label=value" selectors, which is all this
          // app asks with
          (each) => {
            const [label = "", value] = labelSelector.split("=");
            const found = each.metadata.labels?.[label];
            return value === undefined ? found !== undefined : found === value;
          },
        ),
      ),

    listWorkloads: async (namespace) =>
      copy([...store().workloads.values()].filter((each) => each.namespace === namespace)),
  };
}
