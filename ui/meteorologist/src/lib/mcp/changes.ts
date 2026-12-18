/**
 * @file
 * What an agent may change about an application, and applying that to
 * the form model the pages use.
 *
 * An agent never sends a whole spec. It sends the fields it means to
 * change, and they're laid over the form made from the live resource
 * (../webapp/form.ts), which is then written back over that resource.
 * So whatever it doesn't mention stays as it was, including what the
 * form doesn't show, and the same validation applies as when a person
 * saves.
 *
 * Some things are a person's to do, in Meteorologist, and are refused
 * here rather than ignored, so the agent can say so:
 *
 * - Hostnames aren't in the changes at all. They're a claim on a name
 *   others may want (CC-45), and an application made here is only
 *   reachable inside the cluster until a person gives it one.
 * - Services are only ever added. Turning off a database, bucket or
 *   queue is where data gets lost, or a vhost deleted.
 * - Volumes are only added, never changed or taken away, for the same
 *   reason.
 * - An application can offer itself to the rest of its namespace, but
 *   not to others: shareWith is a trust decision for a person. Nor can
 *   an offer be taken away from here, since whatever connects to it
 *   would stop working.
 * - Secrets are asked for by name and description, never given a
 *   value: a person sets that in Meteorologist, and Cirrus holds the
 *   rollout until they have. Shared values are only added, too.
 * - New images can be made to wait for a person to promote them
 *   (releasePolicy "promote"), which only ever holds a release back.
 *   Promoting one, and going back to automatic, which releases the
 *   newest, are a person's: that's what the waiting is for.
 * - An environment can be made (create_environment in ./tools.ts),
 *   since it starts with no hostname and behind a sign-in. Making it
 *   public is a person's, as hostnames are.
 * - A variable read from a Secret or ConfigMap can't be set or
 *   removed: the application's own secrets, the namespace's shared
 *   values, or anything else. The agent never sees what's in them, and
 *   replacing one with a plain value would put a secret in the spec.
 */
import { BUILTIN_CONNECTION as FORGEJO_BUILTIN_CONNECTION } from "../forgejo/connections";
import {
  DEFAULT_GITLAB_REF,
  DEFAULT_GITLAB_URL,
  DEFAULT_TOKEN_KEY,
  GPU_VENDORS,
  type GpuVendor,
  type StorageType,
} from "../webapp/types";
import { apiNameProblem, apisFromArgument } from "../offerings/apis";
import { PROTOCOLS } from "../offerings/types";
import { validateForm, type ConnectionRow, type WebApplicationForm } from "../webapp/form";

/**
 * The fields an agent may set, all optional. In an update, a field
 * left out is left as it is.
 */
export interface ApplicationChanges {
  image?: { repository: string; tag?: string };
  replicas?: number;
  // A region code; null runs it wherever its namespace places it
  region?: string | null;
  // Nothing (null) to read it from the image's EXPOSE
  port?: number | null;
  healthCheckPath?: string | null;
  resources?: Partial<Record<"cpuRequest" | "memoryRequest" | "cpuLimit" | "memoryLimit", string | null>>;
  // A GPU for each copy; null takes it away
  gpu?: { vendor: GpuVendor; count?: number } | null;
  postgres?: boolean;
  rabbitmq?: boolean;
  bucket?: boolean | { quota?: string };
  migrations?: { command: string[]; args?: string[]; timeoutSeconds?: number } | null;
  // A value sets the variable; null removes it
  env?: Record<string, string | null>;
  // Secrets it needs, by name, for a person to give values to; added
  // to those it has
  secrets?: Array<{ name: string; description?: string }>;
  // The namespace's shared values it reads; added to those it reads
  shared?: Array<{ name: string; as?: string }>;
  volumes?: Array<{ name: string; mountPath: string; size: string; type?: StorageType }>;
  connections?: Array<{ offering: string; namespace?: string; name?: string; apis?: unknown }>;
  // Its own ServiceOffering, for other applications in the namespace;
  // shareWith, which reaches others, is a person's to set
  offers?:
    | {
        title?: string;
        description?: string;
        protocol?: string;
        path?: string;
        // Names, or { name, schema }; replaces the list it had
        apis?: unknown;
        shareWith?: unknown;
      }
    | false
    | null;
  gitlab?: { project: string; connection: string; url?: string; ref?: string };
  forgejo?: { repository: string; connection?: string; url?: string; ref?: string; tags?: string };
  github?: { repository: string; connection: string; url?: string; ref?: string; tags?: string };
  // Only "promote": new images then wait for a person. It isn't in
  // the form, so ./tools.ts lays it over what the form writes
  releasePolicy?: string;
}

// The form's fields, as an agent knows them: its own names for them
const FIELD_NAMES: Partial<Record<keyof WebApplicationForm, string>> = {
  repository: "image.repository",
  tag: "image.tag",
  healthCheckPath: "healthCheckPath",
  cpuRequest: "resources.cpuRequest",
  memoryRequest: "resources.memoryRequest",
  cpuLimit: "resources.cpuLimit",
  memoryLimit: "resources.memoryLimit",
  bucketQuota: "bucket.quota",
  gpuCount: "gpu.count",
  migrationCommand: "migrations.command",
  migrationTimeoutSeconds: "migrations.timeoutSeconds",
  serviceConnections: "connections",
  gitlabTokenSecretName: "gitlab.connection",
  gitlabUrl: "gitlab.url",
  gitlabProject: "gitlab.project",
  forgejoConnection: "forgejo.connection",
  forgejoRepository: "forgejo.repository",
  forgejoTags: "forgejo.tags",
  githubConnection: "github.connection",
  githubRepository: "github.repository",
  githubTags: "github.tags",
};

/**
 * The form with the changes laid over it, and what couldn't be done.
 * The form given is left alone.
 *
 * @param base the form for the application as it is, or an empty one
 * @param changes
 * @returns the new form, and a sentence for each change refused or
 *   field that isn't valid; empty when it can be saved
 */
export function applyChanges(
  base: WebApplicationForm,
  changes: ApplicationChanges,
): { form: WebApplicationForm; problems: string[] } {
  const form = structuredClone(base);
  const problems: string[] = [];
  // Secrets still without a value are waiting for a person, not
  // something an agent's change has to fill in
  form.env = form.env.map((row) => (row.secret && !row.stored ? { ...row, requested: true } : row));

  if (changes.image !== undefined) {
    form.repository = changes.image.repository;
    if (changes.image.tag !== undefined) form.tag = changes.image.tag;
  }
  if (changes.releasePolicy !== undefined && changes.releasePolicy !== "promote") {
    problems.push(
      'releasePolicy can only be set to "promote" from here. Going back to automatic releases the newest image, which is a person\'s to do in Meteorologist, as promoting one is.',
    );
  }
  if (changes.replicas !== undefined) form.replicas = String(changes.replicas);
  if (changes.region !== undefined) form.region = changes.region ?? "";
  if (changes.port !== undefined) form.port = changes.port === null ? "" : String(changes.port);
  if (changes.healthCheckPath !== undefined) form.healthCheckPath = changes.healthCheckPath ?? "";
  for (const [field, value] of Object.entries(changes.resources ?? {})) {
    if (field in form && value !== undefined) {
      form[field as "cpuRequest" | "memoryRequest" | "cpuLimit" | "memoryLimit"] = value ?? "";
    }
  }

  if (changes.gpu === null) {
    form.gpuVendor = "";
  } else if (changes.gpu !== undefined) {
    if ((GPU_VENDORS as readonly string[]).includes(changes.gpu.vendor)) {
      form.gpuVendor = changes.gpu.vendor;
      form.gpuCount = String(changes.gpu.count ?? 1);
    } else {
      problems.push(`gpu.vendor: one of ${GPU_VENDORS.join(", ")}.`);
    }
  }

  for (const service of ["postgres", "rabbitmq"] as const) {
    if (changes[service] === true) form[service] = true;
    if (changes[service] === false && base[service]) {
      problems.push(`${service} can't be turned off from here. A person does that in Meteorologist.`);
    }
  }
  if (changes.bucket === false) {
    if (base.bucket) problems.push("The bucket can't be turned off from here. A person does that in Meteorologist.");
  } else if (changes.bucket !== undefined) {
    form.bucket = true;
    if (typeof changes.bucket === "object" && changes.bucket.quota !== undefined) {
      form.bucketQuota = changes.bucket.quota;
    }
  }

  if (changes.migrations === null) {
    form.migrations = false;
  } else if (changes.migrations !== undefined) {
    form.migrations = true;
    form.migrationCommand = changes.migrations.command.join("\n");
    form.migrationArgs = (changes.migrations.args ?? []).join("\n");
    form.migrationTimeoutSeconds =
      changes.migrations.timeoutSeconds === undefined ? "" : String(changes.migrations.timeoutSeconds);
  }

  for (const [name, value] of Object.entries(changes.env ?? {})) {
    // The application's own secrets, the namespace's shared values,
    // and anything else read from elsewhere
    const readFromElsewhere =
      form.env.some((row) => row.name === name && row.secret) ||
      form.sharedEnv.some((row) => row.name === name) ||
      form.preservedEnv.some((variable) => variable.name === name);
    if (readFromElsewhere) {
      problems.push(`${name} is read from a Secret or ConfigMap, so it can't be changed from here.`);
      continue;
    }
    const rows = form.env.filter((row) => row.name !== name);
    form.env = value === null ? rows : [...rows, { name, value }];
  }

  for (const secret of changes.secrets ?? []) {
    const name = secret.name.trim();
    const existing = form.env.find((row) => row.name === name);
    if (existing?.secret) continue;
    if (existing !== undefined) {
      problems.push(`${name} is already a plain variable. Remove it from env first, then ask for it as a secret.`);
      continue;
    }
    form.env.push({
      name,
      value: "",
      secret: true,
      requested: true,
      ...(secret.description ? { description: secret.description } : {}),
    });
  }

  for (const shared of changes.shared ?? []) {
    const key = shared.name.trim();
    if (form.sharedEnv.some((row) => row.key === key)) continue;
    form.sharedEnv.push({ key, name: shared.as?.trim() || key });
  }

  for (const volume of changes.volumes ?? []) {
    const existing = form.volumes.find((row) => row.name === volume.name);
    // Which node it's on is a person's to choose: moving one stops the
    // application while its data is copied
    const row = { ...volume, type: volume.type ?? "fast", node: existing?.node ?? "" };
    if (existing === undefined) {
      form.volumes.push(row);
    } else if (JSON.stringify(existing) !== JSON.stringify(row)) {
      problems.push(`The volume ${volume.name} is already there. A person changes it in Meteorologist.`);
    }
  }

  for (const connection of changes.connections ?? []) {
    const row: ConnectionRow = {
      offering: connection.offering,
      namespace: connection.namespace ?? "",
      name: connection.name ?? "",
    };
    if (connection.apis !== undefined) {
      const apis = Array.isArray(connection.apis) ? connection.apis : [connection.apis];
      const bad = apis.find((api) => typeof api !== "string" || apiNameProblem(api) !== undefined);
      if (bad !== undefined) {
        problems.push(
          `connections.apis: ${String(bad)} isn't an API's name: lower case, dotted, such as openai.chat-completions.`,
        );
        continue;
      }
      if (apis.length > 0) row.apis = [...new Set(apis as string[])];
    }
    const existing = form.serviceConnections.find(
      (each) => each.offering === row.offering && each.namespace === row.namespace && each.name === row.name,
    );
    if (existing === undefined) form.serviceConnections.push(row);
    // The same connection, saying what it's used for
    else if (row.apis !== undefined) existing.apis = row.apis;
  }

  if (changes.offers === null || changes.offers === false) {
    if (base.offers) {
      problems.push(
        "It can't stop offering itself from here: whatever connects to it would stop working. A person does that in Meteorologist.",
      );
    }
  } else if (changes.offers !== undefined) {
    if (changes.offers.shareWith !== undefined) {
      problems.push(
        "offers.shareWith can't be set from here: sharing with other namespaces is a person's decision, in Meteorologist. It's offered to its own namespace.",
      );
    }
    form.offers = true;
    if (changes.offers.title !== undefined) form.offerTitle = changes.offers.title;
    if (changes.offers.description !== undefined) form.offerDescription = changes.offers.description;
    if (changes.offers.protocol !== undefined) {
      if ((PROTOCOLS as readonly string[]).includes(changes.offers.protocol)) {
        form.offerProtocol = changes.offers.protocol;
      } else {
        problems.push(`offers.protocol: one of ${PROTOCOLS.join(", ")}.`);
      }
    }
    if (changes.offers.path !== undefined) form.offerPath = changes.offers.path;
    if (changes.offers.apis !== undefined) {
      const given = apisFromArgument(changes.offers.apis ?? [], "offers.apis");
      if (given.problems.length > 0) problems.push(...given.problems);
      // A schema it had stays when the API's given by name alone
      else
        form.offerApis = given.apis.map(
          (api) => (api.schema === undefined && form.offerApis.find((had) => had.name === api.name)) || api,
        );
    }
  }

  if (changes.gitlab !== undefined) {
    form.imageSource = "gitlab";
    form.gitlab = true;
    form.gitlabProject = changes.gitlab.project;
    form.gitlabTokenSecretName = changes.gitlab.connection;
    form.gitlabTokenSecretKey = DEFAULT_TOKEN_KEY;
    form.gitlabUrl = changes.gitlab.url ?? (base.gitlab ? base.gitlabUrl : DEFAULT_GITLAB_URL);
    form.gitlabRef = changes.gitlab.ref ?? (base.gitlab ? base.gitlabRef : DEFAULT_GITLAB_REF);
  }

  if (changes.forgejo !== undefined) {
    const { repository, connection, url, ref, tags } = changes.forgejo;
    // No connection, or Cirrus's own: the cluster's own Forgejo, named
    // by nothing but the repository
    const builtin = connection === undefined || connection === FORGEJO_BUILTIN_CONNECTION;
    form.imageSource = "forgejo";
    form.forgejo = true;
    form.forgejoRepository = repository;
    form.forgejoConnection = builtin ? FORGEJO_BUILTIN_CONNECTION : connection;
    form.forgejoBuiltin = builtin;
    form.forgejoUrl = builtin ? "" : (url ?? (base.forgejo && !base.forgejoBuiltin ? base.forgejoUrl : ""));
    form.forgejoRef = ref ?? (base.forgejo ? base.forgejoRef : DEFAULT_GITLAB_REF);
    // Given, tags decides; an empty one goes back to the branch; left
    // out, whatever it followed stays
    if (tags !== undefined) {
      form.forgejoFollow = tags.trim() === "" ? "branch" : "tags";
      if (tags.trim() !== "") form.forgejoTags = tags.trim();
    } else if (!base.forgejo) {
      form.forgejoFollow = "branch";
    }
    if (!builtin && form.forgejoUrl === "") {
      problems.push("forgejo.url: another Forgejo's connection needs its address, as its connection shows.");
    }
  }

  if (changes.github !== undefined) {
    const { repository, connection, url, ref, tags } = changes.github;
    form.imageSource = "github";
    form.github = true;
    form.githubRepository = repository;
    form.githubConnection = connection;
    // Left out, the GitHub it followed before, and github.com for one
    // that followed none
    form.githubUrl = url ?? (base.github ? base.githubUrl : "");
    form.githubRef = ref ?? (base.github ? base.githubRef : DEFAULT_GITLAB_REF);
    // Given, tags decides; an empty one goes back to the branch; left
    // out, whatever it followed stays
    if (tags !== undefined) {
      form.githubFollow = tags.trim() === "" ? "branch" : "tags";
      if (tags.trim() !== "") form.githubTags = tags.trim();
    } else if (!base.github) {
      form.githubFollow = "branch";
    }
  }

  for (const [field, message] of Object.entries(validateForm(form))) {
    problems.push(`${FIELD_NAMES[field as keyof WebApplicationForm] ?? field}: ${message}`);
  }
  return { form, problems };
}
