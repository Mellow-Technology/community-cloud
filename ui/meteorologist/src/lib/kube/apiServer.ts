/**
 * @file
 * The real Kubernetes API, through @kubernetes/client-node.
 *
 * Where the API server is and which CA vouches for it comes from the
 * pod (the service account mount every pod gets), or, when
 * Meteorologist runs elsewhere, from KUBE_API_SERVER and KUBE_CA_FILE
 * or the cluster a development kubeconfig names.
 * Who the request is made as comes from the caller: the signed-in
 * person's ID token, or, in development, a kubeconfig's user.
 *
 * Everything is done as that person. Meteorologist's own account can
 * list namespaces and nothing else, and only listNamespaceNames uses
 * it, so a bug here can't do more than the person using it could have
 * done anyway, beyond seeing a namespace's name.
 */
import {
  ApiException,
  AppsV1Api,
  AuthenticationV1Api,
  AuthorizationV1Api,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  PatchStrategy,
  type RequestContext,
  RbacAuthorizationV1Api,
  Watch,
  setHeaderOptions,
  type Cluster,
} from "@kubernetes/client-node";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Agent as UndiciAgent } from "undici";
import "server-only";

import {
  AGENT_LABEL,
  AGENT_ROLE,
  CREATED_BY_ANNOTATION,
  EXPIRES_ANNOTATION,
  bindingName,
  type Agent,
} from "../agents/tokens";
import { ENV_LABEL } from "../environment";
import { getApiServerOverride, getDevKubeconfig, getNamespaceListerTokenFile, hasDevKubeconfig } from "../config";
import type { ClusterUsage, KubeletNodeSummary } from "../cluster";
import { REGION_LABEL as NODE_REGION_LABEL, ZONE_LABEL, type MapNode } from "../map/sites";
import { DNS_PLURAL, type DnsProvider } from "../dns/types";
import { parseQuantity } from "../quantity";
import {
  BUCKET_GROUP,
  BUCKET_PLURAL,
  BUCKET_VERSION,
  type Bucket,
  type S3CredentialsSummary,
  type S3Identity,
} from "../storage/types";
import { DOMAIN_PLURAL, type Domain } from "../domains/types";
import { OFFERING_PLURAL, type ServiceOffering } from "../offerings/types";
import { AGENT_PLURAL, type OrganizationAgent } from "../organizations/agents";
import { ORGANIZATION_PLURAL, PLAN_PLURAL, type Organization, type OrganizationPlan } from "../organizations/types";
import type { KubeEvent } from "../webapp/events";
import { GROUP, PLURAL, VERSION, type WebApplication } from "../webapp/types";
import { KubeError, isNotFound, type KubeClient } from "./client";
import type {
  Certificate,
  ConfigMap,
  LimitRange,
  Namespace,
  PostgresCluster,
  ResourceQuota,
  SecretSummary,
  ServiceAccount,
  Workload,
} from "./types";

// Who server-side applies are made as, so Meteorologist owns only the
// fields it sets
const FIELD_MANAGER = "meteorologist";

// CloudNativePG's Cluster kind
const POSTGRES = { group: "postgresql.cnpg.io", version: "v1", plural: "clusters" };
const CERTIFICATES = { group: "cert-manager.io", version: "v1", plural: "certificates" };

// The node label a region is read from
const REGION_LABEL = "topology.kubernetes.io/region";

// How long a watch runs before the API server ends it. It has to be
// short: the API server only checks a token when a watch starts, so
// one left open would outlast the session it was made with. The
// browser starts another, which goes through the proxy like any other
// request and so has its token refreshed.
const WATCH_SECONDS = 240;

// The name the cluster entry is given inside the KubeConfig built for
// each request. It only has to be the same in both places it's used.
const CLUSTER_NAME = "meteorologist";

let cluster: Cluster | undefined;

/**
 * The API server's address and CA.
 *
 * @returns
 */
function getCluster(): Cluster {
  if (cluster === undefined) {
    const override = getApiServerOverride();
    let found: Cluster;
    if (override.server !== undefined) {
      found = {
        name: CLUSTER_NAME,
        server: override.server,
        caFile: override.caFile,
        skipTLSVerify: override.insecure,
      };
    } else if (hasDevKubeconfig()) {
      // Only the address and CA; the kubeconfig's user isn't used
      const current = configForDevKubeconfig().getCurrentCluster();
      if (current === null) {
        throw new KubeError(0, "METEOROLOGIST_KUBECONFIG has no current cluster.");
      }
      found = { ...current, name: CLUSTER_NAME };
    } else {
      const inCluster = new KubeConfig();
      inCluster.loadFromCluster();
      const current = inCluster.getCurrentCluster();
      if (current === null || !current.server.includes("://") || current.server.includes("undefined")) {
        throw new KubeError(
          0,
          "Not running in a cluster, and KUBE_API_SERVER isn't set, so there's no API server to talk to.",
        );
      }
      found = { ...current, name: CLUSTER_NAME };
    }
    cluster = found;
  }
  return cluster;
}

// How long an idle connection to the API server is kept for the next
// request. Undici's own default is four seconds, which a person reading
// a page outlasts; the API server keeps them for longer than this.
const KEEP_ALIVE_MS = 60_000;
const KEEP_ALIVE_MAX_MS = 10 * 60_000;

let pool: { server: string; agent: UndiciAgent } | undefined;

/**
 * The connections to the API server every token's requests share.
 *
 * The client library makes a new connection pool for each request, so
 * without this every call opened a connection of its own and paid a TLS
 * handshake, a few round trips to the API server, before the request
 * itself. Sharing them is safe because a token goes in each request's
 * Authorization header, not in the connection: a connection is no one's
 * in particular. Only tokens use it; a kubeconfig's client certificate
 * is part of the connection, so those keep the library's own.
 *
 * @returns
 */
function sharedPool(): UndiciAgent {
  const { server, caFile, skipTLSVerify } = getCluster();
  if (pool?.server !== server) {
    void pool?.agent.close();
    pool = {
      server,
      agent: new UndiciAgent({
        keepAliveTimeout: KEEP_ALIVE_MS,
        keepAliveMaxTimeout: KEEP_ALIVE_MAX_MS,
        connect: {
          ca: caFile === undefined ? undefined : readFileSync(caFile),
          rejectUnauthorized: skipTLSVerify !== true,
          // As the library does: probes before a load balancer drops it
          keepAlive: true,
          keepAliveInitialDelay: 30_000,
        },
      }),
    };
  }
  return pool.agent;
}

/**
 * A KubeConfig whose requests go over the shared connections.
 */
class PooledKubeConfig extends KubeConfig {
  override async applySecurityAuthentication(context: RequestContext): Promise<void> {
    await super.applySecurityAuthentication(context);
    context.setDispatcher(sharedPool());
  }
}

/**
 * A KubeConfig that makes requests with a bearer token, over the shared
 * connections.
 *
 * @param token
 * @returns
 */
function configForToken(token: string): KubeConfig {
  const config = new PooledKubeConfig();
  config.loadFromClusterAndUser(getCluster(), { name: "user", token });
  return config;
}

/**
 * A KubeConfig from the development kubeconfig file.
 *
 * @returns
 */
function configForDevKubeconfig(): KubeConfig {
  const { path, context } = getDevKubeconfig();
  const config = new KubeConfig();
  config.loadFromFile(path);
  if (context !== undefined) {
    config.setCurrentContext(context);
  }
  return config;
}

/**
 * The same failure as a KubeError, with the API server's own message
 * where it gave one.
 *
 * @param error
 * @returns
 */
function translate(error: unknown): KubeError {
  if (error instanceof KubeError) {
    return error;
  }
  if (error instanceof ApiException) {
    let message = `The API server answered ${error.code}.`;
    let reason: string | undefined;
    if (typeof error.body === "string" && error.body !== "") {
      try {
        const status = JSON.parse(error.body) as { message?: string; reason?: string };
        message = status.message ?? message;
        reason = status.reason;
      } catch {
        message = error.body;
      }
    }
    return new KubeError(error.code, message, reason);
  }
  return new KubeError(0, error instanceof Error ? error.message : String(error));
}

/**
 * A failed watch as a KubeError. Watch reports the HTTP status on a
 * plain Error, not an ApiException.
 *
 * @param error
 * @returns
 */
function translateWatch(error: unknown): KubeError {
  const status = (error as { statusCode?: unknown }).statusCode;
  return typeof status === "number"
    ? new KubeError(status, error instanceof Error ? error.message : String(error))
    : translate(error);
}

/**
 * Runs a call, turning whatever it throws into a KubeError.
 *
 * @param call
 * @returns
 */
async function attempt<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw translate(error);
  }
}

/**
 * A read that's undefined, rather than an error, when the thing isn't
 * there.
 *
 * @param call
 * @returns
 */
async function optional<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await attempt(call);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * An S3Credentials as the API server has it, as far as it's read here.
 */
interface RawCredentials {
  metadata: { name: string; namespace?: string; creationTimestamp?: string | Date };
  spec?: {
    identityRef?: { name?: string };
    reclaimPolicy?: S3CredentialsSummary["reclaimPolicy"];
    secretRef?: { name?: string; namespace?: string; accessKeyField?: string; secretKeyField?: string };
  };
  status?: {
    accessKey?: string;
    secretName?: string;
    phase?: S3CredentialsSummary["phase"];
    conditions?: Array<{ type?: string; status?: string; message?: string }>;
  };
}

/**
 * Where an S3Credentials' keys are, and its access key's ID, without
 * anything secret.
 *
 * @param raw
 * @param namespace the one it was listed in, when it was
 * @returns
 */
function credentialsSummary(raw: RawCredentials, namespace?: string): S3CredentialsSummary {
  const ready = raw.status?.conditions?.find((condition) => condition.type === "Ready");
  const created = raw.metadata.creationTimestamp;
  return {
    namespace: raw.metadata.namespace ?? namespace ?? "",
    name: raw.metadata.name,
    identity: raw.spec?.identityRef?.name ?? "",
    secretName: raw.status?.secretName ?? raw.spec?.secretRef?.name,
    secretNamespace: raw.spec?.secretRef?.namespace,
    accessKeyField: raw.spec?.secretRef?.accessKeyField,
    secretKeyField: raw.spec?.secretRef?.secretKeyField,
    accessKey: raw.status?.accessKey,
    phase: raw.status?.phase,
    message: ready?.status === "True" ? undefined : ready?.message || undefined,
    reclaimPolicy: raw.spec?.reclaimPolicy,
    createdAt: created instanceof Date ? created.toISOString() : created,
  };
}

/**
 * The client for one KubeConfig.
 *
 * @param config
 * @returns
 */
function clientFor(config: KubeConfig): KubeClient {
  const core = config.makeApiClient(CoreV1Api);
  const apps = config.makeApiClient(AppsV1Api);
  const custom = config.makeApiClient(CustomObjectsApi);
  const authentication = config.makeApiClient(AuthenticationV1Api);
  const authorization = config.makeApiClient(AuthorizationV1Api);
  const rbac = config.makeApiClient(RbacAuthorizationV1Api);
  const webapps = { group: GROUP, version: VERSION, plural: PLURAL };
  const offerings = { group: GROUP, version: VERSION, plural: OFFERING_PLURAL };
  const domains = { group: GROUP, version: VERSION, plural: DOMAIN_PLURAL };
  const buckets = { group: BUCKET_GROUP, version: BUCKET_VERSION, plural: BUCKET_PLURAL };
  const identities = { group: BUCKET_GROUP, version: BUCKET_VERSION, plural: "s3identities" };
  const credentialsKind = { group: BUCKET_GROUP, version: BUCKET_VERSION, plural: "s3credentials" };
  const dns = { group: GROUP, version: VERSION, plural: DNS_PLURAL };
  const organizations = { group: GROUP, version: VERSION, plural: ORGANIZATION_PLURAL };
  const organizationAgents = { group: GROUP, version: VERSION, plural: AGENT_PLURAL };
  const plans = { group: GROUP, version: VERSION, plural: PLAN_PLURAL };
  const merge = setHeaderOptions("Content-Type", PatchStrategy.MergePatch);
  const apply = setHeaderOptions("Content-Type", PatchStrategy.ServerSideApply);

  return {
    whoAmI: () =>
      attempt(async () => {
        const review = await authentication.createSelfSubjectReview({
          body: { apiVersion: "authentication.k8s.io/v1", kind: "SelfSubjectReview" },
        });
        const user = review.status?.userInfo;
        return { username: user?.username ?? "", groups: user?.groups ?? [] };
      }),

    canI: ({ verb, resource, group, namespace, name }) =>
      attempt(async () => {
        const review = await authorization.createSelfSubjectAccessReview({
          body: {
            apiVersion: "authorization.k8s.io/v1",
            kind: "SelfSubjectAccessReview",
            spec: { resourceAttributes: { verb, resource, group, namespace, name } },
          },
        });
        return review.status?.allowed ?? false;
      }),

    listNamespaces: () => attempt(async () => (await core.listNamespace()).items as Namespace[]),

    listNamespaceNames: () =>
      attempt(async () => {
        const file = getNamespaceListerTokenFile();
        if (file === undefined) {
          throw new KubeError(403, "Meteorologist has no account to list namespaces with.", "Forbidden");
        }
        // Read each time, since the kubelet replaces it before it expires
        const token = (await readFile(file, "utf8")).trim();
        const listed = await configForToken(token).makeApiClient(CoreV1Api).listNamespace();
        return listed.items.map((namespace) => namespace.metadata?.name ?? "").filter((name) => name !== "");
      }),

    getNamespace: (name) => attempt(async () => (await core.readNamespace({ name })) as Namespace),

    patchNamespaceLabels: (name, labels) =>
      attempt(async () => (await core.patchNamespace({ name, body: { metadata: { labels } } }, merge)) as Namespace),

    patchNamespaceAnnotations: (name, annotations) =>
      attempt(
        async () => (await core.patchNamespace({ name, body: { metadata: { annotations } } }, merge)) as Namespace,
      ),

    createNamespace: (name, labels, annotations) =>
      attempt(
        async () => (await core.createNamespace({ body: { metadata: { name, labels, annotations } } })) as Namespace,
      ),

    getClusterUsage: () =>
      attempt(async (): Promise<ClusterUsage> => {
        const [nodes, pods] = await Promise.all([core.listNode(), core.listPodForAllNamespaces()]);
        const usage = await Promise.all(
          nodes.items.map(async (node) => {
            const name = node.metadata?.name ?? "";
            // The kubelet's own summary, through the API server. One
            // that doesn't answer leaves the node out of the usage, not
            // the whole panel off.
            const summary = await core
              .connectGetNodeProxyWithPath({ name, path: "stats/summary" })
              // Typed as text, but the client parses the kubelet's JSON itself
              .then(
                (body: unknown) =>
                  (typeof body === "string" ? JSON.parse(body) : body) as { node?: KubeletNodeSummary },
              )
              .then((body) => body.node)
              .catch(() => undefined);
            return {
              name,
              cpuCores: parseQuantity(node.status?.capacity?.cpu) ?? 0,
              memoryBytes: parseQuantity(node.status?.capacity?.memory) ?? 0,
              summary,
            };
          }),
        );
        return { nodes: usage, podPhases: pods.items.map((pod) => pod.status?.phase ?? "Unknown") };
      }),

    listMapNodes: () =>
      attempt(async (): Promise<MapNode[]> => {
        const nodes = await core.listNode();
        return nodes.items.map((node) => {
          const labels = node.metadata?.labels ?? {};
          return {
            name: node.metadata?.name ?? "",
            zone: labels[ZONE_LABEL],
            region: labels[NODE_REGION_LABEL],
            ready: (node.status?.conditions ?? []).some(
              (condition) => condition.type === "Ready" && condition.status === "True",
            ),
            roles: Object.keys(labels)
              .filter((label) => label.startsWith("node-role.kubernetes.io/"))
              .map((label) => label.slice("node-role.kubernetes.io/".length))
              .sort(),
            annotations: node.metadata?.annotations ?? {},
            addresses: (node.status?.addresses ?? [])
              .filter((address) => address.type === "InternalIP" || address.type === "ExternalIP")
              .map((address) => address.address),
            podCidrs: node.spec?.podCIDRs ?? (node.spec?.podCIDR ? [node.spec.podCIDR] : []),
          };
        });
      }),

    listRegions: () =>
      attempt(async () => {
        const nodes = await core.listNode({ labelSelector: REGION_LABEL });
        const regions = nodes.items.map((node) => node.metadata?.labels?.[REGION_LABEL] ?? "");
        return [...new Set(regions.filter((region) => region !== ""))].toSorted();
      }),

    listResourceQuotas: (namespace) =>
      attempt(async () => {
        const list =
          namespace === undefined
            ? await core.listResourceQuotaForAllNamespaces()
            : await core.listNamespacedResourceQuota({ namespace });
        return list.items as ResourceQuota[];
      }),

    applyResourceQuota: (quota) =>
      attempt(async () => {
        await core.patchNamespacedResourceQuota(
          {
            name: quota.metadata.name,
            namespace: quota.metadata.namespace ?? "",
            body: { apiVersion: "v1", kind: "ResourceQuota", ...quota },
            fieldManager: FIELD_MANAGER,
            force: true,
          },
          apply,
        );
      }),

    deleteResourceQuota: (namespace, name) =>
      attempt(async () => {
        await optional(() => core.deleteNamespacedResourceQuota({ name, namespace }));
      }),

    getLimitRange: (namespace, name) =>
      optional(async () => (await core.readNamespacedLimitRange({ name, namespace })) as LimitRange),

    applyLimitRange: (limitRange) =>
      attempt(async () => {
        await core.patchNamespacedLimitRange(
          {
            name: limitRange.metadata.name,
            namespace: limitRange.metadata.namespace ?? "",
            body: { apiVersion: "v1", kind: "LimitRange", ...limitRange },
            fieldManager: FIELD_MANAGER,
            force: true,
          },
          apply,
        );
      }),

    deleteLimitRange: (namespace, name) =>
      attempt(async () => {
        await optional(() => core.deleteNamespacedLimitRange({ name, namespace }));
      }),

    getServiceAccount: (namespace, name) =>
      optional(async () => (await core.readNamespacedServiceAccount({ name, namespace })) as ServiceAccount),

    setImagePullSecrets: (namespace, name, secrets) =>
      attempt(async () => {
        const imagePullSecrets = secrets.map((secret) => ({ name: secret }));
        // A merge patch replaces the list whole, which is the point:
        // a Secret left off is no longer a default
        const patched = await optional(() =>
          core.patchNamespacedServiceAccount({ name, namespace, body: { imagePullSecrets } }, merge),
        );
        if (patched === undefined) {
          await core.createNamespacedServiceAccount({ namespace, body: { metadata: { name }, imagePullSecrets } });
        }
      }),

    listSecrets: (namespace) =>
      attempt(async () =>
        (await core.listNamespacedSecret({ namespace })).items.map((secret): SecretSummary => ({
          name: secret.metadata?.name ?? "",
          type: secret.type ?? "Opaque",
          labels: secret.metadata?.labels,
          annotations: secret.metadata?.annotations,
          creationTimestamp:
            secret.metadata?.creationTimestamp instanceof Date
              ? secret.metadata.creationTimestamp.toISOString()
              : (secret.metadata?.creationTimestamp as string | undefined),
        })),
      ),

    listConfigMaps: (namespace, labelSelector) =>
      attempt(async () =>
        (await core.listNamespacedConfigMap({ namespace, labelSelector })).items.map((configMap): ConfigMap => ({
          metadata: { name: configMap.metadata?.name ?? "", namespace, labels: configMap.metadata?.labels },
          data: configMap.data,
        })),
      ),

    listConfigMapsNamed: (name, namespace) =>
      attempt(async () => {
        const fieldSelector = `metadata.name=${name}`;
        const list =
          namespace === undefined
            ? await core.listConfigMapForAllNamespaces({ fieldSelector })
            : await core.listNamespacedConfigMap({ namespace, fieldSelector });
        return list.items.map((configMap): ConfigMap => ({
          metadata: { name, namespace: configMap.metadata?.namespace, labels: configMap.metadata?.labels },
          data: configMap.data,
        }));
      }),

    getConfigMap: (namespace, name) =>
      optional(async () => {
        const configMap = await core.readNamespacedConfigMap({ namespace, name });
        return {
          metadata: {
            name,
            namespace,
            resourceVersion: configMap.metadata?.resourceVersion,
            labels: configMap.metadata?.labels,
            annotations: configMap.metadata?.annotations,
          },
          data: configMap.data,
        };
      }),

    saveConfigMap: (configMap) =>
      attempt(async () => {
        const namespace = configMap.metadata.namespace ?? "";
        const { name, resourceVersion, labels, annotations } = configMap.metadata;
        const body = { metadata: { name, namespace, resourceVersion, labels, annotations }, data: configMap.data };
        if (configMap.metadata.resourceVersion === undefined) {
          await core.createNamespacedConfigMap({ namespace, body });
        } else {
          await core.replaceNamespacedConfigMap({ namespace, name: configMap.metadata.name, body });
        }
      }),

    listWorkloads: (namespace) =>
      attempt(async () => {
        const [deployments, statefulSets] = await Promise.all([
          apps.listNamespacedDeployment({ namespace }),
          apps.listNamespacedStatefulSet({ namespace }),
        ]);
        return [
          ...deployments.items.map((each): Workload => ({
            kind: "deployment",
            name: each.metadata?.name ?? "",
            namespace,
            ready: each.status?.readyReplicas ?? 0,
            desired: each.spec?.replicas ?? 1,
          })),
          ...statefulSets.items.map((each): Workload => ({
            kind: "statefulset",
            name: each.metadata?.name ?? "",
            namespace,
            ready: each.status?.readyReplicas ?? 0,
            desired: each.spec?.replicas ?? 1,
          })),
        ];
      }),

    readSecretValue: async (namespace, name, key) => {
      const secret = await optional(() => core.readNamespacedSecret({ name, namespace }));
      const value = secret?.data?.[key];
      return value === undefined ? undefined : Buffer.from(value, "base64").toString("utf8");
    },

    applySecret: (namespace, name, data, labels, annotations) =>
      attempt(async () => {
        await core.patchNamespacedSecret(
          {
            name,
            namespace,
            body: {
              apiVersion: "v1",
              kind: "Secret",
              metadata: { name, namespace, labels, annotations },
              type: "Opaque",
              stringData: data,
            },
            fieldManager: FIELD_MANAGER,
            force: true,
          },
          apply,
        );
      }),

    listSecretKeys: (namespace, name) =>
      attempt(async () => {
        const secret = await optional(() => core.readNamespacedSecret({ name, namespace }));
        return secret === undefined ? undefined : Object.keys(secret.data ?? {}).sort();
      }),

    patchEnvironmentSecret: (namespace, name, changes, labels, owner) =>
      attempt(async () => {
        const existing = await optional(() => core.readNamespacedSecret({ name, namespace }));
        const ownerReferences = owner === undefined ? undefined : [owner];
        if (existing === undefined) {
          const data = Object.fromEntries(
            Object.entries(changes).filter((entry): entry is [string, string] => entry[1] !== null),
          );
          await core.createNamespacedSecret({
            namespace,
            body: { metadata: { name, namespace, labels, ownerReferences }, type: "Opaque", stringData: data },
          });
          return;
        }
        if (existing.metadata?.labels?.[ENV_LABEL] === undefined) {
          throw new KubeError(
            409,
            `There's already a Secret called ${name} in ${namespace} that Meteorologist didn't make, so it's left alone.`,
            "AlreadyExists",
          );
        }
        // A merge patch: keys named are set or removed, the rest kept
        const data = Object.fromEntries(
          Object.entries(changes).map(([key, value]) => [
            key,
            value === null ? null : Buffer.from(value, "utf8").toString("base64"),
          ]),
        );
        await core.patchNamespacedSecret(
          { name, namespace, body: { metadata: { labels, ...(ownerReferences ? { ownerReferences } : {}) }, data } },
          merge,
        );
      }),

    deleteSecret: (namespace, name) =>
      attempt(async () => {
        await optional(() => core.deleteNamespacedSecret({ name, namespace }));
      }),

    listDnsProviders: async () =>
      // A 404 means Cirrus's CRD isn't installed, so there are none
      (await optional(async () => ((await custom.listClusterCustomObject(dns)) as { items: DnsProvider[] }).items)) ??
      [],

    applyDnsProvider: (provider) =>
      attempt(async () => {
        const { status: _status, ...body } = provider;
        await custom.patchClusterCustomObject(
          { ...dns, name: provider.metadata.name, body, fieldManager: FIELD_MANAGER, force: true },
          apply,
        );
      }),

    deleteDnsProvider: (name) =>
      attempt(async () => {
        await optional(() => custom.deleteClusterCustomObject({ ...dns, name }));
      }),

    listPostgresClusters: async (namespace) =>
      // A 404 means CloudNativePG isn't installed, so there are none
      (await optional(async () => {
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(POSTGRES)
            : await custom.listNamespacedCustomObject({ ...POSTGRES, namespace });
        return (list as { items: PostgresCluster[] }).items;
      })) ?? [],

    listCertificates: async (namespace) =>
      // A 404 means cert-manager isn't installed, so there are none
      (await optional(async () => {
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(CERTIFICATES)
            : await custom.listNamespacedCustomObject({ ...CERTIFICATES, namespace });
        return (list as { items: Certificate[] }).items;
      })) ?? [],

    listServiceOfferings: async (namespace) =>
      // A 404 means the CRD isn't installed yet, so there are none
      (await optional(async () => {
        const kind = { group: GROUP, version: VERSION, plural: OFFERING_PLURAL };
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(kind)
            : await custom.listNamespacedCustomObject({ ...kind, namespace });
        return (list as { items: ServiceOffering[] }).items;
      })) ?? [],

    getServiceOffering: (namespace, name) =>
      attempt(
        async () => (await custom.getNamespacedCustomObject({ ...offerings, namespace, name })) as ServiceOffering,
      ),

    createServiceOffering: (offering) =>
      attempt(
        async () =>
          (await custom.createNamespacedCustomObject({
            ...offerings,
            namespace: offering.metadata.namespace ?? "",
            body: { apiVersion: `${GROUP}/${VERSION}`, kind: "ServiceOffering", ...offering },
          })) as ServiceOffering,
      ),

    replaceServiceOffering: (offering) =>
      attempt(
        async () =>
          (await custom.replaceNamespacedCustomObject({
            ...offerings,
            namespace: offering.metadata.namespace ?? "",
            name: offering.metadata.name,
            body: { apiVersion: `${GROUP}/${VERSION}`, kind: "ServiceOffering", ...offering },
          })) as ServiceOffering,
      ),

    listDomains: async (namespace) =>
      // A 404 means a Cirrus from before domains were held
      (await optional(
        async () => ((await custom.listNamespacedCustomObject({ ...domains, namespace })) as { items: Domain[] }).items,
      )) ?? [],

    createDomain: (domain) =>
      attempt(
        async () =>
          (await custom.createNamespacedCustomObject({
            ...domains,
            namespace: domain.metadata.namespace ?? "",
            body: { apiVersion: `${GROUP}/${VERSION}`, kind: "Domain", ...domain },
          })) as Domain,
      ),

    deleteDomain: (namespace, name) =>
      attempt(async () => {
        await optional(() => custom.deleteNamespacedCustomObject({ ...domains, namespace, name }));
      }),

    listOrganizations: async () =>
      // A 404 means this Cirrus is from before there were any
      (await optional(
        async () => ((await custom.listClusterCustomObject(organizations)) as { items: Organization[] }).items,
      )) ?? [],

    getOrganization: (name) =>
      attempt(async () => (await custom.getClusterCustomObject({ ...organizations, name })) as Organization),

    createOrganization: (organization) =>
      attempt(
        async () => (await custom.createClusterCustomObject({ ...organizations, body: organization })) as Organization,
      ),

    replaceOrganization: (organization) =>
      attempt(
        async () =>
          (await custom.replaceClusterCustomObject({
            ...organizations,
            name: organization.metadata.name,
            body: organization,
          })) as Organization,
      ),

    deleteOrganization: (name) =>
      attempt(async () => {
        await optional(() => custom.deleteClusterCustomObject({ ...organizations, name }));
      }),

    listOrganizationPlans: async () =>
      // A 404 means this Cirrus is from before there were any
      (await optional(
        async () => ((await custom.listClusterCustomObject(plans)) as { items: OrganizationPlan[] }).items,
      )) ?? [],

    getOrganizationPlan: (name) =>
      attempt(async () => (await custom.getClusterCustomObject({ ...plans, name })) as OrganizationPlan),

    createOrganizationPlan: (plan) =>
      attempt(async () => (await custom.createClusterCustomObject({ ...plans, body: plan })) as OrganizationPlan),

    replaceOrganizationPlan: (plan) =>
      attempt(
        async () =>
          (await custom.replaceClusterCustomObject({
            ...plans,
            name: plan.metadata.name,
            body: plan,
          })) as OrganizationPlan,
      ),

    deleteOrganizationPlan: (name) =>
      attempt(async () => {
        await optional(() => custom.deleteClusterCustomObject({ ...plans, name }));
      }),

    listBuckets: async (namespace) =>
      // A 404 means SeaweedFS's operator isn't installed, so there are none
      (await optional(async () => {
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(buckets)
            : await custom.listNamespacedCustomObject({ ...buckets, namespace });
        return (list as { items: Bucket[] }).items;
      })) ?? [],

    getBucket: (namespace, name) =>
      attempt(async () => (await custom.getNamespacedCustomObject({ ...buckets, namespace, name })) as Bucket),

    createBucket: (bucket) =>
      attempt(
        async () =>
          (await custom.createNamespacedCustomObject({
            ...buckets,
            namespace: bucket.metadata.namespace ?? "",
            body: bucket,
          })) as Bucket,
      ),

    replaceBucket: (bucket) =>
      attempt(async () => {
        const { status: _status, ...body } = bucket;
        return (await custom.replaceNamespacedCustomObject({
          ...buckets,
          namespace: bucket.metadata.namespace ?? "",
          name: bucket.metadata.name,
          body,
        })) as Bucket;
      }),

    deleteBucket: (namespace, name) =>
      attempt(async () => {
        await optional(() => custom.deleteNamespacedCustomObject({ ...buckets, namespace, name }));
      }),

    listS3Identities: async (namespace) =>
      (await optional(async () => {
        const kind = { group: BUCKET_GROUP, version: BUCKET_VERSION, plural: "s3identities" };
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(kind)
            : await custom.listNamespacedCustomObject({ ...kind, namespace });
        return (list as { items: S3Identity[] }).items;
      })) ?? [],

    getS3Identity: (namespace, name) =>
      attempt(async () => (await custom.getNamespacedCustomObject({ ...identities, namespace, name })) as S3Identity),

    createS3Identity: (identity) =>
      attempt(
        async () =>
          (await custom.createNamespacedCustomObject({
            ...identities,
            namespace: identity.metadata.namespace ?? "",
            body: identity,
          })) as S3Identity,
      ),

    replaceS3Identity: (identity) =>
      attempt(async () => {
        const { status: _status, ...body } = identity;
        return (await custom.replaceNamespacedCustomObject({
          ...identities,
          namespace: identity.metadata.namespace ?? "",
          name: identity.metadata.name,
          body,
        })) as S3Identity;
      }),

    listS3Credentials: async (namespace) =>
      (await optional(async () => {
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(credentialsKind)
            : await custom.listNamespacedCustomObject({ ...credentialsKind, namespace });
        return (list as { items: RawCredentials[] }).items.map((each) => credentialsSummary(each, namespace));
      })) ?? [],

    createS3Credentials: (credentials) =>
      attempt(async () => {
        const created = (await custom.createNamespacedCustomObject({
          ...credentialsKind,
          namespace: credentials.namespace,
          body: {
            apiVersion: `${BUCKET_GROUP}/${BUCKET_VERSION}`,
            kind: "S3Credentials",
            metadata: { name: credentials.name, namespace: credentials.namespace, labels: credentials.labels },
            spec: {
              seaweedRef: credentials.seaweedRef,
              identityRef: { name: credentials.identity },
              secretRef: { name: credentials.secretName },
              reclaimPolicy: credentials.reclaimPolicy,
            },
          },
        })) as RawCredentials;
        return credentialsSummary(created, credentials.namespace);
      }),

    deleteS3Credentials: (namespace, name) =>
      attempt(async () => {
        await optional(() => custom.deleteNamespacedCustomObject({ ...credentialsKind, namespace, name }));
      }),

    listWebApplications: (namespace) =>
      attempt(async () => {
        const list =
          namespace === undefined
            ? await custom.listClusterCustomObject(webapps)
            : await custom.listNamespacedCustomObject({ ...webapps, namespace });
        return (list as { items: WebApplication[] }).items;
      }),

    watchWebApplications: async ({ namespace, name }, onChange, onEnd) => {
      const base = `/apis/${GROUP}/${VERSION}`;
      const path =
        namespace === undefined ? `${base}/${PLURAL}` : `${base}/namespaces/${encodeURIComponent(namespace)}/${PLURAL}`;
      const watch = new Watch(config);
      // It gives up after 30 seconds of silence unless told otherwise,
      // and a quiet application is silent for minutes. The setting is
      // private, with no other way to reach it; if it's ever renamed,
      // quiet pages just reconnect more often.
      (watch as unknown as { requestTimeoutMs: number }).requestTimeoutMs = (WATCH_SECONDS + 30) * 1000;
      let stopped = false;
      const controller = await watch.watch(
        path,
        {
          timeoutSeconds: WATCH_SECONDS,
          fieldSelector: name === undefined ? undefined : `metadata.name=${name}`,
        },
        (phase, object) => {
          if (phase === "ADDED" || phase === "MODIFIED" || phase === "DELETED") {
            onChange({ type: phase, app: object as WebApplication });
          }
        },
        (error) => {
          if (!stopped) {
            onEnd(error ? translateWatch(error) : undefined);
          }
        },
      );
      return () => {
        stopped = true;
        controller.abort();
      };
    },

    getWebApplication: (namespace, name) =>
      attempt(async () => (await custom.getNamespacedCustomObject({ ...webapps, namespace, name })) as WebApplication),

    // Through the core API, which the built-in "view" role reads. An
    // Event's times come back as Dates, and leave here as text like
    // every other time in the app.
    listApplicationEvents: (namespace, name) =>
      attempt(async () => {
        const fieldSelector = `involvedObject.kind=WebApplication,involvedObject.name=${name}`;
        const list = await core.listNamespacedEvent({ namespace, fieldSelector });
        const text = (time: Date | undefined | null) => (time ? new Date(time).toISOString() : undefined);
        return list.items.map((event): KubeEvent => ({
          type: event.type,
          reason: event.reason,
          message: event.message,
          action: event.action,
          eventTime: text(event.eventTime),
          lastTimestamp: text(event.lastTimestamp),
          firstTimestamp: text(event.firstTimestamp),
          creationTimestamp: text(event.metadata.creationTimestamp),
          count: event.series?.count ?? event.count,
          reportingComponent: event.reportingComponent,
        }));
      }),

    createWebApplication: (app) =>
      attempt(
        async () =>
          (await custom.createNamespacedCustomObject({
            ...webapps,
            namespace: app.metadata.namespace ?? "",
            body: app,
          })) as WebApplication,
      ),

    replaceWebApplication: (app) =>
      attempt(async () => {
        // Status belongs to Cirrus, and is ignored on the main
        // resource anyway; leaving it off keeps the request honest
        const { status: _status, ...body } = app;
        return (await custom.replaceNamespacedCustomObject({
          ...webapps,
          namespace: app.metadata.namespace ?? "",
          name: app.metadata.name,
          body,
        })) as WebApplication;
      }),

    deleteWebApplication: (namespace, name) =>
      attempt(async () => {
        await optional(() => custom.deleteNamespacedCustomObject({ ...webapps, namespace, name }));
      }),

    listAgents: (namespace) =>
      attempt(async () =>
        (await core.listNamespacedServiceAccount({ namespace, labelSelector: `${AGENT_LABEL}=true` })).items.map(
          (account): Agent => ({
            name: account.metadata?.name ?? "",
            createdAt: account.metadata?.creationTimestamp?.toISOString(),
            createdBy: account.metadata?.annotations?.[CREATED_BY_ANNOTATION],
            tokenExpires: account.metadata?.annotations?.[EXPIRES_ANNOTATION],
          }),
        ),
      ),

    createAgent: (namespace, name, createdBy) =>
      attempt(async () => {
        const account = await core.createNamespacedServiceAccount({
          namespace,
          body: {
            metadata: {
              name,
              labels: { [AGENT_LABEL]: "true", "app.kubernetes.io/managed-by": "meteorologist" },
              annotations: { [CREATED_BY_ANNOTATION]: createdBy },
            },
            // Its token is for the API, not for mounting into pods
            automountServiceAccountToken: false,
          },
        });
        try {
          await rbac.createNamespacedRoleBinding({
            namespace,
            body: {
              metadata: {
                name: bindingName(name),
                labels: { [AGENT_LABEL]: "true" },
                ownerReferences: [{ apiVersion: "v1", kind: "ServiceAccount", name, uid: account.metadata?.uid ?? "" }],
              },
              roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: AGENT_ROLE },
              subjects: [{ kind: "ServiceAccount", name, namespace }],
            },
          });
        } catch (error) {
          // Not left behind as an agent that can do nothing
          await optional(() => core.deleteNamespacedServiceAccount({ name, namespace }));
          throw error;
        }
      }),

    requestAgentToken: (namespace, name, seconds) =>
      attempt(async () => {
        const account = await core.readNamespacedServiceAccount({ name, namespace });
        if (account.metadata?.labels?.[AGENT_LABEL] !== "true") {
          throw new KubeError(404, `${name} isn't an agent in ${namespace}.`, "NotFound");
        }
        const request = await core.createNamespacedServiceAccountToken({
          name,
          namespace,
          body: { spec: { audiences: [], expirationSeconds: seconds } },
        });
        const token = request.status?.token;
        const expires = request.status?.expirationTimestamp;
        if (!token || expires === undefined) {
          throw new KubeError(500, "The API server didn't give a token.");
        }
        const expiresAt = new Date(expires).toISOString();
        await core.patchNamespacedServiceAccount(
          { name, namespace, body: { metadata: { annotations: { [EXPIRES_ANNOTATION]: expiresAt } } } },
          merge,
        );
        return { token, expiresAt };
      }),

    deleteAgent: (namespace, name) =>
      attempt(async () => {
        const account = await optional(() => core.readNamespacedServiceAccount({ name, namespace }));
        if (account === undefined) return;
        if (account.metadata?.labels?.[AGENT_LABEL] !== "true") {
          throw new KubeError(404, `${name} isn't an agent in ${namespace}.`, "NotFound");
        }
        await optional(() => core.deleteNamespacedServiceAccount({ name, namespace }));
      }),

    listOrganizationAgents: (namespace) =>
      attempt(
        async () =>
          (
            (await custom.listNamespacedCustomObject({ ...organizationAgents, namespace })) as {
              items: OrganizationAgent[];
            }
          ).items,
      ),

    getOrganizationAgent: (namespace, name) =>
      optional(
        async () =>
          (await custom.getNamespacedCustomObject({ ...organizationAgents, namespace, name })) as OrganizationAgent,
      ),

    createOrganizationAgent: (agent) =>
      attempt(
        async () =>
          (await custom.createNamespacedCustomObject({
            ...organizationAgents,
            namespace: agent.metadata.namespace ?? "",
            body: agent,
          })) as OrganizationAgent,
      ),

    setOrganizationAgentNamespaces: (namespace, name, namespaces) =>
      attempt(async () => {
        await custom.patchNamespacedCustomObject(
          { ...organizationAgents, namespace, name, body: { spec: { namespaces } } },
          merge,
        );
      }),

    requestOrganizationAgentToken: (namespace, name, seconds) =>
      attempt(async () => {
        const agent = (await custom.getNamespacedCustomObject({
          ...organizationAgents,
          namespace,
          name,
        })) as OrganizationAgent;
        // The ServiceAccount is Cirrus's to make and bind. Until it
        // has, a token would be for nothing, or for something else
        const account = agent.status?.serviceAccount;
        if (account === undefined) {
          throw new KubeError(409, `Cirrus hasn't made ${name}'s ServiceAccount yet.`, "Conflict");
        }
        const request = await core.createNamespacedServiceAccountToken({
          name: account,
          namespace,
          body: { spec: { audiences: [], expirationSeconds: seconds } },
        });
        const token = request.status?.token;
        const expires = request.status?.expirationTimestamp;
        if (!token || expires === undefined) {
          throw new KubeError(500, "The API server didn't give a token.");
        }
        const expiresAt = new Date(expires).toISOString();
        // On the agent, which its owners may write, not on the
        // ServiceAccount, which they may not
        await custom.patchNamespacedCustomObject(
          {
            ...organizationAgents,
            namespace,
            name,
            body: { metadata: { annotations: { [EXPIRES_ANNOTATION]: expiresAt } } },
          },
          merge,
        );
        return { token, expiresAt };
      }),

    deleteOrganizationAgent: (namespace, name) =>
      attempt(async () => {
        await optional(() => custom.deleteNamespacedCustomObject({ ...organizationAgents, namespace, name }));
      }),

    createSecret: (namespace, name, data, labels, type = "Opaque", annotations) =>
      attempt(async () => {
        await core.createNamespacedSecret({
          namespace,
          body: { metadata: { name, namespace, labels, annotations }, type, stringData: data },
        });
      }),
  };
}

/**
 * The API, as the person whose ID token this is.
 *
 * @param idToken
 * @returns
 */
export function apiServerClientForToken(idToken: string): KubeClient {
  return clientFor(configForToken(idToken));
}

/**
 * The API, as Meteorologist's own account, for the reads no one is
 * signed in for. RBAC lets it list namespaces and get the GitLab build
 * settings ConfigMap, and nothing else.
 *
 * @returns
 */
export async function apiServerClientForOwnAccount(): Promise<KubeClient> {
  const file = getNamespaceListerTokenFile();
  if (file === undefined) {
    throw new KubeError(403, "Meteorologist has no account of its own to read with.", "Forbidden");
  }
  // Read each time, since the kubelet replaces it before it expires
  return clientFor(configForToken((await readFile(file, "utf8")).trim()));
}

/**
 * The API, as the development kubeconfig's user.
 *
 * @returns
 */
export function apiServerClientForDevKubeconfig(): KubeClient {
  return clientFor(configForDevKubeconfig());
}
