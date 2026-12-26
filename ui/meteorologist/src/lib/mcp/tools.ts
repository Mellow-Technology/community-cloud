/**
 * @file
 * The tools an agent is given over MCP, and what each one does.
 *
 * Each runs as the agent's token, so RBAC decides what it may do. A
 * namespace's agent works in the one namespace its token belongs to,
 * and the namespace is never an argument. An organization's agent
 * (../organizations/agents.ts) works in several, so for it every tool
 * takes the namespace as an argument, held to the ones its token works
 * in; see "In an organization" below. For applications: what the namespace can have
 * (./capabilities.ts), list and get, which an edit needs, create and
 * update, and waiting for a rollout, which create and update can also
 * do before they answer (./rollout.ts). What Cirrus says isn't
 * available is left out of create and update, and refused if asked
 * for anyway. For offerings of Services that aren't applications: get,
 * create and update (./offerings.ts). Deleting either is a person's
 * to do in Meteorologist, and so are hostnames (see ./changes.ts and
 * ./offerings.ts for what else is held back, and why).
 *
 * Every answer about an application carries the Dockerfile LABEL for
 * what it needs (../webapp/labels.ts), for the agent to write into
 * the project, so what it found by reading the project's files is
 * kept with the image.
 */
import { KubeError, describeError, isNotFound, type KubeClient } from "../kube/client";
import { emptyForm, fromForm, toForm } from "../webapp/form";
import { appHealth } from "../webapp/health";
import { dockerfileLabels, needsOf } from "../webapp/labels";
import { sharedName } from "../webapp/names";
import { givenVariables } from "../webapp/variables";
import { appHref, requestedServices, specImage } from "../webapp/present";
import {
  DEFAULT_ENVIRONMENT,
  environmentAppName,
  environmentForm,
  environmentNameProblem,
} from "../webapp/environments";
import { releasePolicy, withReleasePolicy } from "../webapp/release";
import { KNOWN_APIS, speaksAll } from "../offerings/apis";
import { PROTOCOLS, type ServiceOffering } from "../offerings/types";
import type { WebApplication } from "../webapp/types";
import { availableProperties, readCapabilities, unavailable, type Capabilities } from "./capabilities";
import { applyChanges, type ApplicationChanges } from "./changes";
import {
  OFFERING_FIELDS,
  applyOfferingChanges,
  describeOffering,
  owningApplication,
  type OfferingChanges,
} from "./offerings";
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS, describeState, waitForRollout, type RolloutOutcome } from "./rollout";

// The APIs an offering speaks, as JSON Schema
const API_LIST_SCHEMA = {
  type: "array",
  description: `The well-known APIs it speaks at its URL, so it can be found by what it does: ${KNOWN_APIS.map((api) => `${api.name} (${api.description})`).join("; ")}. Another of its own is lower case and dotted, such as example.inventory, best with a schema. Replaces the list it had; a schema it had stays when the API's given by name alone.`,
  items: {
    anyOf: [
      { type: "string" },
      {
        type: "object",
        properties: {
          name: { type: "string" },
          schema: { type: "string", description: "The URL of an OpenAPI document or JSON Schema describing it." },
        },
        required: ["name"],
      },
    ],
  },
};

/**
 * What every call comes with: a client acting as the agent, and
 * Meteorologist's address for links. A tool that waits says how it's
 * getting on through progress, when the client asked to hear, and
 * stops when signal says the client has gone.
 */
interface Running {
  kube: KubeClient;
  publicUrl: string;
  progress?: (message: string) => void;
  signal?: AbortSignal;
}

/**
 * What a tool is run with: the above, and the namespace it works in.
 * It's also all of what a namespace's own agent comes with.
 */
export interface ToolContext extends Running {
  namespace: string;
}

/**
 * What an organization's agent comes with: the namespaces its token
 * works in, as Cirrus last said, in place of the one. A tool is only
 * ever run in one of them.
 */
export interface OrganizationContext extends Running {
  organization: string;
  title?: string;
  // The agent, when it's known by name
  agent?: string;
  namespaces: string[];
}

export type AgentContext = ToolContext | OrganizationContext;

/**
 * Whether a call is an organization's agent's.
 *
 * @param context
 * @returns
 */
export function isOrganization(context: AgentContext): context is OrganizationContext {
  return "organization" in context;
}

/**
 * A tool's answer: something to show, and the same as data. An error
 * is the tool saying it couldn't, for the agent to read and act on,
 * not a protocol failure.
 */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
  run(context: ToolContext, args: Record<string, unknown>): Promise<ToolResult>;
}

/**
 * A successful answer.
 *
 * @param data
 * @returns
 */
function answer(data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

/**
 * An answer saying it couldn't, and why.
 *
 * @param message
 * @returns
 */
function refusal(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * An application as an agent is shown it: what it runs and asks for,
 * how it's doing, and the labels for its Dockerfile. Variables read
 * from Secrets are named, never read.
 *
 * @param app
 * @param publicUrl
 * @returns
 */
export function describeApplication(app: WebApplication, publicUrl: string): Record<string, unknown> {
  const spec = app.spec;
  const health = appHealth(app);
  const given = givenVariables(app);
  return {
    name: app.metadata.name,
    image: specImage(app),
    runningImage: app.status?.deployedImage,
    lastDeployed: app.status?.deployedAt,
    health: health.label,
    healthMessage: health.message,
    url: app.status?.url,
    hostnames: spec.hostnames ?? [],
    replicas: spec.replicas,
    region: spec.region,
    port: spec.port ?? app.status?.port,
    healthCheckPath: spec.healthCheck?.path,
    resources: spec.resources,
    gpu: spec.gpu,
    postgres: spec.postgres !== undefined,
    rabbitmq: spec.rabbitmq !== undefined,
    // Its bucket in SeaweedFS, by name, or false when it has none
    bucket:
      spec.bucket === undefined
        ? false
        : {
            name: sharedName(app.metadata.namespace ?? "", app.metadata.name),
            ...(spec.bucket.quota ? { quota: spec.bucket.quota } : {}),
          },
    volumes: spec.volumes ?? [],
    connections: spec.connections ?? [],
    offers: spec.offers,
    migrations: spec.migrations,
    // The newest image's migration Job, kept until the next image's
    // starts, so a person can be told where its logs are
    migrationJob: app.status?.migrationJob,
    env: (spec.env ?? []).map((variable) =>
      variable.valueFrom === undefined
        ? { name: variable.name, value: variable.value ?? "" }
        : { name: variable.name, from: variable.valueFrom },
    ),
    // Whether each has a value, as Cirrus last saw; never the value
    secrets: (spec.secrets ?? []).map((secret) => ({
      name: secret.name,
      ...(secret.description ? { description: secret.description } : {}),
      set: app.status?.environment?.secrets?.find((each) => each.name === secret.name)?.set ?? false,
    })),
    shared: (spec.shared ?? []).map((shared) => {
      const found = app.status?.environment?.shared?.find((each) => each.name === shared.name);
      return {
        name: shared.name,
        variable: shared.as ?? shared.name,
        set: found?.set ?? false,
        ...(found?.kind ? { kind: found.kind } : {}),
      };
    }),
    gitlab: spec.source?.gitlab && {
      project: spec.source.gitlab.project,
      connection: spec.source.gitlab.tokenSecret.name,
      url: spec.source.gitlab.url,
      ref: spec.source.gitlab.ref,
    },
    forgejo: spec.source?.forgejo && {
      repository: spec.source.forgejo.repository,
      ...(spec.source.forgejo.url === undefined
        ? { builtin: true }
        : { connection: spec.source.forgejo.tokenSecret?.name, url: spec.source.forgejo.url }),
      ref: spec.source.forgejo.ref,
      tags: spec.source.forgejo.tags,
    },
    github: spec.source?.github && {
      repository: spec.source.github.repository,
      connection: spec.source.github.tokenSecret.name,
      url: spec.source.github.url,
      ref: spec.source.github.ref,
      tags: spec.source.github.tags,
    },
    // The application it's a copy of, for looking at changes first
    environment: spec.environment,
    latestRelease: app.status?.release,
    // Under "promote" it runs promotedRelease, and latestRelease waits
    releasePolicy: releasePolicy(app),
    promotedRelease: app.spec.release?.promoted,
    conditions: (app.status?.conditions ?? []).map(({ type, status, reason, message }) => ({
      type,
      status,
      reason,
      message,
    })),
    // Every variable it's given, with where from, so its settings can
    // be pointed at real names: Cirrus's report, or the names expected
    // from the spec until there is one
    variables: given.variables,
    variablesReported: given.reported,
    // What the image's labels filled in that the spec leaves out
    detected: app.status?.detected?.applied ?? [],
    page: new URL(appHref(app), publicUrl).toString(),
    dockerfileLabels: dockerfileLabels(needsOf(spec, app.status?.detected)),
  };
}

// The fields create and update share, as JSON Schema
const CHANGES_PROPERTIES: Record<string, unknown> = {
  image: {
    type: "object",
    description:
      "The image to run, without a tag or digest in the repository. Changing it on a live application deploys it.",
    properties: { repository: { type: "string" }, tag: { type: "string", description: "Defaults to latest." } },
    required: ["repository"],
  },
  replicas: { type: "integer", minimum: 0 },
  releasePolicy: {
    type: "string",
    enum: ["promote"],
    description:
      "Leave it out unless asked. \"promote\" has new images wait: Cirrus keeps running the one it has until a person promotes another in Meteorologist, usually what the application's staging environment has been running. Promoting, and going back to automatic, can't be done from here.",
  },
  region: {
    type: ["string", "null"],
    description:
      "The region its pods run in, as a node's topology.kubernetes.io/region code, such as sea. Leave it out unless asked: by default it runs where its namespace places it, beside its database. A namespace that requires its region keeps every pod there, and Cirrus won't roll out an application asking for another; Provisioned says so. null removes it.",
  },
  port: {
    type: ["integer", "null"],
    description: "The port it listens on. Leave it out, or null, to use the image's EXPOSE.",
  },
  healthCheckPath: {
    type: ["string", "null"],
    description: "A path that answers 200 once it's ready, such as /up or /healthz. null removes it.",
  },
  resources: {
    type: "object",
    description: "Kubernetes quantities, such as 250m or 512Mi. null removes one.",
    properties: Object.fromEntries(
      ["cpuRequest", "memoryRequest", "cpuLimit", "memoryLimit"].map((field) => [field, { type: ["string", "null"] }]),
    ),
  },
  gpu: {
    type: ["object", "null"],
    description:
      "A GPU for each copy, only when the application uses one. get_capabilities says which vendors' cards the cluster has, how many and in which regions. Each copy holds its card while it runs, so rollouts replace the copies rather than overlapping them, and a copy waits when every card is taken. The image brings CUDA or ROCm itself. null takes it away.",
    properties: {
      vendor: { type: "string", enum: ["nvidia", "amd"] },
      count: {
        type: "integer",
        minimum: 1,
        description:
          "Cards for each copy, 1 unless said. NVIDIA cards are time-sliced, shared with other pods, and only ever 1.",
      },
    },
    required: ["vendor"],
  },
  postgres: {
    type: "boolean",
    description:
      "true gives it a database of its own on the namespace's Postgres, with DATABASE_URL and PG* variables. Can't be turned off from here.",
  },
  rabbitmq: {
    type: "boolean",
    description: "true gives it a RabbitMQ vhost and user, with AMQP_URL. Can't be turned off from here.",
  },
  bucket: {
    type: ["boolean", "object"],
    description:
      "true, or { quota }, gives it an S3 bucket of its own with S3_* and AWS_* variables. Use path-style addressing. S3_ENDPOINT is inside the cluster; S3_PUBLIC_ENDPOINT, when there is one, is for links handed to browsers. See the server's instructions on buckets. Can't be turned off from here.",
    properties: { quota: { type: "string", description: "Such as 10Gi." } },
  },
  migrations: {
    type: ["object", "null"],
    description:
      "A command run as a Job with each new image, the first one included, before the image is rolled out; the old version keeps serving until it succeeds. It runs once per image, so it must be safe to run again, and must leave the schema usable by the image still running. null stops running one. See the server's instructions on migrations.",
    properties: {
      command: {
        type: "array",
        items: { type: "string" },
        description:
          'Replaces the image\'s entrypoint and runs without a shell: ["bin/rails", "db:migrate"], not ["bin/rails db:migrate"]. For &&, pipes or $VARIABLES, use ["/bin/sh", "-c", "..."].',
      },
      args: { type: "array", items: { type: "string" } },
      timeoutSeconds: {
        type: "integer",
        minimum: 1,
        description: "How long it may run before it counts as failed: 1800 (30 minutes) unless said.",
      },
    },
    required: ["command"],
  },
  env: {
    type: "object",
    description:
      "Plain environment variables by name: a string sets one, null removes it. Anyone who can see the application can read these, so never put secrets here: ask for them in secrets.",
    additionalProperties: { type: ["string", "null"] },
  },
  secrets: {
    type: "array",
    description:
      "Secrets it needs, such as API keys, added to those it has: a name and what it is, never a value. A person sets the value in Meteorologist, and the application isn't rolled out until each has one. Each is set as a variable of its name.",
    items: {
      type: "object",
      properties: {
        name: { type: "string", description: "The variable's name, such as STRIPE_SECRET_KEY." },
        description: {
          type: "string",
          description:
            "What it is and where to get it, for the person setting it: \"Stripe's secret key, from the dashboard's API keys page\".",
        },
      },
      required: ["name"],
    },
  },
  shared: {
    type: "array",
    description:
      "The namespace's shared values it reads, added to those it reads: get_capabilities lists them, plain ones with their values and secret ones by name. Each is set as a variable of its name, or of as.",
    items: {
      type: "object",
      properties: {
        name: { type: "string" },
        as: { type: "string", description: "The variable to set it as, when the application expects another name." },
      },
      required: ["name"],
    },
  },
  volumes: {
    type: "array",
    description:
      "Volumes to add. A disk volume (fast, the default, on NVMe; sata; hdd) is one claim on one node, shared by every copy, which ties the application to that node and makes rollouts stop the old copies before starting the new. ram is a RAM disk per pod, emptied on restart, counted as memory. Migrations don't mount volumes. Existing ones can't be changed or removed from here. See the server's instructions on volumes.",
    items: {
      type: "object",
      properties: {
        name: { type: "string" },
        mountPath: { type: "string" },
        size: { type: "string", description: "Such as 10Gi." },
        type: { type: "string", enum: ["fast", "sata", "hdd", "ram"] },
      },
      required: ["name", "mountPath", "size"],
    },
  },
  connections: {
    type: "array",
    description:
      "ServiceOfferings to connect to, added to those it has: services the namespace can use, its own or shared with it, which get_capabilities lists, with the APIs each speaks. Each sets <NAME>_HOST, <NAME>_PORT, <NAME>_URL and <NAME>_TYPE, <NAME>_APIS when the offering names the APIs it speaks, and the offering's own values, where NAME is the connection's name, or the offering's, in upper case with anything but letters and digits as _. See the server's instructions on connections.",
    items: {
      type: "object",
      properties: {
        offering: { type: "string" },
        namespace: { type: "string", description: "Where the offering is, when it isn't this namespace." },
        name: {
          type: "string",
          description: "What its variables start with, when the application expects other names than the offering's.",
        },
        apis: {
          type: "array",
          items: { type: "string" },
          description:
            "What the application uses it for, of the APIs the offering speaks, such as openai.chat-completions. Written into the image's connects label, so it connects to whatever speaks them where it's deployed.",
        },
      },
      required: ["offering"],
    },
  },
  offers: {
    type: "object",
    description:
      "Offers the application to the rest of its namespace as a ServiceOffering named for it, for its Service's http port, so others connect to it by name. Sharing it with other namespaces, and taking it away, are a person's to do.",
    properties: {
      title: { type: "string", description: 'What it is, in a few words: "Shop API".' },
      description: {
        type: "string",
        description:
          "What it does and how to use it, for whoever chooses what to connect to: its endpoints and how it's authenticated.",
      },
      protocol: { type: "string", enum: [...PROTOCOLS], description: "Decides the URL's scheme; http unless said." },
      path: { type: "string", description: "Added to the URL, such as /api." },
      apis: API_LIST_SCHEMA,
    },
  },
  gitlab: {
    type: "object",
    description:
      "Roll out each image the project's pipelines build. connection is the namespace's GitLab connection, as another application's gitlab.connection shows, or ask a person.",
    properties: {
      project: { type: "string", description: "Its path, such as group/project." },
      connection: { type: "string" },
      url: { type: "string", description: "The GitLab instance; defaults to https://gitlab.com." },
      ref: { type: "string", description: "The branch; defaults to main." },
    },
    required: ["project", "connection"],
  },
  forgejo: {
    type: "object",
    description:
      "Roll out each image pushed to Forgejo's registry for a commit on the branch, whatever pushed it. For the cluster's own Forgejo, give only repository: the namespace's organization there, as get_capabilities' forge shows, with image.repository <forge.registry>/<organization>/<repository name>. For another Forgejo, also connection and url, as another application's forgejo shows, or ask a person.",
    properties: {
      repository: { type: "string", description: "owner/name, such as team-a/shop." },
      connection: { type: "string", description: "Left out for the cluster's own Forgejo." },
      url: { type: "string", description: "Another Forgejo's address. Left out for the cluster's own." },
      ref: { type: "string", description: "The branch; defaults to main." },
      tags: {
        type: "string",
        description:
          "Roll out tags matching this pattern instead of commits on ref, such as v* (* anything, ? one character): the newest version with an image. Empty goes back to following ref.",
      },
    },
    required: ["repository"],
  },
  github: {
    type: "object",
    description:
      "Roll out each image pushed for a commit on the branch of a repository on GitHub, whatever built it. connection is the namespace's GitHub connection, as another application's github.connection shows, or ask a person: tokens are added in Meteorologist, never here. Set image.repository to where the image is pushed, in lower case: ghcr.io/<owner>/<name> with Meteorologist's build workflow.",
    properties: {
      repository: { type: "string", description: "owner/name, such as acme/shop." },
      connection: { type: "string" },
      url: { type: "string", description: "A GitHub Enterprise's address. Left out for github.com." },
      ref: { type: "string", description: "The branch; defaults to main." },
      tags: {
        type: "string",
        description:
          "Roll out tags matching this pattern instead of commits on ref, such as v* (* anything, ? one character): the newest version with an image. Empty goes back to following ref.",
      },
    },
    required: ["repository", "connection"],
  },
};

/**
 * Reads an application, or nothing when there's no such thing.
 *
 * @param context
 * @param name
 * @returns
 */
async function find(context: ToolContext, name: string): Promise<WebApplication | undefined> {
  try {
    return await context.kube.getWebApplication(context.namespace, name);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/**
 * The name argument, or nothing if it's missing.
 *
 * @param args
 * @returns
 */
function nameFrom(args: Record<string, unknown>): string | undefined {
  return typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
}

/**
 * The changes in a tool's arguments: everything but the name.
 *
 * @param args
 * @returns the changes, or why they can't be made: an argument that
 *   isn't one of the fields, such as hostnames, is refused rather than
 *   quietly dropped
 */
function changesFrom(args: Record<string, unknown>): ApplicationChanges | string {
  const { name: _name, wait: _wait, timeoutSeconds: _timeout, ...changes } = args;
  const unknown = Object.keys(changes).filter((field) => !(field in CHANGES_PROPERTIES));
  if (unknown.length > 0) {
    return `${unknown.join(", ")} can't be set from here.${unknown.includes("hostnames") ? " A person gives an application its hostnames in Meteorologist." : ""}`;
  }
  return changes as ApplicationChanges;
}

/**
 * The application, set to wait for promotion where the changes ask.
 * Release settings aren't in the form, so this goes over what the form
 * wrote. Only ever towards waiting: see ./changes.ts.
 *
 * @param app
 * @param changes
 * @returns
 */
function held(app: WebApplication, changes: ApplicationChanges): WebApplication {
  return changes.releasePolicy === "promote" ? withReleasePolicy(app, "promote") : app;
}

// Arguments about waiting, which create and update take beside the
// fields
const WAIT_PROPERTIES: Record<string, unknown> = {
  wait: {
    type: "boolean",
    description:
      "true waits for Cirrus to roll it out before answering, with progress as it goes, as wait_for_rollout does.",
  },
  timeoutSeconds: {
    type: "integer",
    minimum: 1,
    maximum: MAX_WAIT_SECONDS,
    description: `How long to wait, ${DEFAULT_WAIT_SECONDS} seconds unless said. If it runs out, call wait_for_rollout.`,
  },
};

/**
 * How long to wait, from a tool's arguments.
 *
 * @param args
 * @returns
 */
function waitSeconds(args: Record<string, unknown>): number {
  const asked = typeof args.timeoutSeconds === "number" ? Math.floor(args.timeoutSeconds) : DEFAULT_WAIT_SECONDS;
  return Math.min(Math.max(asked, 1), MAX_WAIT_SECONDS);
}

/**
 * Waits for an application's rollout, saying how it's going.
 *
 * @param context
 * @param name
 * @param timeoutSeconds
 * @param generation the change to wait for
 * @returns
 */
async function waitFor(
  context: ToolContext,
  name: string,
  timeoutSeconds: number,
  generation?: number,
): Promise<RolloutOutcome> {
  return waitForRollout(context.kube, context.namespace, name, {
    generation,
    timeoutSeconds,
    onProgress: context.progress,
    signal: context.signal,
  });
}

/**
 * What a wait found, for the answer: whether it's done, and what to
 * do next if it isn't.
 *
 * @param outcome
 * @returns
 */
/**
 * The secrets and shared values an application is waiting for.
 *
 * @param app
 * @returns
 */
function unsetValues(app: WebApplication): string[] {
  const environment = app.status?.environment;
  return [
    ...(environment?.secrets ?? []).filter((each) => !each.set).map((each) => `the secret ${each.name}`),
    ...(environment?.shared ?? []).filter((each) => !each.set).map((each) => `the shared value ${each.name}`),
  ];
}

function rolloutSummary(outcome: RolloutOutcome): Record<string, unknown> {
  const migrationJob = outcome.app.status?.migrationJob;
  let next: string | undefined;
  if (outcome.timedOut) {
    next = "It's still going. Call wait_for_rollout to keep waiting.";
  } else if (!outcome.ok && outcome.health.state === "failing" && unsetValues(outcome.app).length > 0) {
    const waiting = unsetValues(outcome.app);
    next = `It's waiting for ${waiting.join(", ")}. Ask a person to set ${waiting.length === 1 ? "it" : "them"} in Meteorologist: secrets on the application's page (page, in this answer), shared values on the namespace's Environment tab. Then call wait_for_rollout.`;
  } else if (!outcome.ok && outcome.health.state === "failing") {
    next = migrationJob
      ? `Its migration Job is ${migrationJob}, and it won't run again for this image. A person can read its logs, or delete it to run it again; or fix it and roll out a new image.`
      : "Fix what the message says, then update the application to try again.";
  }
  return {
    finished: outcome.finished,
    ok: outcome.ok,
    timedOut: outcome.timedOut,
    state: describeState(outcome),
    waitedSeconds: outcome.waitedSeconds,
    ...(next ? { next } : {}),
  };
}

// An offering's fields, as JSON Schema
const OFFERING_PROPERTIES: Record<string, unknown> = {
  title: { type: "string", description: 'What it is, in a few words: "Product search".' },
  description: {
    type: "string",
    description:
      "What it does and how to use it, for whoever chooses what to connect to: its endpoints, and how it's authenticated.",
  },
  protocol: { type: "string", enum: [...PROTOCOLS], description: "Decides the URL's scheme; http unless said." },
  service: {
    type: "object",
    description: "The Service in this namespace it's for.",
    properties: {
      name: { type: "string" },
      port: {
        type: ["string", "integer"],
        description: "One of its ports, by name or number. Left out, its only port, or the one named http.",
      },
    },
    required: ["name"],
  },
  path: { type: ["string", "null"], description: "Added to the URL: a path, a database, a vhost. null removes it." },
  apis: { ...API_LIST_SCHEMA, type: ["array", "null"] },
  values: {
    type: "object",
    description:
      'More that every connection is given, by name: { region: "sea" } becomes <NAME>_REGION. Never secrets: anyone who can see the offering reads them. null removes one.',
    additionalProperties: { type: ["string", "null"] },
  },
};

/**
 * The changes in an offering tool's arguments, or why they can't be
 * made: anything but the fields, shareWith and secret above all.
 *
 * @param args
 * @returns
 */
function offeringChangesFrom(args: Record<string, unknown>): OfferingChanges | string {
  const { name: _name, ...changes } = args;
  const held = ["shareWith", "secret"].filter((field) => field in changes);
  if (held.length > 0) {
    return `${held.join(" and ")} can't be set from here: sharing an offering with other namespaces, and handing connections a Secret's keys, are a person's to decide, in Meteorologist.`;
  }
  const unknown = Object.keys(changes).filter((field) => !(OFFERING_FIELDS as readonly string[]).includes(field));
  if (unknown.length > 0) return `${unknown.join(", ")} can't be set on an offering.`;
  return changes as OfferingChanges;
}

/**
 * Reads an offering, or nothing when there's no such thing.
 *
 * @param context
 * @param name
 * @returns
 */
async function findOffering(context: ToolContext, name: string): Promise<ServiceOffering | undefined> {
  try {
    return await context.kube.getServiceOffering(context.namespace, name);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

// How many times an update starts again when someone else wrote the
// application between its read and its write
const UPDATE_ATTEMPTS = 3;

/**
 * What an application already has, which asking for again isn't
 * asking for anything new.
 *
 * @param app
 * @param namespace its own
 * @returns
 */
function existing(
  app: WebApplication,
  namespace: string,
): { services: ReadonlySet<string>; connections: ReadonlySet<string> } {
  const services = new Set<string>();
  if (app.spec.postgres !== undefined) services.add("postgres");
  if (app.spec.rabbitmq !== undefined) services.add("rabbitmq");
  if (app.spec.bucket !== undefined) services.add("bucket");
  const connections = new Set(
    (app.spec.connections ?? []).map((each) => `${each.namespace ?? namespace}/${each.offering}`),
  );
  return { services, connections };
}

export const TOOLS: Tool[] = [
  {
    name: "get_capabilities",
    title: "What this namespace can have",
    description:
      "What Cirrus can give applications here, which differs between installs and namespaces: Postgres, RabbitMQ and buckets, each available or not and why; the storage types for volumes; whether applications can have public hostnames; whether network policies limit what they can reach; whether the namespace is closed to the others (isolation); and the services they can connect to, with the APIs each speaks. Read it before creating an application.",
    inputSchema: {
      type: "object",
      properties: {
        apis: {
          type: "array",
          items: { type: "string" },
          description: `Only the services that speak every one of these APIs, such as ["openai.chat-completions"] for an application with an OpenAI client. Known: ${KNOWN_APIS.map((api) => api.name).join(", ")}.`,
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (context, args) => {
      const wanted = Array.isArray(args.apis)
        ? args.apis.filter((each): each is string => typeof each === "string")
        : [];
      const read = await readCapabilities(context.kube, context.namespace);
      const capabilities =
        read === undefined || wanted.length === 0
          ? read
          : {
              ...read,
              offerings: read.offerings.filter((offering) => speaksAll(offering.apis ?? [], wanted)),
            };
      if (capabilities === undefined) {
        return answer({
          namespace: context.namespace,
          reported: false,
          note: "Cirrus hasn't reported what's available here, so nothing is held back; if something isn't, the application's Provisioned condition will say so.",
        });
      }
      return answer({ reported: true, ...capabilities });
    },
  },
  {
    name: "list_applications",
    title: "List applications",
    description: "The web applications in this namespace, with what each runs and how it's doing.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (context) => {
      const apps = await context.kube.listWebApplications(context.namespace);
      return answer({
        namespace: context.namespace,
        applications: apps.map((app) => ({
          name: app.metadata.name,
          image: specImage(app),
          health: appHealth(app).label,
          url: app.status?.url,
          // What Cirrus gives it: Postgres, a bucket, volumes, RabbitMQ,
          // migrations, and the forge it follows
          uses: requestedServices(app),
          gitlab: app.spec.source?.gitlab && {
            project: app.spec.source.gitlab.project,
            connection: app.spec.source.gitlab.tokenSecret.name,
          },
          forgejo: app.spec.source?.forgejo && {
            repository: app.spec.source.forgejo.repository,
            ...(app.spec.source.forgejo.url === undefined ? { builtin: true } : { url: app.spec.source.forgejo.url }),
          },
          github: app.spec.source?.github && {
            repository: app.spec.source.github.repository,
            connection: app.spec.source.github.tokenSecret.name,
          },
        })),
      });
    },
  },
  {
    name: "get_application",
    title: "Get an application",
    description:
      "One web application: its settings, health, Cirrus's conditions, the latest release, and the Dockerfile LABEL for what it needs. With releasePolicy \"promote\" it runs promotedRelease and the latest release waits for a person to promote it. An environment says which application it's of, and its SignInRequired condition who can open it.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Say which application, by name.");
      const app = await find(context, name);
      return app === undefined
        ? refusal(`There's no application called ${name} in ${context.namespace}.`)
        : answer(describeApplication(app, context.publicUrl));
    },
  },
  {
    name: "create_application",
    title: "Create an application",
    description:
      "Makes a web application, which Cirrus deploys with what it asks for. Work out what it needs from the project first (see the server's instructions). It has no hostname, so it's only reachable inside the cluster until a person gives it one in Meteorologist.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Lower-case letters, digits and hyphens, starting with a letter. Its Service has this name.",
        },
        ...CHANGES_PROPERTIES,
        ...WAIT_PROPERTIES,
      },
      required: ["name", "image"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Give the application a name.");
      const changes = changesFrom(args);
      if (typeof changes === "string") return refusal(changes);
      if (changes.image === undefined) return refusal("Say which image it runs.");
      const capabilities = await readCapabilities(context.kube, context.namespace);
      const { form, problems: invalid } = applyChanges(
        { ...emptyForm(context.namespace), name, imageSource: "other" },
        changes,
      );
      const problems = [
        ...unavailable(changes, capabilities, { services: new Set(), connections: new Set() }),
        ...invalid,
      ];
      if (problems.length > 0) return refusal(`Nothing was made:\n- ${problems.join("\n- ")}`);
      const created = await context.kube.createWebApplication(held(fromForm(form), changes));
      if (args.wait !== true) {
        return answer({ created: true, ...describeApplication(created, context.publicUrl) });
      }
      const outcome = await waitFor(context, name, waitSeconds(args), created.metadata.generation);
      return answer({
        created: true,
        rollout: rolloutSummary(outcome),
        ...describeApplication(outcome.app, context.publicUrl),
      });
    },
  },
  {
    name: "create_environment",
    title: "Create an environment of an application",
    description:
      "Makes a copy of an application to look at a change in before the application gets it, such as staging. It's an application of its own, called <of>-<environment>, started from the application's settings, with a database, bucket and queue of its own, all empty, and one copy running. Its secrets are asked for again and have no values: a person sets them in Meteorologist, so a test key can go where the live one would reach real people, and Cirrus holds the rollout until they have. Cirrus keeps it apart from the namespace's other applications on the network, and deletes it with its application. It has no hostname; once a person gives it one, people sign in to open it, and making it public is a person's to do too. Change it afterwards with update_application.",
    inputSchema: {
      type: "object",
      properties: {
        of: { type: "string", description: "The application it's a copy of, which can't be an environment itself." },
        environment: {
          type: "string",
          description: `What the environment is called: lower-case letters, digits and hyphens. ${DEFAULT_ENVIRONMENT} unless said. Applications whose environments share a name can reach each other.`,
        },
        ...WAIT_PROPERTIES,
      },
      required: ["of"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (context, args) => {
      const of = typeof args.of === "string" ? args.of.trim() : "";
      if (of === "") return refusal("Say which application it's an environment of.");
      const unknown = Object.keys(args).filter(
        (field) => !["of", "environment", ...Object.keys(WAIT_PROPERTIES)].includes(field),
      );
      if (unknown.length > 0) {
        return refusal(
          `${unknown.join(", ")} can't be set here. An environment starts as a copy; change it afterwards with update_application.`,
        );
      }
      const environment = typeof args.environment === "string" ? args.environment.trim() : DEFAULT_ENVIRONMENT;
      const badName = environmentNameProblem(environment);
      if (badName !== undefined) return refusal(badName);
      const source = await find(context, of);
      if (source === undefined) return refusal(`There's no application called ${of} in ${context.namespace}.`);
      if (source.spec.environment !== undefined) {
        return refusal(
          `${of} is itself the ${source.spec.environment.name} environment of ${source.spec.environment.of}. Make the environment of ${source.spec.environment.of}.`,
        );
      }
      const name = environmentAppName(of, environment);
      if ((await find(context, name)) !== undefined) {
        return refusal(`There's already an application called ${name} in ${context.namespace}.`);
      }
      const { form, problems } = applyChanges(environmentForm(source, environment), {});
      if (problems.length > 0) return refusal(`Nothing was made:\n- ${problems.join("\n- ")}`);
      const created = await context.kube.createWebApplication(fromForm(form));
      if (args.wait !== true) {
        return answer({ created: true, ...describeApplication(created, context.publicUrl) });
      }
      const outcome = await waitFor(context, name, waitSeconds(args), created.metadata.generation);
      return answer({
        created: true,
        rollout: rolloutSummary(outcome),
        ...describeApplication(outcome.app, context.publicUrl),
      });
    },
  },
  {
    name: "update_application",
    title: "Update an application",
    description:
      "Changes the fields given, and only those; everything else stays as it is. Hostnames aren't changed here, and services, volumes and Secret-backed variables can't be taken away.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, ...CHANGES_PROPERTIES, ...WAIT_PROPERTIES },
      required: ["name"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Say which application, by name.");
      const changes = changesFrom(args);
      if (typeof changes === "string") return refusal(changes);
      const capabilities = await readCapabilities(context.kube, context.namespace);
      for (let attempt = 1; ; attempt += 1) {
        const current = await find(context, name);
        if (current === undefined) return refusal(`There's no application called ${name} in ${context.namespace}.`);
        const { form, problems: invalid } = applyChanges(toForm(current), changes);
        const problems = [...unavailable(changes, capabilities, existing(current, context.namespace)), ...invalid];
        if (problems.length > 0) return refusal(`Nothing was changed:\n- ${problems.join("\n- ")}`);
        try {
          // Over the resource as it was read, so its resourceVersion
          // makes the write fail if anyone changed it since
          const saved = await context.kube.replaceWebApplication(held(fromForm(form, current), changes));
          if (args.wait !== true) {
            return answer({ updated: true, ...describeApplication(saved, context.publicUrl) });
          }
          const outcome = await waitFor(context, name, waitSeconds(args), saved.metadata.generation);
          return answer({
            updated: true,
            rollout: rolloutSummary(outcome),
            ...describeApplication(outcome.app, context.publicUrl),
          });
        } catch (error) {
          const conflict = error instanceof KubeError && error.status === 409;
          if (!conflict || attempt >= UPDATE_ATTEMPTS) throw error;
        }
      }
    },
  },
  {
    name: "wait_for_rollout",
    title: "Wait for a rollout",
    description: `Waits until Cirrus has rolled out the application's latest change and it's healthy, or it fails, or the time runs out (${DEFAULT_WAIT_SECONDS} seconds unless said, at most ${MAX_WAIT_SECONDS}), with progress as it goes: provisioning, migrating, rolling out. If the time runs out it's still going; call this again.`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, timeoutSeconds: WAIT_PROPERTIES.timeoutSeconds },
      required: ["name"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Say which application, by name.");
      const current = await find(context, name);
      if (current === undefined) return refusal(`There's no application called ${name} in ${context.namespace}.`);
      const outcome = await waitFor(context, name, waitSeconds(args), current.metadata.generation);
      return answer({ rollout: rolloutSummary(outcome), ...describeApplication(outcome.app, context.publicUrl) });
    },
  },
  {
    name: "get_offering",
    title: "Get an offering",
    description:
      "One ServiceOffering in this namespace: what it is, its Service, whether it's ready, the variables a connection to it gets, and what's connected.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Say which offering, by name.");
      const offering = await findOffering(context, name);
      return offering === undefined
        ? refusal(`There's no offering called ${name} in ${context.namespace}.`)
        : answer(describeOffering(offering));
    },
  },
  {
    name: "create_offering",
    title: "Create an offering",
    description:
      "Offers a Service in this namespace that isn't an application's, such as something deployed another way, so applications here connect to it by name. For an application, use offers on create_application or update_application instead. It's offered to this namespace; a person shares it with others.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Lower-case letters, digits and hyphens. Connections' variables start with it: search gives SEARCH_URL.",
        },
        ...OFFERING_PROPERTIES,
      },
      required: ["name", "title", "service"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Give the offering a name.");
      const changes = offeringChangesFrom(args);
      if (typeof changes === "string") return refusal(changes);
      const { offering, problems } = applyOfferingChanges(undefined, context.namespace, name, changes);
      if (problems.length > 0) return refusal(`Nothing was made:\n- ${problems.join("\n- ")}`);
      const created = await context.kube.createServiceOffering(offering);
      return answer({ created: true, ...describeOffering(created) });
    },
  },
  {
    name: "update_offering",
    title: "Update an offering",
    description:
      "Changes the fields given of an offering made for a Service, and only those. An application's own offering is changed through offers on update_application. shareWith and secret stay as a person set them.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, ...OFFERING_PROPERTIES },
      required: ["name"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (context, args) => {
      const name = nameFrom(args);
      if (name === undefined) return refusal("Say which offering, by name.");
      const changes = offeringChangesFrom(args);
      if (typeof changes === "string") return refusal(changes);
      for (let attempt = 1; ; attempt += 1) {
        const current = await findOffering(context, name);
        if (current === undefined) return refusal(`There's no offering called ${name} in ${context.namespace}.`);
        const owner = owningApplication(current);
        if (owner !== undefined) {
          return refusal(
            `${name} is the application ${owner}'s own offering: change it through offers on update_application.`,
          );
        }
        const { offering, problems } = applyOfferingChanges(current, context.namespace, name, changes);
        if (problems.length > 0) return refusal(`Nothing was changed:\n- ${problems.join("\n- ")}`);
        try {
          const saved = await context.kube.replaceServiceOffering(offering);
          return answer({ updated: true, ...describeOffering(saved) });
        } catch (error) {
          const conflict = error instanceof KubeError && error.status === 409;
          if (!conflict || attempt >= UPDATE_ATTEMPTS) throw error;
        }
      }
    },
  },
];

// In an organization
//
// An organization's agent is given the same tools, each with one more
// argument, namespace, which is required and may only be one of the
// namespaces the token works in. A call is then run exactly as a
// namespace's agent's would be there, so nothing below knows the
// difference. Two things do differ:
//
// - list_applications may leave the namespace out, and then lists
//   every namespace's, each application with its namespace.
// - create and update show every field. For a namespace's agent they
//   leave out what its namespace can't have, but which namespace a
//   call is for isn't known when the tools are listed, and reading
//   every namespace's capabilities to list them would be a request for
//   each on every connection. What a namespace can't have is still
//   refused when it's asked for, with the reason, and get_capabilities
//   says for each namespace beforehand.
//
// And one tool is added, get_organization, for which namespaces those
// are: they change as the organization does.

// The tool that may be called without a namespace
const ACROSS = "list_applications";

const GET_ORGANIZATION = {
  name: "get_organization",
  title: "Which namespaces this token works in",
  description:
    "The organization this token belongs to and the namespaces it works in, each with its page. Every other tool takes one of them as namespace. The list changes as the organization's namespaces do, or as a person changes where this agent works; call this again if a namespace is refused.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

/**
 * The namespaces a token works in, as a sentence's end.
 *
 * @param context
 * @returns
 */
function namespacesOf(context: OrganizationContext): string {
  return context.namespaces.length > 0 ? context.namespaces.join(", ") : "none yet";
}

/**
 * A tool's arguments with the namespace added, for an organization's
 * agent.
 *
 * @param name the tool's
 * @param inputSchema
 * @param context
 * @returns
 */
function withNamespace(
  name: string,
  inputSchema: Record<string, unknown>,
  context: OrganizationContext,
): Record<string, unknown> {
  const required = Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : [];
  return {
    ...inputSchema,
    properties: {
      namespace: {
        type: "string",
        // An enum can't be empty, and there may be none yet
        ...(context.namespaces.length > 0 ? { enum: context.namespaces } : {}),
        description:
          name === ACROSS
            ? `One of the organization's namespaces this token works in. Left out, every one of them is listed.`
            : `Which of the organization's namespaces this is for: "this namespace" and "here" in the descriptions mean this one. This token works in: ${namespacesOf(context)}.`,
      },
      ...(inputSchema.properties as Record<string, unknown>),
    },
    ...(name === ACROSS ? {} : { required: ["namespace", ...required] }),
  };
}

/**
 * The tools as a client is shown them. For a namespace's agent, create
 * and update are without what the namespace can't have. For an
 * organization's, every tool takes a namespace, and nothing is left
 * out (see "In an organization" above).
 *
 * @param capabilities the namespace's; not used for an organization
 * @param organization the context of an organization's agent
 * @returns
 */
export function listTools(capabilities: Capabilities | undefined, organization?: OrganizationContext) {
  if (organization !== undefined) {
    return [
      GET_ORGANIZATION,
      ...TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
        name,
        title,
        description,
        inputSchema: withNamespace(name, inputSchema, organization),
        annotations,
      })),
    ];
  }
  return TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema:
      name === "create_application" || name === "update_application"
        ? {
            ...inputSchema,
            properties: availableProperties(inputSchema.properties as Record<string, unknown>, capabilities),
          }
        : inputSchema,
    annotations,
  }));
}

/**
 * Whether a call will wait, and so should be answered as a stream: a
 * quiet connection held open for minutes is one a proxy may close.
 *
 * @param name
 * @param args
 * @returns
 */
export function waits(name: string, args: Record<string, unknown>): boolean {
  return name === "wait_for_rollout" || args.wait === true;
}

/**
 * Runs a tool by name, turning a failure into an answer the agent can
 * read.
 *
 * @param context
 * @param name
 * @param args
 * @returns nothing when there's no such tool
 */
export async function callTool(
  context: AgentContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult | undefined> {
  if (isOrganization(context)) return callInOrganization(context, name, args);
  const tool = TOOLS.find((each) => each.name === name);
  if (tool === undefined) return undefined;
  try {
    return await tool.run(context, args);
  } catch (error) {
    return refusal(describeError(error));
  }
}

/**
 * Runs a tool for an organization's agent: in the namespace it names,
 * if that's one its token works in, and not at all otherwise.
 *
 * The check is what makes the answer clear, not what keeps the agent
 * out: the call is made with its token, and the API server refuses a
 * namespace it has no RoleBinding in whatever is decided here.
 *
 * @param context
 * @param name
 * @param args
 * @returns nothing when there's no such tool
 */
async function callInOrganization(
  context: OrganizationContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult | undefined> {
  const { organization, title, agent, namespaces, ...running } = context;
  if (name === GET_ORGANIZATION.name) {
    return answer({
      organization,
      ...(title ? { title } : {}),
      ...(agent ? { agent } : {}),
      namespaces: namespaces.map((each) => ({
        name: each,
        page: new URL(`/namespaces/${encodeURIComponent(each)}`, context.publicUrl).toString(),
      })),
      ...(namespaces.length === 0
        ? {
            note: "This token isn't let in to any namespace yet. A person gives the organization namespaces, or this agent some of them, in Meteorologist.",
          }
        : {}),
    });
  }
  const tool = TOOLS.find((each) => each.name === name);
  if (tool === undefined) return undefined;

  const { namespace: asked, ...rest } = args;
  const run = async (namespace: string): Promise<ToolResult> => {
    try {
      return await tool.run({ ...running, namespace }, rest);
    } catch (error) {
      return refusal(describeError(error));
    }
  };

  if (asked === undefined && name === ACROSS) {
    const applications: Record<string, unknown>[] = [];
    const unread: { namespace: string; message: string }[] = [];
    for (const namespace of namespaces) {
      const listed = await run(namespace);
      if (listed.isError) {
        unread.push({ namespace, message: listed.content[0]?.text ?? "" });
        continue;
      }
      const found = (listed.structuredContent?.applications ?? []) as Record<string, unknown>[];
      applications.push(...found.map((each) => ({ namespace, ...each })));
    }
    return answer({
      organization,
      namespaces,
      applications,
      // Said rather than failing the rest: one namespace that can't be
      // read is usually one Cirrus hasn't let the agent in to yet
      ...(unread.length > 0 ? { unread } : {}),
    });
  }
  if (typeof asked !== "string" || asked.trim() === "") {
    return refusal(
      `Say which namespace, as namespace: this token works in several of the organization ${organization}'s (${namespacesOf(context)}).`,
    );
  }
  if (!namespaces.includes(asked.trim())) {
    return refusal(
      `${asked.trim()} isn't a namespace this token works in. It works in these of the organization ${organization}'s: ${namespacesOf(context)}. get_organization lists them afresh.`,
    );
  }
  return run(asked.trim());
}
