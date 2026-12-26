/**
 * @file
 * The WebApplication resource, as TypeScript.
 *
 * Cirrus defines the resource in Rust, in operators/cirrus/src/crd.rs,
 * and that file is the authority: these types follow it field for
 * field, with the same camelCase names serde gives them on the wire.
 * Where the Rust has a default, the field is optional here, since a
 * resource written by hand may leave it out and the API server stores
 * what it was given.
 *
 * The Kubernetes types it borrows are in ../kube/types.ts.
 */
import type { Condition, EnvVar, ObjectMeta, ResourceRequirements } from "../kube/types";
import type { ApiSpec } from "../offerings/apis";

// The API group and version Cirrus serves
export const GROUP = "community-cloud.technology";
export const VERSION = "v1alpha1";
export const API_VERSION = `${GROUP}/${VERSION}`;
export const KIND = "WebApplication";
export const PLURAL = "webapplications";

// The defaults serde fills in, in crd.rs. Repeated here so the form
// can show what leaving a field empty will mean.
// The port has no default: left out, Cirrus reads it from the image.
export const DEFAULT_REPLICAS = 1;
export const DEFAULT_TAG = "latest";
export const DEFAULT_GITLAB_URL = "https://gitlab.com";
export const DEFAULT_GITLAB_REF = "main";
export const DEFAULT_TOKEN_KEY = "token";

// The condition types Cirrus sets, from conditions.rs
export const CONDITION_READY = "Ready";
export const CONDITION_PROVISIONED = "Provisioned";
export const CONDITION_ROLLED_OUT = "RolledOut";
export const CONDITION_HEALTHY = "Healthy";
export const CONDITION_WEBHOOK = "WebhookRegistered";
export const CONDITION_RELEASE_CHECKED = "ReleaseChecked";
// Whether it's served on every hostname it asks for. False when one is
// refused; True with the reason below when one is served but isn't
// under a domain its namespace holds (operators/cirrus/src/domains).
export const CONDITION_HOSTNAMES = "HostnamesAccepted";
export const HOSTNAMES_NOT_HELD = "NotHeld";

export interface ImageSpec {
  repository: string;
  tag?: string;
}

export interface HealthCheckSpec {
  path: string;
}

// Present means "give me one". Empty today, and kept open so a field
// Cirrus adds later survives an edit made here.
export type PostgresSpec = Record<string, unknown>;
export type RabbitMqSpec = Record<string, unknown>;

/**
 * A connection to a ServiceOffering: its variables start with the
 * name, or the offering's.
 */
export interface ConnectionSpec {
  offering: string;
  namespace?: string;
  name?: string;
  // The offering's APIs it uses through it: only a record, which the
  // image's connects label says too (./labels.ts)
  apis?: string[];
}

/**
 * How an application offers itself: the ServiceOffering Cirrus makes
 * for its Service.
 */
export interface OfferSpec {
  title?: string;
  description?: string;
  protocol?: string;
  path?: string;
  // The well-known APIs it speaks, as a ServiceOffering's apis
  apis?: ApiSpec[];
  shareWith?: string[];
}

/**
 * Community Cloud's storage types, each a StorageClass on one kind of
 * disk (k8s/storage/StorageClass), and a RAM disk, which is memory
 * emptied whenever the pod restarts.
 */
export type StorageType = "fast" | "sata" | "hdd" | "ram";

// A RAM disk has no StorageClass: it's memory, not a claim
export const STORAGE_TYPES: Array<{ value: StorageType; label: string; storageClass?: string }> = [
  { value: "fast", label: "Fast (NVMe)", storageClass: "cc-local-ssd-fast" },
  { value: "sata", label: "SATA SSD", storageClass: "cc-local-ssd-sata" },
  { value: "hdd", label: "Hard disk", storageClass: "cc-local-hdd" },
  { value: "ram", label: "RAM disk" },
];

// The GPU vendors the installer sets nodes up for, and Cirrus asks
// their device plugins for cards from
export const GPU_VENDORS = ["nvidia", "amd"] as const;
export type GpuVendor = (typeof GPU_VENDORS)[number];

export const GPU_VENDOR_NAMES: Record<GpuVendor, string> = { nvidia: "NVIDIA", amd: "AMD" };

// NVIDIA cards are time-sliced, and the device plugin refuses more
// than one of them to a pod
export const NVIDIA_GPU_MAX = 1;

/**
 * A GPU for each copy of the application.
 */
export interface GpuSpec {
  vendor: GpuVendor;
  // 1 unless said
  count?: number;
}

/**
 * A volume of the application's own, mounted into every copy.
 */
export interface VolumeSpec {
  name: string;
  mountPath: string;
  size: string;
  // Fast when left out
  type?: StorageType;
  // The node it's to be on: where it's made, or, set to another node
  // than it's on, where Cirrus moves it
  node?: string;
}

export interface BucketSpec {
  quota?: string;
  [other: string]: unknown;
}

export interface MigrationsSpec {
  command: string[];
  args?: string[];
  timeoutSeconds?: number;
}

export interface SecretKeyRef {
  name: string;
  key?: string;
}

export interface GitLabSource {
  url?: string;
  project: string;
  ref?: string;
  tokenSecret: SecretKeyRef;
  // Left out, Cirrus finds the tag from the commit
  imageTag?: string;
  findImageByPushTime?: boolean;
}

// A repository on a Forgejo. With no url, the cluster's own Forgejo,
// and with no tokenSecret, the token Cirrus made for the namespace
// there (operators/cirrus/src/forge/provision.rs).
export interface ForgejoSource {
  url?: string;
  repository: string;
  ref?: string;
  // Follow tags matching this pattern, such as v*, instead of ref
  tags?: string;
  tokenSecret?: SecretKeyRef;
  imageTag?: string;
}

// A repository on GitHub, or a GitHub Enterprise when url says so,
// whose images are rolled out as they're pushed to a registry
// (operators/cirrus/src/forge/github.rs).
export interface GitHubSource {
  url?: string;
  repository: string;
  ref?: string;
  // Follow tags matching this pattern, such as v*, instead of ref
  tags?: string;
  tokenSecret: SecretKeyRef;
  imageTag?: string;
}

export interface SourceSpec {
  gitlab?: GitLabSource;
  forgejo?: ForgejoSource;
  github?: GitHubSource;
}

/**
 * One of the application's own secrets: its value is in the Secret
 * <app>-secrets, under its name, never in the spec.
 */
export interface SecretValueSpec {
  name: string;
  // What it is and where to get it, for whoever sets it
  description?: string;
}

/**
 * One of the namespace's shared values, set as a variable of its name
 * or the one in as.
 */
export interface SharedValueSpec {
  name: string;
  as?: string;
}

export interface WebApplicationSpec {
  image: ImageSpec;
  replicas?: number;
  // A node's topology.kubernetes.io/region, for a namespace that
  // doesn't require one of its own (./region.ts)
  region?: string;
  port?: number;
  env?: EnvVar[];
  secrets?: SecretValueSpec[];
  shared?: SharedValueSpec[];
  resources?: ResourceRequirements;
  gpu?: GpuSpec;
  imagePullSecrets?: string[];
  healthCheck?: HealthCheckSpec;
  hostnames?: string[];
  postgres?: PostgresSpec;
  bucket?: BucketSpec;
  volumes?: VolumeSpec[];
  connections?: ConnectionSpec[];
  offers?: OfferSpec;
  rabbitmq?: RabbitMqSpec;
  migrations?: MigrationsSpec;
  source?: SourceSpec;
  // The application it's an environment of, and what the environment
  // is called
  // is called. One that isn't public is behind a sign-in
  environment?: { of: string; name: string; public?: boolean };
  // How new images reach it; left out, as soon as they're found
  release?: ReleaseSpec;
  // Whether the image's labels may fill in what the spec leaves out;
  // on unless false
  detect?: boolean;
}

export interface Release {
  commit: string;
  tag: string;
  digest?: string;
  repository: string;
}

export interface ReleaseSpec {
  policy?: "automatic" | "promote";
  // The release it runs while it waits to be promoted
  promoted?: Release;
}

export interface WebhookStatus {
  hookId: number;
  url: string;
}

export interface WebApplicationStatus {
  observedGeneration?: number;
  conditions?: Condition[];
  release?: Release;
  deployedImage?: string;
  // When the Deployment was last given a different image, as RFC 3339
  deployedAt?: string;
  migrationJob?: string;
  url?: string;
  webhook?: WebhookStatus;
  lastChecked?: string;
  // The port the Service is on: the spec's, or the one read from the
  // image
  port?: number;
  imagePorts?: ImagePort[];
  // Which of its secrets and shared values have a value, never what
  environment?: { secrets?: ValueStatus[]; shared?: ValueStatus[] };
  // What the image's labels filled in
  detected?: DetectedStatus;
  // Every environment variable it's given, where from, and a plain
  // one's value
  variables?: VariableStatus[];
  // Its volumes on disk, and the node each was made on, which its pods
  // can't leave. Missing from a Cirrus before 0.13.
  volumes?: VolumeStatus[];
}

export interface VolumeStatus {
  name: string;
  claim: string;
  // Until a pod using it has been scheduled, it isn't on one yet
  node?: string;
  // A move to another node, under way or failed
  moving?: {
    to: string;
    fromClaim: string;
    toClaim: string;
    phase: "Stopping" | "Copying" | "Failed";
    message?: string;
    attempt?: string;
    started?: string;
  };
  // The copy it was moved from, kept
  previous?: { claim: string; node?: string };
}

// Changed to anything new, tries a failed move again (Cirrus's
// moves.rs, ATTEMPT_ANNOTATION)
export const MOVE_ATTEMPT_ANNOTATION = "cirrus.community-cloud.technology/move-attempt";

export interface VariableStatus {
  name: string;
  // postgres, bucket, rabbitmq, connections, secrets, shared or env
  from: string;
  value?: string;
  secret?: boolean;
}

export interface DetectedStatus {
  image: string;
  labels?: Record<string, string>;
  // A connection the labels made is connections.<name>, its value the
  // offering as <namespace>/<name>, with the APIs asked for
  applied?: Array<{ field: string; value?: string; evidence: string; image: string; apis?: string[] }>;
}

export interface ValueStatus {
  name: string;
  set: boolean;
  // For a shared value, once it's there
  kind?: "plain" | "secret";
}

export interface ImagePort {
  image: string;
  port: number;
}

export interface WebApplication {
  apiVersion: typeof API_VERSION;
  kind: typeof KIND;
  metadata: ObjectMeta;
  spec: WebApplicationSpec;
  status?: WebApplicationStatus;
}
