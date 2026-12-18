/**
 * @file
 * The WebApplication form's model, and the conversions between it and
 * the resource.
 *
 * The form and the resource disagree about shape in small ways that
 * add up. The resource says "I want a database" by having a postgres
 * block at all; the form says it with a switch. The resource keeps a
 * command as a list; the form has a text box. The resource leaves out
 * whatever it doesn't need; the form always has every field, if only
 * as an empty string. Doing the translation in one pure module, rather
 * than in the component, is what lets it be tested both ways.
 *
 * Editing never loses what the form doesn't show. An existing resource
 * is the starting point for the one written back, and only the fields
 * the form owns are replaced: an environment variable read from a
 * Secret, a resource limit on something other than CPU and memory, or
 * a field Cirrus adds after this was written all come through as they
 * were.
 */
import { secretsSet } from "../environment";
import type { GitLabConnection } from "../gitlab/connections";
import { BUILTIN_CONNECTION as FORGEJO_BUILTIN_CONNECTION, type ForgejoConnection } from "../forgejo/connections";
import { DEFAULT_URL as GITHUB_DEFAULT_URL, type GitHubConnection } from "../github/connections";
import type { EnvVar, ResourceRequirements } from "../kube/types";
import { apiProblem, tidyApis, type ApiSpec } from "../offerings/apis";
import { parseQuantity } from "../quantity";
import {
  API_VERSION,
  DEFAULT_GITLAB_REF,
  DEFAULT_GITLAB_URL,
  DEFAULT_REPLICAS,
  DEFAULT_TAG,
  DEFAULT_TOKEN_KEY,
  KIND,
  NVIDIA_GPU_MAX,
  type ConnectionSpec,
  type ForgejoSource,
  type GitHubSource,
  type GpuVendor,
  type OfferSpec,
  type StorageType,
  type VolumeSpec,
  type WebApplication,
  type WebApplicationSpec,
} from "./types";

/**
 * An environment variable the application sets itself, as a row in
 * the form: a plain value (spec.env), or one of its own secrets
 * (spec.secrets, ../environment.ts).
 *
 * A secret's value is never read back into the form. stored says it
 * already has one, so leaving the value blank keeps it; anything typed
 * replaces it. description is what it's for, kept as it was.
 */
export interface EnvRow {
  name: string;
  value: string;
  secret?: boolean;
  stored?: boolean;
  description?: string;
  // Asked for by an agent, for a person to give a value: saved without
  // one, and Cirrus waits for it
  requested?: boolean;
}

/**
 * One of the namespace's shared values it reads (spec.shared).
 */
export interface SharedEnvRow {
  // The shared value's name
  key: string;
  // The variable it's set as, the value's own name unless said
  name: string;
}

/**
 * Everything the form edits. Numbers are kept as the text that was
 * typed, so a half-typed or empty field can be told apart from zero
 * and reported, rather than silently becoming NaN.
 *
 * Lists that are one item per line in the form (the migration command
 * and its arguments) are kept as that text; lists edited row by row
 * (hostnames, environment) are kept as arrays.
 */
export interface WebApplicationForm {
  namespace: string;
  name: string;

  // The application it's an environment of and the environment's
  // name, both blank for one that isn't. Set when it's made and not
  // changed after.
  environmentOf: string;
  environmentName: string;
  // Whether an environment opens without signing in
  environmentPublic: boolean;

  // Whether the image is one of a GitLab project's, or a Forgejo or
  // GitHub repository's, chosen through a connection, or typed in.
  // Only the first three can update themselves.
  imageSource: ImageSource;
  repository: string;
  tag: string;
  imagePullSecrets: string;

  replicas: string;
  // Blank runs it wherever its namespace places it
  region: string;
  port: string;
  healthCheckPath: string;
  cpuRequest: string;
  memoryRequest: string;
  cpuLimit: string;
  memoryLimit: string;
  // "" for none
  gpuVendor: GpuVendor | "";
  gpuCount: string;

  hostnames: string[];

  postgres: boolean;
  bucket: boolean;
  bucketQuota: string;
  volumes: VolumeRow[];
  rabbitmq: boolean;

  // Services it connects to, by their ServiceOffering
  serviceConnections: ConnectionRow[];
  // Whether it offers itself, and how
  offers: boolean;
  offerTitle: string;
  offerDescription: string;
  offerProtocol: string;
  offerPath: string;
  // The well-known APIs it speaks
  offerApis: ApiSpec[];
  offerShareWith: string;

  migrations: boolean;
  migrationCommand: string;
  migrationArgs: string;
  migrationTimeoutSeconds: string;

  // Whether new images are rolled out as pipelines build them
  gitlab: boolean;
  gitlabUrl: string;
  gitlabProject: string;
  gitlabRef: string;
  gitlabTokenSecretName: string;
  gitlabTokenSecretKey: string;
  gitlabImageTag: string;
  gitlabFindByPushTime: boolean;

  // Whether new images are rolled out as they're pushed to Forgejo
  forgejo: boolean;
  // The connection it goes through: the cluster's own Forgejo's, or
  // another's
  forgejoConnection: string;
  // Set for another Forgejo; blank for the cluster's own, which is
  // named by nothing at all
  forgejoUrl: string;
  forgejoBuiltin: boolean;
  forgejoRepository: string;
  forgejoRef: string;
  // Whether it follows commits on forgejoRef, or tags matching forgejoTags
  forgejoFollow: "branch" | "tags";
  forgejoTags: string;
  forgejoImageTag: string;

  // Whether new images are rolled out as they're pushed for a
  // repository on GitHub
  github: boolean;
  // The connection it goes through, and the GitHub that's for
  githubConnection: string;
  githubUrl: string;
  githubRepository: string;
  githubRef: string;
  // Whether it follows commits on githubRef, or tags matching githubTags
  githubFollow: "branch" | "tags";
  githubTags: string;
  githubImageTag: string;

  env: EnvRow[];
  // The namespace's shared values it reads
  sharedEnv: SharedEnvRow[];
  // Variables in spec.env the form can't edit — those read from a
  // Secret or ConfigMap, or the pod's own fields — shown, and written
  // back as they were
  preservedEnv: EnvVar[];
}

export type ImageSource = "gitlab" | "forgejo" | "github" | "other";

/**
 * The tags followed when following tags is first chosen: release tags,
 * as most projects name them.
 */
export const DEFAULT_TAG_PATTERN = "v*";

/**
 * The form for an application that doesn't exist yet.
 *
 * @param namespace the namespace to start in, if one was chosen
 * @returns
 */
export function emptyForm(namespace = ""): WebApplicationForm {
  return {
    namespace,
    name: "",
    environmentOf: "",
    environmentName: "",
    environmentPublic: false,
    imageSource: "gitlab",
    repository: "",
    tag: DEFAULT_TAG,
    imagePullSecrets: "",
    replicas: String(DEFAULT_REPLICAS),
    region: "",
    // Blank: read from the image
    port: "",
    healthCheckPath: "",
    cpuRequest: "",
    memoryRequest: "",
    cpuLimit: "",
    memoryLimit: "",
    gpuVendor: "",
    gpuCount: "1",
    hostnames: [],
    postgres: false,
    bucket: false,
    bucketQuota: "",
    volumes: [],
    rabbitmq: false,
    serviceConnections: [],
    offers: false,
    offerTitle: "",
    offerDescription: "",
    offerProtocol: "http",
    offerPath: "",
    offerApis: [],
    offerShareWith: "",
    migrations: false,
    migrationCommand: "",
    migrationArgs: "",
    migrationTimeoutSeconds: "",
    gitlab: false,
    gitlabUrl: DEFAULT_GITLAB_URL,
    gitlabProject: "",
    gitlabRef: DEFAULT_GITLAB_REF,
    gitlabTokenSecretName: "",
    gitlabTokenSecretKey: DEFAULT_TOKEN_KEY,
    gitlabImageTag: "",
    gitlabFindByPushTime: false,
    forgejo: false,
    forgejoConnection: "",
    forgejoUrl: "",
    forgejoBuiltin: false,
    forgejoRepository: "",
    forgejoRef: DEFAULT_GITLAB_REF,
    forgejoFollow: "branch",
    forgejoTags: DEFAULT_TAG_PATTERN,
    forgejoImageTag: "",
    github: false,
    githubConnection: "",
    githubUrl: "",
    githubRepository: "",
    githubRef: DEFAULT_GITLAB_REF,
    githubFollow: "branch",
    githubTags: DEFAULT_TAG_PATTERN,
    githubImageTag: "",
    env: [],
    sharedEnv: [],
    preservedEnv: [],
  };
}

/**
 * The form's connection fields set to a namespace's only GitLab
 * connection, when it has exactly one, so there's nothing to choose.
 *
 * @param namespace
 * @returns
 */
export function soleConnection(
  namespace:
    | {
        gitlabConnections?: GitLabConnection[];
        forgejoConnections?: ForgejoConnection[];
        githubConnections?: GitHubConnection[];
      }
    | undefined,
): Partial<WebApplicationForm> {
  const only = namespace?.gitlabConnections?.length === 1 ? namespace.gitlabConnections[0] : undefined;
  const gitlab = only
    ? {
        gitlabTokenSecretName: only.name,
        gitlabTokenSecretKey: DEFAULT_TOKEN_KEY,
        gitlabUrl: only.url,
        gitlabProject: "",
      }
    : { gitlabTokenSecretName: "", gitlabProject: "" };
  // The cluster's own Forgejo, when the namespace has it, is where its
  // code is meant to go, so it's what a new application starts from;
  // otherwise a namespace's only Forgejo connection
  const forgejos = namespace?.forgejoConnections ?? [];
  const forgejo = forgejos.find((each) => each.builtin) ?? (forgejos.length === 1 ? forgejos[0] : undefined);
  const githubs = namespace?.githubConnections ?? [];
  return {
    ...gitlab,
    ...forgejoConnectionFields(forgejo),
    forgejoRepository: "",
    ...githubConnectionFields(githubs.length === 1 ? githubs[0] : undefined),
    githubRepository: "",
    ...(forgejo?.builtin ? { imageSource: "forgejo" as const } : {}),
  };
}

/**
 * The form's fields for a GitHub connection, or for none.
 *
 * @param connection
 * @returns
 */
export function githubConnectionFields(
  connection: GitHubConnection | undefined,
): Pick<WebApplicationForm, "githubConnection" | "githubUrl"> {
  return { githubConnection: connection?.name ?? "", githubUrl: connection?.url ?? "" };
}

/**
 * The form's fields for a Forgejo connection, or for none.
 *
 * @param connection
 * @returns
 */
export function forgejoConnectionFields(
  connection: ForgejoConnection | undefined,
): Pick<WebApplicationForm, "forgejoConnection" | "forgejoUrl" | "forgejoBuiltin"> {
  return {
    forgejoConnection: connection?.name ?? "",
    forgejoUrl: connection === undefined || connection.builtin ? "" : connection.url,
    forgejoBuiltin: connection?.builtin ?? false,
  };
}

/**
 * Lines of text, without the blank ones.
 *
 * @param text
 * @returns
 */
export function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * A comma- or whitespace-separated list, without the empty items.
 *
 * @param text
 * @returns
 */
export function splitList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/**
 * The form for an existing application.
 *
 * Defaults are filled in where the resource leaves a field out, so
 * the form shows what Cirrus will actually do.
 *
 * @param app
 * @param storedSecrets the keys its Secret has, when they could be
 *   read; otherwise what Cirrus last reported
 * @returns
 */
export function toForm(app: WebApplication, storedSecrets?: string[]): WebApplicationForm {
  const spec = app.spec;
  const gitlab = spec.source?.gitlab;
  const forgejo = spec.source?.forgejo;
  const github = spec.source?.github;
  const env = spec.env ?? [];

  return {
    namespace: app.metadata.namespace ?? "",
    name: app.metadata.name,
    environmentOf: spec.environment?.of ?? "",
    environmentName: spec.environment?.name ?? "",
    environmentPublic: spec.environment?.public ?? false,
    imageSource:
      gitlab !== undefined ? "gitlab" : forgejo !== undefined ? "forgejo" : github !== undefined ? "github" : "other",
    repository: spec.image.repository,
    tag: spec.image.tag ?? DEFAULT_TAG,
    imagePullSecrets: (spec.imagePullSecrets ?? []).join(", "),
    replicas: String(spec.replicas ?? DEFAULT_REPLICAS),
    region: spec.region ?? "",
    port: spec.port !== undefined ? String(spec.port) : "",
    healthCheckPath: spec.healthCheck?.path ?? "",
    cpuRequest: spec.resources?.requests?.cpu ?? "",
    memoryRequest: spec.resources?.requests?.memory ?? "",
    cpuLimit: spec.resources?.limits?.cpu ?? "",
    memoryLimit: spec.resources?.limits?.memory ?? "",
    gpuVendor: spec.gpu?.vendor ?? "",
    gpuCount: String(spec.gpu?.count ?? 1),
    hostnames: [...(spec.hostnames ?? [])],
    postgres: spec.postgres !== undefined,
    bucket: spec.bucket !== undefined,
    bucketQuota: spec.bucket?.quota ?? "",
    volumes: (spec.volumes ?? []).map((volume) => ({
      name: volume.name,
      mountPath: volume.mountPath,
      size: volume.size,
      type: volume.type ?? "fast",
      node: volume.node ?? "",
    })),
    rabbitmq: spec.rabbitmq !== undefined,
    serviceConnections: (spec.connections ?? []).map((connection) => ({
      offering: connection.offering,
      namespace: connection.namespace ?? "",
      name: connection.name ?? "",
      ...(connection.apis?.length ? { apis: connection.apis } : {}),
    })),
    offers: spec.offers !== undefined,
    offerTitle: spec.offers?.title ?? "",
    offerDescription: spec.offers?.description ?? "",
    offerProtocol: spec.offers?.protocol ?? "http",
    offerPath: spec.offers?.path ?? "",
    offerApis: spec.offers?.apis ?? [],
    offerShareWith: (spec.offers?.shareWith ?? []).join(", "),
    migrations: spec.migrations !== undefined,
    migrationCommand: (spec.migrations?.command ?? []).join("\n"),
    migrationArgs: (spec.migrations?.args ?? []).join("\n"),
    migrationTimeoutSeconds:
      spec.migrations?.timeoutSeconds !== undefined ? String(spec.migrations.timeoutSeconds) : "",
    gitlab: gitlab !== undefined,
    gitlabUrl: gitlab?.url ?? DEFAULT_GITLAB_URL,
    gitlabProject: gitlab?.project ?? "",
    gitlabRef: gitlab?.ref ?? DEFAULT_GITLAB_REF,
    gitlabTokenSecretName: gitlab?.tokenSecret.name ?? "",
    gitlabTokenSecretKey: gitlab?.tokenSecret.key ?? DEFAULT_TOKEN_KEY,
    gitlabImageTag: gitlab?.imageTag ?? "",
    gitlabFindByPushTime: gitlab?.findImageByPushTime ?? false,
    forgejo: forgejo !== undefined,
    forgejoConnection: forgejo === undefined ? "" : (forgejo.tokenSecret?.name ?? FORGEJO_BUILTIN_CONNECTION),
    forgejoUrl: forgejo?.url ?? "",
    forgejoBuiltin: forgejo !== undefined && forgejo.url === undefined,
    forgejoRepository: forgejo?.repository ?? "",
    forgejoRef: forgejo?.ref ?? DEFAULT_GITLAB_REF,
    forgejoFollow: forgejo?.tags !== undefined ? "tags" : "branch",
    forgejoTags: forgejo?.tags ?? DEFAULT_TAG_PATTERN,
    forgejoImageTag: forgejo?.imageTag ?? "",
    github: github !== undefined,
    githubConnection: github?.tokenSecret.name ?? "",
    githubUrl: github === undefined ? "" : (github.url ?? GITHUB_DEFAULT_URL),
    githubRepository: github?.repository ?? "",
    githubRef: github?.ref ?? DEFAULT_GITLAB_REF,
    githubFollow: github?.tags !== undefined ? "tags" : "branch",
    githubTags: github?.tags ?? DEFAULT_TAG_PATTERN,
    githubImageTag: github?.imageTag ?? "",
    env: [
      ...env
        .filter((variable) => variable.valueFrom === undefined)
        .map((variable) => ({ name: variable.name, value: variable.value ?? "" })),
      ...(spec.secrets ?? []).map((secret): EnvRow => {
        const stored =
          storedSecrets !== undefined ? storedSecrets.includes(secret.name) : secretsSet(app).has(secret.name);
        return {
          name: secret.name,
          value: "",
          secret: true,
          stored,
          ...(secret.description ? { description: secret.description } : {}),
        };
      }),
    ],
    sharedEnv: (spec.shared ?? []).map((shared) => ({ key: shared.name, name: shared.as ?? shared.name })),
    preservedEnv: env.filter((variable) => variable.valueFrom !== undefined),
  };
}

/**
 * A copy of a value that shares nothing with it.
 *
 * @param value
 * @returns
 */
function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Sets a key to a value, or removes it when there's no value, so the
 * resource written back only has what was asked for.
 *
 * @param target
 * @param key
 * @param value
 */
function setOrDelete<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value === undefined) {
    delete target[key];
  } else {
    target[key] = value;
  }
}

/**
 * A whole number from the form, or nothing when the field is empty or
 * isn't one. Validation is what reports the second case.
 *
 * @param text
 * @returns
 */
function toInteger(text: string): number | undefined {
  const trimmed = text.trim();
  return /^-?\d+$/.test(trimmed) ? Number(trimmed) : undefined;
}

/**
 * Nothing in place of an empty or blank string.
 *
 * @param text
 * @returns
 */
function nonEmpty(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * CPU and memory from the form, over whatever else the resource
 * already asked for.
 *
 * @param form
 * @param base the resource's existing requirements
 * @returns nothing, when nothing at all is asked for
 */
function buildResources(
  form: WebApplicationForm,
  base: ResourceRequirements | undefined,
): ResourceRequirements | undefined {
  const resources: ResourceRequirements = copy(base ?? {});

  for (const [section, cpu, memory] of [
    ["requests", form.cpuRequest, form.memoryRequest],
    ["limits", form.cpuLimit, form.memoryLimit],
  ] as const) {
    const amounts = { ...resources[section] };
    setOrDelete(amounts, "cpu", nonEmpty(cpu));
    setOrDelete(amounts, "memory", nonEmpty(memory));
    setOrDelete(resources, section, Object.keys(amounts).length > 0 ? amounts : undefined);
  }

  return Object.keys(resources).length > 0 ? resources : undefined;
}

/**
 * The resource the form describes.
 *
 * With a base, the result is that resource with the form's fields
 * written over it — metadata, resourceVersion and status included, so
 * a replace made with it is refused if someone else changed the
 * resource in the meantime. Without one, it's a new resource.
 *
 * @param form
 * @param base the resource being edited, if any
 * @returns
 */
export function fromForm(form: WebApplicationForm, base?: WebApplication): WebApplication {
  const app: WebApplication = base
    ? copy(base)
    : {
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: { name: form.name.trim(), namespace: form.namespace.trim() },
        spec: { image: { repository: "" } },
      };
  const spec: WebApplicationSpec = app.spec;

  // Only when it's made: what an application is an environment of
  // isn't the form's to change afterwards
  if (base === undefined && form.environmentOf !== "") {
    spec.environment = { of: form.environmentOf, name: form.environmentName };
  }
  // Who can open it is, for as long as it's an environment
  if (spec.environment !== undefined) {
    if (form.environmentPublic) {
      spec.environment.public = true;
    } else {
      delete spec.environment.public;
    }
  }

  spec.image = { ...spec.image, repository: form.repository.trim(), tag: nonEmpty(form.tag) ?? DEFAULT_TAG };
  spec.replicas = toInteger(form.replicas) ?? DEFAULT_REPLICAS;
  setOrDelete(spec, "region", nonEmpty(form.region));
  // Left out, Cirrus reads it from the image
  const port = toInteger(form.port);
  if (port === undefined) {
    delete spec.port;
  } else {
    spec.port = port;
  }

  const named = form.env.filter((row) => row.name.trim() !== "");
  const env: EnvVar[] = [
    ...named.filter((row) => !row.secret).map((row) => ({ name: row.name.trim(), value: row.value })),
    ...copy(form.preservedEnv),
  ];
  setOrDelete(spec, "env", env.length > 0 ? env : undefined);
  // Names only: the values go to the application's Secret
  const secrets = named
    .filter((row) => row.secret)
    .map((row) => ({ name: row.name.trim(), ...(row.description ? { description: row.description } : {}) }));
  setOrDelete(spec, "secrets", secrets.length > 0 ? secrets : undefined);
  const shared = form.sharedEnv
    .filter((row) => row.key.trim() !== "")
    .map((row) => ({
      name: row.key.trim(),
      ...(row.name.trim() !== "" && row.name.trim() !== row.key.trim() ? { as: row.name.trim() } : {}),
    }));
  setOrDelete(spec, "shared", shared.length > 0 ? shared : undefined);

  setOrDelete(spec, "resources", buildResources(form, spec.resources));

  if (form.gpuVendor === "") {
    delete spec.gpu;
  } else {
    // One is Cirrus's default, so it's left out
    const count = toInteger(form.gpuCount) ?? 1;
    spec.gpu = { ...spec.gpu, vendor: form.gpuVendor, ...(count !== 1 ? { count } : {}) };
    if (count === 1) delete spec.gpu.count;
  }

  const pullSecrets = splitList(form.imagePullSecrets);
  setOrDelete(spec, "imagePullSecrets", pullSecrets.length > 0 ? pullSecrets : undefined);

  const healthPath = nonEmpty(form.healthCheckPath);
  setOrDelete(spec, "healthCheck", healthPath !== undefined ? { ...spec.healthCheck, path: healthPath } : undefined);

  const hostnames = form.hostnames.map((hostname) => hostname.trim().toLowerCase()).filter((name) => name !== "");
  setOrDelete(spec, "hostnames", hostnames.length > 0 ? [...new Set(hostnames)] : undefined);

  setOrDelete(spec, "postgres", form.postgres ? (spec.postgres ?? {}) : undefined);
  setOrDelete(spec, "rabbitmq", form.rabbitmq ? (spec.rabbitmq ?? {}) : undefined);

  if (form.bucket) {
    const bucket = { ...spec.bucket };
    setOrDelete(bucket, "quota", nonEmpty(form.bucketQuota));
    spec.bucket = bucket;
  } else {
    delete spec.bucket;
  }

  const volumes = form.volumes
    .filter((row) => row.name.trim() !== "")
    .map((row): VolumeSpec => {
      const volume: VolumeSpec = { name: row.name.trim(), mountPath: row.mountPath.trim(), size: row.size.trim() };
      // Fast is Cirrus's default, so it's left out
      if (row.type !== "fast") {
        volume.type = row.type;
      }
      // A RAM disk is on whatever node the pod is
      if (row.node.trim() !== "" && row.type !== "ram") {
        volume.node = row.node.trim();
      }
      return volume;
    });
  setOrDelete(spec, "volumes", volumes.length > 0 ? volumes : undefined);

  const connections = form.serviceConnections
    .filter((row) => row.offering.trim() !== "")
    .map((row): ConnectionSpec => {
      const connection: ConnectionSpec = { offering: row.offering.trim() };
      // Left out when it's the application's own, as Cirrus reads it
      const namespace = row.namespace.trim();
      if (namespace !== "" && namespace !== form.namespace.trim()) connection.namespace = namespace;
      const name = row.name.trim();
      if (name !== "" && name !== connection.offering) connection.name = name;
      if (row.apis?.length) connection.apis = row.apis;
      return connection;
    });
  setOrDelete(spec, "connections", connections.length > 0 ? connections : undefined);

  if (form.offers) {
    const offers: OfferSpec = { ...spec.offers };
    setOrDelete(offers, "title", nonEmpty(form.offerTitle));
    setOrDelete(offers, "description", nonEmpty(form.offerDescription));
    setOrDelete(offers, "protocol", form.offerProtocol === "http" ? undefined : nonEmpty(form.offerProtocol));
    setOrDelete(offers, "path", nonEmpty(form.offerPath));
    const apis = tidyApis(form.offerApis);
    setOrDelete(offers, "apis", apis.length > 0 ? apis : undefined);
    const shareWith = splitList(form.offerShareWith);
    setOrDelete(offers, "shareWith", shareWith.length > 0 ? shareWith : undefined);
    spec.offers = offers;
  } else {
    delete spec.offers;
  }

  if (form.migrations) {
    const args = splitLines(form.migrationArgs);
    const migrations = { ...spec.migrations, command: splitLines(form.migrationCommand) };
    setOrDelete(migrations, "args", args.length > 0 ? args : undefined);
    setOrDelete(migrations, "timeoutSeconds", toInteger(form.migrationTimeoutSeconds));
    spec.migrations = migrations;
  } else {
    delete spec.migrations;
  }

  if (form.gitlab && form.imageSource === "gitlab") {
    spec.source = {
      ...spec.source,
      gitlab: {
        ...spec.source?.gitlab,
        url: nonEmpty(form.gitlabUrl) ?? DEFAULT_GITLAB_URL,
        project: form.gitlabProject.trim(),
        ref: nonEmpty(form.gitlabRef) ?? DEFAULT_GITLAB_REF,
        tokenSecret: {
          name: form.gitlabTokenSecretName.trim(),
          key: nonEmpty(form.gitlabTokenSecretKey) ?? DEFAULT_TOKEN_KEY,
        },
        imageTag: nonEmpty(form.gitlabImageTag),
        findImageByPushTime: form.gitlabFindByPushTime || undefined,
      },
    };
    // Left out rather than written empty, so Cirrus finds the tag itself
    const gitlab = spec.source.gitlab!;
    if (gitlab.imageTag === undefined) delete gitlab.imageTag;
    if (gitlab.findImageByPushTime === undefined) delete gitlab.findImageByPushTime;
  } else if (spec.source !== undefined) {
    delete spec.source.gitlab;
  }

  if (form.forgejo && form.imageSource === "forgejo") {
    const forgejo: ForgejoSource = {
      ...spec.source?.forgejo,
      repository: form.forgejoRepository.trim(),
      ref: nonEmpty(form.forgejoRef) ?? DEFAULT_GITLAB_REF,
    };
    // The cluster's own Forgejo, through the connection Cirrus made, is
    // named by nothing at all; Cirrus finds both itself
    const builtinDefault = form.forgejoBuiltin && form.forgejoConnection.trim() === FORGEJO_BUILTIN_CONNECTION;
    setOrDelete(forgejo, "url", form.forgejoBuiltin ? undefined : nonEmpty(form.forgejoUrl));
    setOrDelete(
      forgejo,
      "tokenSecret",
      builtinDefault ? undefined : { name: form.forgejoConnection.trim(), key: DEFAULT_TOKEN_KEY },
    );
    setOrDelete(forgejo, "tags", form.forgejoFollow === "tags" ? nonEmpty(form.forgejoTags) : undefined);
    setOrDelete(forgejo, "imageTag", nonEmpty(form.forgejoImageTag));
    spec.source = { ...spec.source, forgejo };
    delete spec.source.gitlab;
  } else if (spec.source !== undefined) {
    delete spec.source.forgejo;
  }

  if (form.github && form.imageSource === "github") {
    const github: GitHubSource = {
      ...spec.source?.github,
      repository: form.githubRepository.trim(),
      ref: nonEmpty(form.githubRef) ?? DEFAULT_GITLAB_REF,
      tokenSecret: { name: form.githubConnection.trim(), key: DEFAULT_TOKEN_KEY },
    };
    // github.com is what Cirrus takes a source without a url to mean
    const url = nonEmpty(form.githubUrl)?.replace(/\/+$/, "");
    setOrDelete(github, "url", url === undefined || url === GITHUB_DEFAULT_URL ? undefined : url);
    setOrDelete(github, "tags", form.githubFollow === "tags" ? nonEmpty(form.githubTags) : undefined);
    setOrDelete(github, "imageTag", nonEmpty(form.githubImageTag));
    spec.source = { ...spec.source, github };
    delete spec.source.gitlab;
    delete spec.source.forgejo;
  } else if (spec.source !== undefined) {
    delete spec.source.github;
  }
  if (spec.source !== undefined && Object.keys(spec.source).length === 0) {
    delete spec.source;
  }

  return app;
}

// A Service is made with the application's name, and Service names
// are RFC 1035 labels: they have to start with a letter
const APP_NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;

// Secret names are DNS subdomains
const SECRET_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

// What Kubernetes accepts as an environment variable's name
const ENV_NAME = /^[-._a-zA-Z][-._a-zA-Z0-9]*$/;

// A hostname a Gateway listener takes: DNS labels, optionally with a
// wildcard first one
const HOSTNAME = /^(\*\.)?[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$/;

// A region code, as a node's label has it
const REGION = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

// A Kubernetes quantity, near enough: a number and an optional suffix
const QUANTITY = /^\d+(\.\d+)?(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/;

/**
 * What's wrong with the form, by field. Empty when nothing is.
 *
 * Only what can be known without asking the cluster. Whether the
 * namespace allows what's asked for is a warning rather than an error,
 * in warnings.ts, since it can be fixed after the fact.
 *
 * @param form
 * @returns
 */
export function validateForm(form: WebApplicationForm): Partial<Record<keyof WebApplicationForm, string>> {
  const errors: Partial<Record<keyof WebApplicationForm, string>> = {};
  const name = form.name.trim();

  if (form.namespace.trim() === "") {
    errors.namespace = "Choose a namespace.";
  }

  if (name === "") {
    errors.name = "Give the application a name.";
  } else if (name.length > 63 || !APP_NAME.test(name)) {
    errors.name = "Lower-case letters, digits and hyphens, starting with a letter and no longer than 63 characters.";
  }

  const repository = form.repository.trim();
  if (repository === "") {
    errors.repository = "Say which image to run.";
  } else if (/\s/.test(repository)) {
    errors.repository = "An image reference has no spaces in it.";
  } else if (repository.includes("@")) {
    errors.repository = "Leave the digest off; Cirrus pins releases by digest itself.";
  } else if ((repository.split("/").pop() ?? "").includes(":")) {
    errors.repository = "Leave the tag off here and put it in the tag field.";
  }

  const replicas = toInteger(form.replicas);
  if (replicas === undefined || replicas < 0) {
    errors.replicas = "A whole number, zero or more.";
  }

  if (form.region.trim() !== "" && !REGION.test(form.region.trim())) {
    errors.region = "A region code, such as sea.";
  }

  // Blank is fine: Cirrus reads it from the image
  const port = toInteger(form.port);
  if (form.port.trim() !== "" && (port === undefined || port < 1 || port > 65535)) {
    errors.port = "A port number, from 1 to 65535, or blank to use the image's.";
  }

  if (form.healthCheckPath.trim() !== "" && !form.healthCheckPath.trim().startsWith("/")) {
    errors.healthCheckPath = "A path, starting with /.";
  }

  for (const field of ["cpuRequest", "memoryRequest", "cpuLimit", "memoryLimit", "bucketQuota"] as const) {
    const value = form[field].trim();
    if (value !== "" && !QUANTITY.test(value)) {
      errors[field] = "A Kubernetes quantity, such as 250m, 512Mi or 10Gi.";
    }
  }

  if (form.gpuVendor !== "") {
    const count = toInteger(form.gpuCount);
    if (count === undefined || count < 1) {
      errors.gpuCount = "A whole number of cards, one or more.";
    } else if (form.gpuVendor === "nvidia" && count > NVIDIA_GPU_MAX) {
      errors.gpuCount =
        "One: NVIDIA cards are shared by time-slicing, where a second would only be another turn on the same card.";
    }
  }

  const badHost = form.hostnames
    .map((hostname) => hostname.trim().toLowerCase())
    .find((hostname) => hostname !== "" && (hostname.length > 253 || !HOSTNAME.test(hostname)));
  if (badHost !== undefined) {
    errors.hostnames = `${badHost} isn't a hostname. Use the full name, such as app.example.org.`;
  }

  const connectionProblem = connectionsProblem(form.serviceConnections);
  if (connectionProblem !== undefined) {
    errors.serviceConnections = connectionProblem;
  }
  if (form.offers) {
    const badNamespace = splitList(form.offerShareWith).find((each) => !NAMESPACE_NAME.test(each));
    if (badNamespace !== undefined) {
      errors.offerShareWith = `${badNamespace} isn't a namespace's name.`;
    }
    const badApi = tidyApis(form.offerApis).map(apiProblem).find(Boolean);
    if (badApi !== undefined) {
      errors.offerApis = badApi;
    }
    if (form.offerPath.trim() !== "" && !form.offerPath.trim().startsWith("/")) {
      errors.offerPath = "A path, starting with /.";
    }
  }

  const volumeProblem = volumesProblem(form.volumes);
  if (volumeProblem !== undefined) {
    errors.volumes = volumeProblem;
  }

  const envNames = [...form.env, ...form.sharedEnv, ...form.preservedEnv]
    .map((row) => row.name.trim())
    .filter((envName) => envName !== "");
  const badEnv = envNames.find((envName) => !ENV_NAME.test(envName));
  const repeated = envNames.find((envName, index) => envNames.indexOf(envName) !== index);
  const unsetSecret = form.env.find(
    (row) => row.secret && !row.stored && !row.requested && row.name.trim() !== "" && row.value === "",
  );
  if (badEnv !== undefined) {
    errors.env = `${badEnv} can't be an environment variable's name.`;
  } else if (repeated !== undefined) {
    errors.env = `${repeated} is set twice.`;
  } else if (form.env.some((row) => row.name.trim() === "" && row.value !== "")) {
    errors.env = "Every variable with a value needs a name.";
  } else if (unsetSecret !== undefined) {
    errors.env = `Give ${unsetSecret.name.trim()} a value${unsetSecret.description ? ` (${unsetSecret.description})` : ""}. It's kept in a Secret, not in the application.`;
  }

  if (form.migrations) {
    if (splitLines(form.migrationCommand).length === 0) {
      errors.migrationCommand = "Give the command to run, one part per line.";
    }
    const timeout = form.migrationTimeoutSeconds.trim();
    if (timeout !== "" && (toInteger(timeout) ?? 0) < 1) {
      errors.migrationTimeoutSeconds = "A number of seconds, one or more.";
    }
  }

  if (form.gitlab && form.imageSource === "gitlab") {
    const url = form.gitlabUrl.trim();
    const secret = form.gitlabTokenSecretName.trim();
    if (secret === "") {
      errors.gitlabTokenSecretName = "Choose the GitLab connection it updates through.";
    } else if (secret.length > 253 || !SECRET_NAME.test(secret)) {
      errors.gitlabTokenSecretName = "Not a valid Secret name.";
    }
    if (url !== "" && !/^https?:\/\/[^\s/]+/.test(url)) {
      errors.gitlabUrl = "The GitLab instance's address, such as https://gitlab.com.";
    }
    if (form.gitlabProject.trim() === "") {
      errors.gitlabProject = "Choose the project whose images it runs.";
    }
  }

  if (form.forgejo && form.imageSource === "forgejo") {
    const secret = form.forgejoConnection.trim();
    if (secret === "") {
      errors.forgejoConnection = "Choose the Forgejo connection it updates through.";
    } else if (secret.length > 253 || !SECRET_NAME.test(secret)) {
      errors.forgejoConnection = "Not a valid Secret name.";
    }
    if (!form.forgejoBuiltin && !/^https?:\/\/[^\s/]+/.test(form.forgejoUrl.trim())) {
      errors.forgejoConnection = "The connection has no Forgejo address. Choose another.";
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(form.forgejoRepository.trim())) {
      errors.forgejoRepository = "Choose the repository whose images it runs.";
    }
    if (form.forgejoFollow === "tags" && form.forgejoTags.trim() === "") {
      errors.forgejoTags = "Which tags, such as v* for every one starting with v.";
    }
  }

  if (form.github && form.imageSource === "github") {
    const secret = form.githubConnection.trim();
    if (secret === "") {
      errors.githubConnection = "Choose the GitHub connection it updates through.";
    } else if (secret.length > 253 || !SECRET_NAME.test(secret)) {
      errors.githubConnection = "Not a valid Secret name.";
    }
    if (form.githubUrl.trim() !== "" && !/^https?:\/\/[^\s/]+/.test(form.githubUrl.trim())) {
      errors.githubConnection = "The connection has no GitHub address. Choose another.";
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(form.githubRepository.trim())) {
      errors.githubRepository = "Choose the repository whose images it runs.";
    }
    if (form.githubFollow === "tags" && form.githubTags.trim() === "") {
      errors.githubTags = "Which tags, such as v* for every one starting with v.";
    }
  }

  return errors;
}

/**
 * A volume as the form edits it.
 */
export interface VolumeRow {
  name: string;
  mountPath: string;
  size: string;
  type: StorageType;
  // The node it's asked to be on; blank for wherever it's made
  node: string;
}

// A volume's name: a DNS label, as it's half of its claim's name
const VOLUME_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * What's wrong with the volumes, as Cirrus would say it, or nothing.
 * Rows with nothing in them are ignored.
 *
 * @param rows
 * @returns
 */
export function volumesProblem(rows: VolumeRow[]): string | undefined {
  const used = rows.filter((row) => row.name.trim() !== "" || row.mountPath.trim() !== "" || row.size.trim() !== "");
  const names: string[] = [];
  const paths: string[] = [];
  for (const row of used) {
    const name = row.name.trim();
    if (name === "" || name.length > 63 || !VOLUME_NAME.test(name)) {
      return "Name each volume with lower-case letters, digits and hyphens.";
    }
    if (names.includes(name)) {
      return `There are two volumes called ${name}.`;
    }
    names.push(name);
    const path = row.mountPath.trim().replace(/\/+$/, "");
    if (!row.mountPath.trim().startsWith("/") || path === "") {
      return `Mount ${name} at an absolute path other than /, such as /data.`;
    }
    const overlaps = paths.find(
      (other) => other === path || path.startsWith(`${other}/`) || other.startsWith(`${path}/`),
    );
    if (overlaps !== undefined) {
      return `${name} is mounted at ${path}, which overlaps ${overlaps}.`;
    }
    paths.push(path);
    if (!QUANTITY.test(row.size.trim()) || !(parseQuantity(row.size.trim()) ?? 0)) {
      return `Give ${name} a size, such as 10Gi.`;
    }
  }
  // Its pods run on one node, with every volume on disk
  const asked = used.filter((row) => row.type !== "ram" && row.node.trim() !== "");
  const other = asked.find((row) => row.node.trim() !== asked[0]!.node.trim());
  if (other !== undefined) {
    return `${asked[0]!.name} is to be on ${asked[0]!.node.trim()} and ${other.name} on ${other.node.trim()}, but its copies run on one node, with all its volumes.`;
  }
  return undefined;
}

/**
 * A connection as the form edits it.
 */
export interface ConnectionRow {
  offering: string;
  // Blank is the application's own
  namespace: string;
  // What its variables start with; blank is the offering's name
  name: string;
  // The offering's APIs it uses through it, kept as they were
  apis?: string[];
}

// A namespace's name: a DNS label
const NAMESPACE_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * A connection's name as the start of its variables, as Cirrus makes
 * it: upper case, anything but letters and digits as underscores.
 *
 * @param name
 * @returns
 */
export function envPrefix(name: string): string {
  const prefix = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return /^[0-9]/.test(prefix) ? `_${prefix}` : prefix;
}

/**
 * What's wrong with the connections, as Cirrus would say it: two that
 * would set the same variables. Rows with no offering are ignored.
 *
 * @param rows
 * @returns
 */
export function connectionsProblem(rows: ConnectionRow[]): string | undefined {
  const seen = new Map<string, string>();
  for (const row of rows.filter((each) => each.offering.trim() !== "")) {
    const name = row.name.trim() || row.offering.trim();
    const prefix = envPrefix(name);
    const other = seen.get(prefix);
    if (other !== undefined) {
      return `${other} and ${name} would both set ${prefix}_*. Give one a different name.`;
    }
    seen.set(prefix, name);
  }
  return undefined;
}
