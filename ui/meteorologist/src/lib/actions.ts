"use server";

/**
 * @file
 * Every change the pages make to the cluster, as server actions.
 *
 * Each one is called from a form or a button in the browser and runs
 * here, as the signed-in person, through the same client the pages
 * read with. They report failure in what they return rather than by
 * throwing, since Next hides a thrown error's message in production
 * and "you don't have permission for that" is worth seeing.
 *
 * Nothing the browser sends is trusted to be well formed: the form is
 * validated again here, and a capability has to be one the registry
 * knows.
 */
import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { CREATED_BY_ANNOTATION, TOKEN_LIFETIMES, agentNameProblem, type AgentToken } from "./agents/tokens";
import { CAPABILITIES, capabilityLabelPatch, type CapabilityId } from "./capabilities";
import { forgejoFor } from "./forgejo/api";
import { WORKFLOW_PATH, buildWorkflow } from "./forgejo/workflow";
import { findBuiltinForgejo } from "./forgejo/builtin";
import {
  BUILTIN_CONNECTION as FORGEJO_BUILTIN_CONNECTION,
  CONNECTION_KEY as FORGEJO_CONNECTION_KEY,
  CONNECTION_LABEL as FORGEJO_CONNECTION_LABEL,
  FORGE_ANNOTATION,
  REGISTRY_ANNOTATION as FORGEJO_REGISTRY_ANNOTATION,
  URL_ANNOTATION as FORGEJO_URL_ANNOTATION,
  connectionProblem as forgejoConnectionProblem,
  connectionsIn as forgejoConnectionsIn,
  imageFor as forgejoImageFor,
  normaliseUrl as forgejoNormaliseUrl,
  registryOf,
  type ForgejoConnection,
  type ForgejoRepository,
} from "./forgejo/connections";
import { gitHubFor } from "./github/api";
import {
  CONNECTION_KEY as GITHUB_CONNECTION_KEY,
  FORGE as GITHUB_FORGE,
  connectionProblem as githubConnectionProblem,
  connectionsIn as githubConnectionsIn,
  imageFor as githubImageFor,
  normaliseUrl as githubNormaliseUrl,
  registryOf as githubRegistryOf,
  type GitHubConnection,
  type GitHubRepository,
} from "./github/connections";
import { WORKFLOW_PATH as GITHUB_WORKFLOW_PATH, buildWorkflow as buildGitHubWorkflow } from "./github/workflow";
import { ENV_LABEL, SHARED_ENV, appSecretName, secretChanges, sharedValueUsers, type SharedKind } from "./environment";
import {
  credentialsData,
  domainConflicts,
  fromDnsForm,
  validateDnsForm,
  withNamespace,
  type DnsProviderForm,
} from "./dns/providers";
import {
  annotatedDomains,
  domainProblem,
  normalise as normaliseDomain,
  resourceName as domainResourceName,
} from "./domains/domains";
import { DOMAINS_ANNOTATION } from "./domains/types";
import { DNS_NAMESPACE } from "./dns/types";
import { gitLabFor } from "./gitlab/api";
import {
  BUILDS_CONFIG_MAP,
  buildSettingsFrom,
  buildsConfigMap,
  buildProblems,
  normaliseBuild,
  withProjectBuild,
  type Build,
  type BuildSettings,
} from "./gitlab/builds";
import { newKey } from "./gitlab/buildKeys";
import {
  CONNECTION_KEY,
  CONNECTION_LABEL,
  URL_ANNOTATION,
  connectionProblem,
  connectionsIn,
  imageFor,
  normaliseUrl,
  type GitLabProject,
} from "./gitlab/connections";
import { RUNNER_SECRET, hasRunner, runnerProblem, runnerSecretData, verifyUrl } from "./gitlab/runner";
import { getKube, getViewer } from "./kube";
import { KubeError, describeError, isForbidden, settle, type KubeClient, type OwnerReference } from "./kube/client";
import { recentCallers, type Callers } from "./namespace/callers";
import { USUALLY_TRUSTED, sharedWith, trustedNamespaces } from "./namespace/isolation";
import {
  CREATED_BY,
  DEFAULT_SERVICE_ACCOUNT,
  ISOLATION_LABEL,
  PULL_SECRET_TYPE,
  SETTINGS_NAME,
  defaultPullSecrets,
  dockerConfigJson,
  initialLabels,
  placementPatch,
  pullSecretName,
  toLimitRange,
  toResourceQuota,
  validateNamespaceForm,
  type NamespaceForm,
} from "./namespace/settings";
import { findAdminSecret, readPackageRecords } from "./office";
import {
  fromOrganizationForm,
  fromPlanForm,
  validateOrganizationForm,
  validatePlanForm,
  type OrganizationForm,
  type PlanForm,
} from "./organizations/form";
import { AGENT_KIND, agentsNamespace } from "./organizations/agents";
import { titleOf } from "./organizations/present";
import { fromBucketForm, validateBucketForm, type BucketForm } from "./storage/form";
import { newKeyNames, secretNameProblem } from "./storage/keys";
import { SEAWEED_REF, type ReclaimPolicy, type S3Identity } from "./storage/types";
import {
  fromUserForm,
  newIdentity,
  validateNewUserForm,
  validateUserForm,
  type NewUserForm,
  type UserForm,
} from "./storage/userForm";
import { connectionSecretName, isConnectionSecretKind } from "./webapp/connectionSecrets";
import { confirmsDeletion } from "./webapp/deletion";
import { fromForm, validateForm, type WebApplicationForm } from "./webapp/form";
import { promotionCandidates, withPromoted, withReleasePolicy, type ReleasePolicy } from "./webapp/release";
import { REGISTRY_ANNOTATION, normaliseRegistry } from "./webapp/registry";
import { API_VERSION, KIND, MOVE_ATTEMPT_ANNOTATION, type WebApplication } from "./webapp/types";

/**
 * What an action did: done, with anything worth handing back, or not,
 * with why.
 */
export type ActionResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Runs an action's work, turning a failure into a result.
 *
 * @param work
 * @returns
 */
async function run<T>(work: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    // redirect() works by throwing, and has to be let through
    unstable_rethrow(error);
    return { ok: false, error: describeError(error) };
  }
}

/**
 * Turns a capability on or off for a namespace.
 *
 * @param namespace
 * @param capabilityId
 * @param enabled
 * @returns
 */
export async function setNamespaceCapability(
  namespace: string,
  capabilityId: CapabilityId,
  enabled: boolean,
): Promise<ActionResult> {
  const capability = CAPABILITIES.find((candidate) => candidate.id === capabilityId);
  if (capability === undefined) {
    return { ok: false, error: `There's no capability called ${capabilityId}.` };
  }
  const result = await run(async () => {
    await (await getKube()).patchNamespaceLabels(namespace, capabilityLabelPatch(capability, enabled));
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Closes a namespace to the others on the network, or leaves it open.
 * Open is said rather than left unsaid, so it isn't taken for one
 * nobody has decided about.
 *
 * @param namespace
 * @param closed
 * @returns
 */
export async function setNamespaceIsolation(namespace: string, closed: boolean): Promise<ActionResult> {
  const result = await run(async () => {
    await (await getKube()).patchNamespaceLabels(namespace, { [ISOLATION_LABEL]: closed ? "on" : "off" });
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Who has been connecting to a namespace lately from outside it, for
 * someone about to close it. Hubble answers anyone, so only someone who
 * may close the namespace is told: it names what runs in others.
 *
 * @param namespace
 * @returns
 */
export async function findNamespaceCallers(namespace: string): Promise<ActionResult<Callers>> {
  return run(async () => {
    const kube = await getKube();
    if (!(await kube.canI({ verb: "patch", resource: "namespaces", name: namespace }))) {
      throw new Error("Only someone who can close this namespace can see what connects to it.");
    }
    // A name the API server knows, and so one safe to put in a filter
    const { metadata } = await kube.getNamespace(namespace);
    // Without these, a caller that stays let in is listed as one that
    // won't be: alarming, but nothing is missed
    const [namespaces, offerings] = await Promise.all([
      settle(() => kube.listNamespaces()),
      settle(() => kube.listServiceOfferings(metadata.name)),
    ]);
    return recentCallers(metadata.name, {
      allowed: new Set([...USUALLY_TRUSTED, ...(namespaces.ok ? trustedNamespaces(namespaces.value) : [])]),
      shared: new Set(offerings.ok ? sharedWith(offerings.value).map((each) => each.namespace) : []),
    });
  });
}

/**
 * Creates or updates a WebApplication from the form.
 *
 * An update starts from the resource as it is now, at the version the
 * form was opened with, so fields the form doesn't show are kept and a
 * change someone else made in the meantime is refused rather than
 * overwritten.
 *
 * @param form
 * @param resourceVersion the version the form was opened with, when
 *   editing
 * @returns where the application can be seen
 */
export async function saveWebApplication(
  form: WebApplicationForm,
  resourceVersion?: string,
): Promise<ActionResult<{ namespace: string; name: string }>> {
  const errors = validateForm(form);
  const first = Object.values(errors)[0];
  if (first !== undefined) {
    return { ok: false, error: first };
  }

  const result = await run(async () => {
    const kube = await getKube();
    const namespace = form.namespace.trim();
    const name = form.name.trim();
    const secret = appSecretName(name);
    const labels = { ...CREATED_BY, [ENV_LABEL]: "application" };
    const owner = (app: WebApplication): OwnerReference => ({
      apiVersion: API_VERSION,
      kind: KIND,
      name: app.metadata.name,
      uid: app.metadata.uid ?? "",
    });

    if (resourceVersion === undefined) {
      const changes = secretChanges(form.env, []);
      // The values first, so the first pods find them
      if (Object.keys(changes).length > 0) {
        await kube.patchEnvironmentSecret(namespace, secret, changes, labels);
      }
      const created = await kube.createWebApplication(fromForm(form));
      if (Object.keys(changes).length > 0) {
        await kube.patchEnvironmentSecret(namespace, secret, {}, labels, owner(created));
      }
      return { namespace: created.metadata.namespace ?? namespace, name: created.metadata.name };
    }

    const current = await kube.getWebApplication(namespace, name);
    current.metadata.resourceVersion = resourceVersion;
    const changes = secretChanges(
      form.env,
      (current.spec.secrets ?? []).map((each) => each.name),
    );
    const setting = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== null));
    const removing = Object.fromEntries(Object.entries(changes).filter(([, value]) => value === null));
    // New values before the application reads them, and old ones taken
    // away only once it no longer does
    if (Object.keys(setting).length > 0) {
      await kube.patchEnvironmentSecret(namespace, secret, setting, labels, owner(current));
    }
    const saved = await kube.replaceWebApplication(fromForm(form, current));
    if (Object.keys(removing).length > 0) {
      await kube.patchEnvironmentSecret(namespace, secret, removing, labels, owner(saved));
    }
    return { namespace: saved.metadata.namespace ?? namespace, name: saved.metadata.name };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Deletes a WebApplication, once its name has been typed to confirm.
 *
 * The name is checked here too, so nothing but the confirm dialog can
 * delete through this. Only the WebApplication is deleted; Cirrus and
 * Kubernetes take what it made with it (see lib/webapp/deletion.ts).
 *
 * @param namespace
 * @param name
 * @param typed what was typed to confirm
 * @returns
 */
export async function deleteWebApplication(namespace: string, name: string, typed: string): Promise<ActionResult> {
  if (!confirmsDeletion(typed, name)) {
    return { ok: false, error: `Type ${name} to delete it.` };
  }
  const result = await run(async () => {
    await (await getKube()).deleteWebApplication(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Has an application wait for its releases to be promoted, or take new
 * images as they're found. As the person, so only someone who may edit
 * the application can.
 *
 * @param namespace
 * @param name
 * @param policy
 * @returns
 */
export async function setReleasePolicy(namespace: string, name: string, policy: ReleasePolicy): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    await kube.replaceWebApplication(withReleasePolicy(await kube.getWebApplication(namespace, name), policy));
    return undefined;
  });
  revalidatePath(`/apps/${namespace}/${name}`);
  return result;
}

/**
 * Promotes a release to an application.
 *
 * The image is looked for again among what can be promoted, rather
 * than taken as given, so this runs nothing but an image Cirrus found
 * for the application's own repository, and nothing a copy has stopped
 * running since the page was drawn.
 *
 * @param namespace
 * @param name
 * @param reference the image, as the page listed it
 * @returns
 */
export async function promoteRelease(namespace: string, name: string, reference: string): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    const app = await kube.getWebApplication(namespace, name);
    // Someone who can't list the namespace can still promote the
    // application's own newest
    const others = await settle(() => kube.listWebApplications(namespace));
    const candidate = promotionCandidates(app, others.ok ? others.value : []).find(
      (each) => each.reference === reference,
    );
    if (candidate === undefined) {
      throw new Error("That release can't be promoted any more. Reload the page to see what can.");
    }
    await kube.replaceWebApplication(withPromoted(app, candidate.release));
    return undefined;
  });
  revalidatePath(`/apps/${namespace}/${name}`);
  return result;
}

/**
 * Tries a failed volume move again, by changing the application's
 * move-attempt annotation, which Cirrus watches for. As the person, so
 * only someone who may edit the application can.
 *
 * @param namespace
 * @param name
 * @returns
 */
export async function retryVolumeMove(namespace: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    const app = await kube.getWebApplication(namespace, name);
    app.metadata.annotations = { ...app.metadata.annotations, [MOVE_ATTEMPT_ANNOTATION]: new Date().toISOString() };
    await kube.replaceWebApplication(app);
    return undefined;
  });
  revalidatePath(`/apps/${namespace}/${name}`);
  return result;
}

/**
 * Makes a Bucket from the form, or saves one being edited, starting
 * from the resource as it is at the version the form was opened with,
 * so what the form doesn't show is kept and a change someone else made
 * in the meantime is refused rather than overwritten.
 *
 * @param form
 * @param resourceVersion the version the form was opened with, when
 *   editing
 * @returns where the bucket can be seen
 */
export async function saveBucket(
  form: BucketForm,
  resourceVersion?: string,
): Promise<ActionResult<{ namespace: string; name: string }>> {
  const result = await run(async () => {
    const kube = await getKube();
    const current =
      resourceVersion === undefined ? undefined : await kube.getBucket(form.namespace.trim(), form.name.trim());
    const first = Object.values(validateBucketForm(form, current))[0];
    if (first !== undefined) {
      throw new Error(first);
    }
    if (current === undefined) {
      const created = await kube.createBucket(fromBucketForm(form));
      return { namespace: created.metadata.namespace ?? form.namespace, name: created.metadata.name };
    }
    current.metadata.resourceVersion = resourceVersion;
    const saved = await kube.replaceBucket(fromBucketForm(form, current));
    return { namespace: saved.metadata.namespace ?? form.namespace, name: saved.metadata.name };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Saves an S3Identity, SeaweedFS's S3 user, from the form, starting
 * from the resource as it is at the version the form was opened with.
 *
 * @param form
 * @param resourceVersion the version the form was opened with
 * @returns
 */
export async function saveS3Identity(form: UserForm, resourceVersion: string): Promise<ActionResult> {
  const first = Object.values(validateUserForm(form))[0];
  if (first !== undefined) {
    return { ok: false, error: first };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const current = await kube.getS3Identity(form.namespace, form.name);
    current.metadata.resourceVersion = resourceVersion;
    await kube.replaceS3Identity(fromUserForm(form, current));
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Asks SeaweedFS's operator for a key pair for a user, into the Secret
 * named or one named for the user, keeping clear of names in use.
 *
 * @param kube
 * @param namespace
 * @param identity the S3Identity's resource name
 * @param secretName blank for the one suggested
 * @param reclaimPolicy
 * @param seaweedRef the SeaweedFS the user is in
 * @returns the S3Credentials' name
 */
async function makeKey(
  kube: KubeClient,
  namespace: string,
  identity: string,
  secretName: string,
  reclaimPolicy: ReclaimPolicy,
  seaweedRef: S3Identity["spec"]["seaweedRef"],
): Promise<string> {
  const [existing, secrets] = await Promise.all([
    kube.listS3Credentials(namespace),
    // Only to keep clear of names in use; someone who can't list
    // Secrets just gets the suggestion, and the API server's refusal if
    // it's taken
    settle(() => kube.listSecrets(namespace)),
  ]);
  const taken = secrets.ok ? secrets.value.map((secret) => secret.name) : [];
  const problem = secretNameProblem(secretName, taken);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const names = newKeyNames(identity, existing, taken);
  const created = await kube.createS3Credentials({
    namespace,
    name: names.name,
    identity,
    secretName: secretName.trim() || names.secretName,
    reclaimPolicy,
    seaweedRef,
    labels: CREATED_BY,
  });
  return created.name;
}

/**
 * Asks SeaweedFS's operator for a new key pair for a user, written into
 * a Secret in the user's namespace: the one named, or one named for the
 * user.
 *
 * @param namespace
 * @param identity the S3Identity's resource name
 * @param secretName blank for the one suggested
 * @param reclaimPolicy whether deleting it takes the key out of SeaweedFS
 * @returns the S3Credentials' name
 */
export async function createAccessKey(
  namespace: string,
  identity: string,
  secretName: string,
  reclaimPolicy: ReclaimPolicy,
): Promise<ActionResult<{ name: string }>> {
  if (reclaimPolicy !== "Delete" && reclaimPolicy !== "Retain") {
    return { ok: false, error: "Delete the key with it, or keep it." };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const user = await kube.getS3Identity(namespace, identity);
    return { name: await makeKey(kube, namespace, identity, secretName, reclaimPolicy, user.spec.seaweedRef) };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Makes an S3Identity, SeaweedFS's S3 user, from the form, and its
 * first key with it when asked. A key that can't be made doesn't undo
 * the user: it's said, and one can be made from the user's page.
 *
 * @param form
 * @returns where the user can be seen, and why its key wasn't made if
 *   it wasn't
 */
export async function createS3User(
  form: NewUserForm,
): Promise<ActionResult<{ namespace: string; name: string; keyError?: string }>> {
  const first = Object.values(validateNewUserForm(form))[0];
  if (first !== undefined) {
    return { ok: false, error: first };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const created = await kube.createS3Identity(newIdentity(form, SEAWEED_REF, CREATED_BY));
    const namespace = created.metadata.namespace ?? form.namespace.trim();
    const name = created.metadata.name;
    if (!form.createKey) {
      return { namespace, name };
    }
    try {
      await makeKey(kube, namespace, name, form.secretName, form.keyReclaimPolicy, created.spec.seaweedRef);
      return { namespace, name };
    } catch (error) {
      unstable_rethrow(error);
      return { namespace, name, keyError: describeError(error) };
    }
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Deletes a key, once its S3Credentials' name has been typed to
 * confirm. Whether the key stops working is its reclaim policy's to
 * say (see lib/storage/keys.ts).
 *
 * @param namespace
 * @param name the S3Credentials'
 * @param typed what was typed to confirm
 * @returns
 */
export async function deleteAccessKey(namespace: string, name: string, typed: string): Promise<ActionResult> {
  if (!confirmsDeletion(typed, name)) {
    return { ok: false, error: `Type ${name} to delete it.` };
  }
  const result = await run(async () => {
    await (await getKube()).deleteS3Credentials(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * A key's secret half, read from its Secret as the person asking, so
 * only someone who may read Secrets there sees it.
 *
 * @param namespace
 * @param name the S3Credentials'
 * @returns
 */
export async function revealSecretKey(namespace: string, name: string): Promise<ActionResult<string>> {
  try {
    const kube = await getKube();
    const credentials = (await kube.listS3Credentials(namespace)).find((each) => each.name === name);
    if (credentials?.secretName === undefined) {
      return { ok: false, error: "SeaweedFS's operator hasn't said where this key is yet." };
    }
    const field = credentials.secretKeyField ?? "secretKey";
    const value = await kube.readSecretValue(credentials.secretNamespace ?? namespace, credentials.secretName, field);
    if (value === undefined) {
      return { ok: false, error: `There's no "${field}" in the Secret ${credentials.secretName} yet.` };
    }
    return { ok: true, value };
  } catch (error) {
    unstable_rethrow(error);
    if (isForbidden(error)) {
      return { ok: false, error: "Only people who can read Secrets in this namespace can see a secret key." };
    }
    return { ok: false, error: describeError(error) };
  }
}

/**
 * Deletes a Bucket, once its name has been typed to confirm. Its
 * contents go too only when its reclaim policy is Delete.
 *
 * @param namespace
 * @param name
 * @param typed what was typed to confirm
 * @returns
 */
export async function deleteBucket(namespace: string, name: string, typed: string): Promise<ActionResult> {
  if (!confirmsDeletion(typed, name)) {
    return { ok: false, error: `Type ${name} to delete it.` };
  }
  const result = await run(async () => {
    await (await getKube()).deleteBucket(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * A namespace's GitLab connection, with its token, for a call made
 * here and then.
 *
 * @param kube
 * @param namespace
 * @param name
 * @returns
 */
async function connectionWithToken(
  kube: KubeClient,
  namespace: string,
  name: string,
): Promise<{ url: string; token: string }> {
  const connection = connectionsIn(await kube.listSecrets(namespace)).find((each) => each.name === name);
  if (connection === undefined) {
    throw new Error(`${name} isn't a GitLab connection in ${namespace}.`);
  }
  const token = await kube.readSecretValue(namespace, name, CONNECTION_KEY);
  if (token === undefined || token.trim() === "") {
    throw new Error(`${name} has no token in it. Remove it and add it again.`);
  }
  return { url: connection.url, token: token.trim() };
}

/**
 * Adds a GitLab connection to a namespace: a Secret with the token,
 * marked as a connection, once GitLab has said the token works.
 *
 * The token goes straight from the form to GitLab and the API server;
 * nothing here keeps or logs it.
 *
 * @param namespace
 * @param name
 * @param url the GitLab instance
 * @param token
 * @returns how many projects the token can see
 */
export async function createGitLabConnection(
  namespace: string,
  name: string,
  url: string,
  token: string,
): Promise<ActionResult<{ projects: number }>> {
  const problem = connectionProblem(name, url, token);
  if (problem !== undefined) {
    return { ok: false, error: problem };
  }
  const instance = normaliseUrl(url);
  const result = await run(async () => {
    const projects = await gitLabFor(instance, token.trim()).listProjects();
    await (
      await getKube()
    ).createSecret(
      namespace,
      name.trim(),
      { [CONNECTION_KEY]: token.trim() },
      { ...CREATED_BY, [CONNECTION_LABEL]: "true" },
      "Opaque",
      { [URL_ANNOTATION]: instance },
    );
    return { projects: projects.length };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Removes a GitLab connection, unless an application still updates
 * through it.
 *
 * @param namespace
 * @param name
 * @returns
 */
export async function deleteGitLabConnection(namespace: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    if (!connectionsIn(await kube.listSecrets(namespace)).some((each) => each.name === name)) {
      throw new Error(`${name} isn't a GitLab connection in ${namespace}.`);
    }
    const users = (await kube.listWebApplications(namespace))
      .filter((app) => app.spec.source?.gitlab?.tokenSecret.name === name)
      .map((app) => app.metadata.name);
    if (users.length > 0) {
      throw new Error(`${users.join(", ")} still update through ${name}. Switch them to another connection first.`);
    }
    await kube.deleteSecret(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * The projects a connection's token can see.
 *
 * @param namespace
 * @param connection
 * @param search
 * @returns
 */
export async function findGitLabProjects(
  namespace: string,
  connection: string,
  search: string,
): Promise<ActionResult<GitLabProject[]>> {
  return run(async () => {
    const { url, token } = await connectionWithToken(await getKube(), namespace, connection);
    return gitLabFor(url, token).listProjects(search);
  });
}

/**
 * A project's images, and which of them to run.
 *
 * @param namespace
 * @param connection
 * @param project
 * @returns
 */
export async function findGitLabImages(
  namespace: string,
  connection: string,
  project: GitLabProject,
): Promise<ActionResult<{ images: string[]; suggested?: string }>> {
  return run(async () => {
    const { url, token } = await connectionWithToken(await getKube(), namespace, connection);
    const gitlab = gitLabFor(url, token);
    const repositories = await gitlab.listRepositories(project.id);
    // Before its first image, where one will go is the only suggestion,
    // and listings don't carry it
    const registryPrefix =
      project.registryPrefix ?? (repositories.length !== 1 ? await gitlab.registryPrefix(project.id) : undefined);
    const suggested = imageFor({ ...project, registryPrefix }, repositories);
    // Before the first image there are no repositories, only where one will go
    const images = repositories.length > 0 ? repositories : suggested ? [suggested] : [];
    return { images, suggested };
  });
}

/**
 * A namespace's Forgejo connection, the token in it, and where its API
 * is reached: inside the cluster for the cluster's own Forgejo.
 *
 * @param kube
 * @param namespace
 * @param name
 * @returns
 */
async function forgejoConnectionWithToken(
  kube: KubeClient,
  namespace: string,
  name: string,
): Promise<{ connection: ForgejoConnection; token: string; apiUrl: string }> {
  const connection = forgejoConnectionsIn(await kube.listSecrets(namespace)).find((each) => each.name === name);
  if (connection === undefined) {
    throw new Error(`${name} isn't a Forgejo connection in ${namespace}.`);
  }
  const token = await kube.readSecretValue(namespace, name, FORGEJO_CONNECTION_KEY);
  if (token === undefined || token.trim() === "") {
    throw new Error(`${name} has no token in it.`);
  }
  const builtin = connection.builtin ? await findBuiltinForgejo(kube) : undefined;
  return { connection, token: token.trim(), apiUrl: builtin?.apiUrl ?? connection.url };
}

/**
 * Adds a connection to a Forgejo that isn't the cluster's own, once
 * Forgejo has said the token works. The cluster's own needs none: the
 * namespace's Forgejo capability has Cirrus make it.
 *
 * @param namespace
 * @param name
 * @param url the Forgejo instance
 * @param token
 * @returns the account the token is for
 */
export async function createForgejoConnection(
  namespace: string,
  name: string,
  url: string,
  token: string,
): Promise<ActionResult<{ login: string }>> {
  const problem = forgejoConnectionProblem(name, url, token);
  if (problem !== undefined) {
    return { ok: false, error: problem };
  }
  const instance = forgejoNormaliseUrl(url);
  const result = await run(async () => {
    const login = await forgejoFor(instance, token.trim()).whoAmI();
    await (
      await getKube()
    ).createSecret(
      namespace,
      name.trim(),
      { [FORGEJO_CONNECTION_KEY]: token.trim() },
      { ...CREATED_BY, [FORGEJO_CONNECTION_LABEL]: "true" },
      "Opaque",
      {
        [FORGE_ANNOTATION]: "forgejo",
        [FORGEJO_URL_ANNOTATION]: instance,
        [FORGEJO_REGISTRY_ANNOTATION]: registryOf(instance),
      },
    );
    return { login };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Removes a Forgejo connection, unless an application still updates
 * through it. The cluster's own is Cirrus's, and stays while the
 * namespace has the Forgejo capability.
 *
 * @param namespace
 * @param name
 * @returns
 */
export async function deleteForgejoConnection(namespace: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    const connection = forgejoConnectionsIn(await kube.listSecrets(namespace)).find((each) => each.name === name);
    if (connection === undefined) {
      throw new Error(`${name} isn't a Forgejo connection in ${namespace}.`);
    }
    if (connection.builtin) {
      throw new Error("The cluster's own Forgejo's connection is Cirrus's. It stays while the namespace has Forgejo.");
    }
    const users = (await kube.listWebApplications(namespace))
      .filter((app) => app.spec.source?.forgejo?.tokenSecret?.name === name)
      .map((app) => app.metadata.name);
    if (users.length > 0) {
      throw new Error(`${users.join(", ")} still update through ${name}. Switch them to another connection first.`);
    }
    await kube.deleteSecret(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * The repositories a Forgejo connection's token can see, optionally
 * only those matching a search.
 *
 * @param namespace
 * @param connection
 * @param search
 * @returns
 */
export async function findForgejoRepositories(
  namespace: string,
  connection: string,
  search?: string,
): Promise<ActionResult<ForgejoRepository[]>> {
  return run(async () => {
    const { token, apiUrl } = await forgejoConnectionWithToken(await getKube(), namespace, connection);
    return forgejoFor(apiUrl, token).searchRepositories(search);
  });
}

/**
 * A repository's images, and which of them to run: the one named after
 * it, which Forgejo links to it, even before it's first pushed.
 *
 * @param namespace
 * @param connection
 * @param repository owner/name
 * @returns whole image names, registry included
 */
export async function findForgejoImages(
  namespace: string,
  connection: string,
  repository: string,
): Promise<ActionResult<{ images: string[]; suggested: string }>> {
  return run(async () => {
    const found = await forgejoConnectionWithToken(await getKube(), namespace, connection);
    const [owner, name] = repository.split("/");
    if (!owner || !name) throw new Error("A repository is owner/name.");
    const names = await forgejoFor(found.apiUrl, found.token).listImages(owner, name);
    const images = names.map((image) => `${found.connection.registry}/${owner}/${image}`.toLowerCase());
    const suggested = forgejoImageFor(found.connection, repository);
    return { images: images.length > 0 ? images : [suggested], suggested };
  });
}

/**
 * Whether a repository on the cluster's own Forgejo has the build
 * workflow on a branch.
 *
 * @param namespace
 * @param repository owner/name
 * @param branch
 * @returns
 */
export async function hasForgejoBuild(
  namespace: string,
  repository: string,
  branch: string,
): Promise<ActionResult<boolean>> {
  return run(async () => {
    const { token, apiUrl } = await forgejoConnectionWithToken(await getKube(), namespace, FORGEJO_BUILTIN_CONNECTION);
    return forgejoFor(apiUrl, token).hasFile(repository, WORKFLOW_PATH, branch);
  });
}

/**
 * Commits the build workflow to a repository on the cluster's own
 * Forgejo, so each push to the branch, or each tag matching a pattern
 * for an application following tags, builds its image on the
 * namespace's builder, for Cirrus to roll out.
 *
 * @param namespace
 * @param repository owner/name
 * @param branch where the workflow is committed, and what's built when
 *   no tags are given
 * @param tags what's built instead, for an application following tags
 * @returns the commit
 */
export async function addForgejoBuild(
  namespace: string,
  repository: string,
  branch: string,
  tags?: string,
): Promise<ActionResult<{ commit: string }>> {
  const result = await run(async () => {
    const { token, apiUrl } = await forgejoConnectionWithToken(await getKube(), namespace, FORGEJO_BUILTIN_CONNECTION);
    const forgejo = forgejoFor(apiUrl, token);
    if (await forgejo.hasFile(repository, WORKFLOW_PATH, branch)) {
      throw new Error(`${repository} already has ${WORKFLOW_PATH} on ${branch}.`);
    }
    const commit = await forgejo.addFile(
      repository,
      WORKFLOW_PATH,
      buildWorkflow(tags ? { tags } : { branch }),
      branch,
      "Build the image on each push, for Cirrus to roll out",
    );
    return { commit };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * A namespace's GitHub connection and the token in it.
 *
 * @param kube
 * @param namespace
 * @param name
 * @returns
 */
async function githubConnectionWithToken(
  kube: KubeClient,
  namespace: string,
  name: string,
): Promise<{ connection: GitHubConnection; token: string }> {
  const connection = githubConnectionsIn(await kube.listSecrets(namespace)).find((each) => each.name === name);
  if (connection === undefined) {
    throw new Error(`${name} isn't a GitHub connection in ${namespace}.`);
  }
  const token = await kube.readSecretValue(namespace, name, GITHUB_CONNECTION_KEY);
  if (token === undefined || token.trim() === "") {
    throw new Error(`${name} has no token in it.`);
  }
  return { connection, token: token.trim() };
}

/**
 * Adds a connection to GitHub, once GitHub has said the token works.
 *
 * @param namespace
 * @param name
 * @param url the GitHub: github.com, or a GitHub Enterprise's address
 * @param token
 * @returns the account the token is for
 */
export async function createGitHubConnection(
  namespace: string,
  name: string,
  url: string,
  token: string,
): Promise<ActionResult<{ login: string }>> {
  const problem = githubConnectionProblem(name, url, token);
  if (problem !== undefined) {
    return { ok: false, error: problem };
  }
  const instance = githubNormaliseUrl(url);
  const result = await run(async () => {
    const login = await gitHubFor(instance, token.trim()).whoAmI();
    await (
      await getKube()
    ).createSecret(
      namespace,
      name.trim(),
      { [GITHUB_CONNECTION_KEY]: token.trim() },
      { ...CREATED_BY, [FORGEJO_CONNECTION_LABEL]: "true" },
      "Opaque",
      {
        [FORGE_ANNOTATION]: GITHUB_FORGE,
        [FORGEJO_URL_ANNOTATION]: instance,
        [FORGEJO_REGISTRY_ANNOTATION]: githubRegistryOf(instance),
      },
    );
    return { login };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Removes a GitHub connection, unless an application still updates
 * through it.
 *
 * @param namespace
 * @param name
 * @returns
 */
export async function deleteGitHubConnection(namespace: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    await githubConnectionWithToken(kube, namespace, name);
    const users = (await kube.listWebApplications(namespace))
      .filter((app) => app.spec.source?.github?.tokenSecret.name === name)
      .map((app) => app.metadata.name);
    if (users.length > 0) {
      throw new Error(`${users.join(", ")} still update through ${name}. Switch them to another connection first.`);
    }
    await kube.deleteSecret(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * The repositories a GitHub connection's token can see, optionally
 * only those matching a search.
 *
 * @param namespace
 * @param connection
 * @param search
 * @returns each with the image its builds are pushed as
 */
export async function findGitHubRepositories(
  namespace: string,
  connection: string,
  search?: string,
): Promise<ActionResult<Array<GitHubRepository & { image: string }>>> {
  return run(async () => {
    const found = await githubConnectionWithToken(await getKube(), namespace, connection);
    const repositories = await gitHubFor(found.connection.url, found.token).searchRepositories(search);
    return repositories.map((repository) => ({
      ...repository,
      image: githubImageFor(found.connection, repository.fullName),
    }));
  });
}

/**
 * Whether a repository on GitHub has the build workflow on a branch.
 *
 * @param namespace
 * @param connection
 * @param repository owner/name
 * @param branch
 * @returns
 */
export async function hasGitHubBuild(
  namespace: string,
  connection: string,
  repository: string,
  branch: string,
): Promise<ActionResult<boolean>> {
  return run(async () => {
    const found = await githubConnectionWithToken(await getKube(), namespace, connection);
    return gitHubFor(found.connection.url, found.token).hasFile(repository, GITHUB_WORKFLOW_PATH, branch);
  });
}

/**
 * Commits the build workflow to a repository on GitHub, so each push
 * to the branch, or each tag matching a pattern for an application
 * following tags, builds its image on GitHub's runners and pushes it
 * to GitHub's registry, for Cirrus to roll out.
 *
 * @param namespace
 * @param connection
 * @param repository owner/name
 * @param branch where the workflow is committed, and what's built when
 *   no tags are given
 * @param tags what's built instead, for an application following tags
 * @returns the commit
 */
export async function addGitHubBuild(
  namespace: string,
  connection: string,
  repository: string,
  branch: string,
  tags?: string,
): Promise<ActionResult<{ commit: string }>> {
  const result = await run(async () => {
    const found = await githubConnectionWithToken(await getKube(), namespace, connection);
    const github = gitHubFor(found.connection.url, found.token);
    if (await github.hasFile(repository, GITHUB_WORKFLOW_PATH, branch)) {
      throw new Error(`${repository} already has ${GITHUB_WORKFLOW_PATH} on ${branch}.`);
    }
    const commit = await github.addFile(
      repository,
      GITHUB_WORKFLOW_PATH,
      buildGitHubWorkflow(tags ? { tags } : { branch }, found.connection.registry),
      branch,
      "Build the image on each push, for Cirrus to roll out",
    );
    return { commit };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Changes a namespace's GitLab build settings, making them, with a new
 * key, when there are none yet. Tried again once if they changed in
 * between reading and writing.
 *
 * @param namespace
 * @param change
 */
async function changeBuildSettings(
  namespace: string,
  change: (settings: BuildSettings) => BuildSettings,
): Promise<void> {
  const kube = await getKube();
  for (let attempt = 1; ; attempt += 1) {
    const existing = await kube.getConfigMap(namespace, BUILDS_CONFIG_MAP);
    const settings = buildSettingsFrom(existing) ?? { key: newKey(), build: {}, projects: {} };
    try {
      await kube.saveConfigMap(buildsConfigMap(namespace, change(settings), CREATED_BY, existing));
      return;
    } catch (error) {
      if (attempt >= 2 || !(error instanceof KubeError && error.status === 409)) {
        throw error;
      }
    }
  }
}

/**
 * A build as the browser sent it, checked: what's wrong with it, or the
 * build as it's kept.
 *
 * @param build
 * @returns
 */
function checkedBuild(build: Build): { ok: true; build: Build } | { ok: false; error: string } {
  const problem = Object.values(buildProblems(build))[0];
  return problem === undefined ? { ok: true, build: normaliseBuild(build) } : { ok: false, error: problem };
}

/**
 * Sets where a namespace's projects keep their Dockerfile, bake file
 * and bake target unless they say otherwise. Blanks are the defaults.
 *
 * @param namespace
 * @param build
 * @returns
 */
export async function saveGitLabBuildDefault(namespace: string, build: Build): Promise<ActionResult> {
  const checked = checkedBuild(build);
  if (!checked.ok) {
    return checked;
  }
  const result = await run(async () => {
    await changeBuildSettings(namespace, (settings) => ({ ...settings, build: checked.build }));
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Gives a namespace's build URLs a new key. Every project including
 * the old one fails to start a pipeline until its include is changed.
 *
 * @param namespace
 * @returns
 */
export async function changeGitLabBuildKey(namespace: string): Promise<ActionResult> {
  const result = await run(async () => {
    await changeBuildSettings(namespace, (settings) => ({ ...settings, key: newKey() }));
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Gives a namespace a GitLab runner of its own, or its runner a new
 * token: keeps the token where Cirrus looks for it, and has the
 * builds served for that runner.
 *
 * GitLab is asked first whether it knows the token, so a mistyped one
 * is found here rather than in Cirrus's report a few minutes on. The
 * token goes straight from the form to GitLab and the API server;
 * nothing here keeps or logs it.
 *
 * @param namespace
 * @param url the GitLab instance
 * @param token the runner's authentication token
 * @returns
 */
export async function saveGitLabRunner(namespace: string, url: string, token: string): Promise<ActionResult> {
  const problem = runnerProblem(url, token);
  if (problem !== undefined) {
    return { ok: false, error: problem };
  }
  const result = await run(async () => {
    const data = runnerSecretData(url, token);
    let answer: Response;
    try {
      answer = await fetch(verifyUrl(url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: data.token }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`Couldn't reach ${data.url} to check the token.`);
    }
    if (answer.status === 401 || answer.status === 403) {
      throw new Error(
        `${data.url} doesn't know that token. It should be the one GitLab showed when the runner was created, for a runner that hasn't been deleted since.`,
      );
    }
    if (!answer.ok) {
      throw new Error(`${data.url} answered ${answer.status} when asked about the token.`);
    }
    const kube = await getKube();
    // A new token replaces the old: the Secret has one name
    if (hasRunner(await kube.listSecrets(namespace))) {
      await kube.deleteSecret(namespace, RUNNER_SECRET);
    }
    await kube.createSecret(namespace, RUNNER_SECRET, data, CREATED_BY);
    await changeBuildSettings(namespace, (settings) => ({ ...settings, runner: "cluster" }));
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Takes a namespace's GitLab runner away: Cirrus removes it once the
 * token is gone, and the builds are served for GitLab's runners
 * again. The runner is still listed in GitLab, offline, until
 * it's deleted there.
 *
 * @param namespace
 * @returns
 */
export async function removeGitLabRunner(namespace: string): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    if (hasRunner(await kube.listSecrets(namespace))) {
      await kube.deleteSecret(namespace, RUNNER_SECRET);
    }
    await changeBuildSettings(namespace, ({ runner: _runner, ...settings }) => settings);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Has a namespace's builds served for its own runner, or for
 * GitLab's. It counts from each project's next pipeline.
 *
 * @param namespace
 * @param cluster
 * @returns
 */
export async function setGitLabBuildRunner(namespace: string, cluster: boolean): Promise<ActionResult> {
  const result = await run(async () => {
    await changeBuildSettings(namespace, ({ runner: _runner, ...settings }) =>
      cluster ? { ...settings, runner: "cluster" } : settings,
    );
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Sets where one project keeps its Dockerfile, bake file and bake
 * target. Blanks, and anything the same as the namespace's, are the
 * namespace's.
 *
 * @param namespace
 * @param project its path, as group/name
 * @param build
 * @returns
 */
export async function saveProjectBuild(namespace: string, project: string, build: Build): Promise<ActionResult> {
  const checked = checkedBuild(build);
  if (!checked.ok) {
    return checked;
  }
  if (project.trim() === "") {
    return { ok: false, error: "Choose the application's GitLab project first." };
  }
  const result = await run(async () => {
    await changeBuildSettings(namespace, (settings) => withProjectBuild(settings, project.trim(), checked.build));
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Gives a namespace a DNS provider of its own: its credentials, in a
 * Secret beside where Cirrus runs ExternalDNS, then the DnsProvider
 * that publishes the namespace with them.
 *
 * @param namespace
 * @param form
 * @returns
 */
export async function createDnsProvider(namespace: string, form: DnsProviderForm): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    const existing = await kube.listDnsProviders();
    const first = Object.values(validateDnsForm(form, existing, namespace))[0];
    if (first !== undefined) {
      throw new Error(first);
    }
    const provider = fromDnsForm(form, namespace);
    // Credentials go straight from the form to the API server; nothing
    // here keeps or logs them
    await kube.applySecret(DNS_NAMESPACE, provider.spec.credentialsSecret ?? "", credentialsData(form), {
      ...CREATED_BY,
      "cirrus.community-cloud.technology/dns-provider": provider.metadata.name,
    });
    await kube.applyDnsProvider(provider);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Has an existing DNS provider publish a namespace's routes, or stop.
 *
 * @param namespace
 * @param provider the DnsProvider's name
 * @param publish
 * @returns
 */
export async function setDnsPublishing(namespace: string, provider: string, publish: boolean): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    const providers = await kube.listDnsProviders();
    const current = providers.find((each) => each.metadata.name === provider);
    if (current === undefined) {
      throw new Error(`There's no DNS provider called ${provider}.`);
    }
    const changed = withNamespace(current, namespace, publish);
    const conflict = domainConflicts(
      providers.map((each) => (each === current ? changed : each)),
      provider,
    )[0];
    if (publish && conflict !== undefined) {
      throw new Error(conflict);
    }
    await kube.applyDnsProvider({
      apiVersion: changed.apiVersion,
      kind: changed.kind,
      metadata: { name: changed.metadata.name },
      spec: changed.spec,
    });
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Says a domain is a namespace's, for Cirrus to check. It isn't the
 * namespace's until its TXT record is found.
 *
 * @param namespace
 * @param domain
 * @returns
 */
export async function addDomain(namespace: string, domain: string): Promise<ActionResult> {
  const result = await run(async () => {
    const problem = domainProblem(domain);
    if (problem !== undefined) {
      throw new Error(problem);
    }
    const name = normaliseDomain(domain);
    const kube = await getKube();
    if ((await kube.listDomains(namespace)).some((each) => normaliseDomain(each.spec.domain) === name)) {
      throw new Error(`${name} is already listed for this namespace.`);
    }
    await kube.createDomain({ metadata: { name: domainResourceName(name), namespace }, spec: { domain: name } });
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Removes a Domain, and with it the namespace's hold on the domain.
 *
 * @param namespace
 * @param name the Domain's name
 * @returns
 */
export async function removeDomain(namespace: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    await (await getKube()).deleteDomain(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Sets the domains a namespace holds on a cluster admin's say-so, with
 * no proof. Kept on the Namespace, which the API server only lets
 * someone who can change it write.
 *
 * @param namespace
 * @param domains with commas between; empty takes them all away
 * @returns
 */
export async function setGrantedDomains(namespace: string, domains: string): Promise<ActionResult> {
  const result = await run(async () => {
    const wanted = [...new Set(annotatedDomains(domains))];
    for (const domain of wanted) {
      const problem = domainProblem(domain);
      if (problem !== undefined) {
        throw new Error(`${domain}: ${problem}`);
      }
    }
    await (
      await getKube()
    ).patchNamespaceAnnotations(namespace, { [DOMAINS_ANNOTATION]: wanted.length > 0 ? wanted.join(",") : null });
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Puts a namespace's quota, container defaults and pull Secrets in
 * place. Each is made, replaced or removed to match the form, so
 * clearing a section removes what it made.
 *
 * The defaults go in before the quota: a quota with nothing to state
 * requests for pods that don't would refuse them in the moment
 * between.
 *
 * @param kube
 * @param form
 */
async function applyNamespaceSettings(kube: KubeClient, form: NamespaceForm): Promise<void> {
  const namespace = form.name.trim();

  const limitRange = toLimitRange(form);
  if (limitRange !== undefined) {
    await kube.applyLimitRange(limitRange);
  }
  const quota = toResourceQuota(form);
  if (quota !== undefined) {
    await kube.applyResourceQuota(quota);
  } else {
    await kube.deleteResourceQuota(namespace, SETTINGS_NAME);
  }
  if (limitRange === undefined) {
    await kube.deleteLimitRange(namespace, SETTINGS_NAME);
  }

  // Credentials go straight from the form to the API server; nothing
  // here keeps or logs them
  for (const registry of form.registries) {
    await kube.createSecret(
      namespace,
      pullSecretName(registry.server),
      { ".dockerconfigjson": dockerConfigJson(registry) },
      CREATED_BY,
      PULL_SECRET_TYPE,
      // So the application form can tell which images it's for
      { [REGISTRY_ANNOTATION]: normaliseRegistry(registry.server) },
    );
  }
  await kube.setImagePullSecrets(namespace, DEFAULT_SERVICE_ACCOUNT, defaultPullSecrets(form));
}

/**
 * Makes a namespace, with its capabilities, region and settings.
 *
 * The namespace comes first and the rest after, so a failure part way
 * leaves a namespace that exists; that's said, so the rest can be
 * finished from its page rather than tried again from scratch.
 *
 * @param form
 * @returns the new namespace's name
 */
export async function createNamespace(form: NamespaceForm): Promise<ActionResult<{ name: string }>> {
  const first = Object.values(validateNamespaceForm(form, true))[0];
  if (first !== undefined) {
    return { ok: false, error: first };
  }
  const name = form.name.trim();
  const kube = await getKube();

  const created = await run(() =>
    kube.createNamespace(
      name,
      {
        ...initialLabels(form),
        // A new namespace has nothing to take off, so nothing's null
        ...(placementPatch(form, undefined).labels as Record<string, string>),
      },
      {},
    ),
  );
  if (!created.ok) {
    return created;
  }
  const settled = await run(() => applyNamespaceSettings(kube, form));
  revalidatePath("/", "layout");
  return settled.ok
    ? { ok: true, value: { name } }
    : {
        ok: false,
        error: `${name} was made, but its settings weren't all saved: ${settled.error} Finish them on its page.`,
      };
}

/**
 * Saves an existing namespace's region and settings.
 *
 * @param form
 * @returns
 */
export async function saveNamespaceSettings(form: NamespaceForm): Promise<ActionResult> {
  const first = Object.values(validateNamespaceForm(form, false))[0];
  if (first !== undefined) {
    return { ok: false, error: first };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const namespace = await kube.getNamespace(form.name.trim());
    const placement = placementPatch(form, namespace.metadata);
    if (Object.keys(placement.labels).length > 0) {
      await kube.patchNamespaceLabels(namespace.metadata.name, placement.labels);
    }
    if (Object.keys(placement.annotations).length > 0) {
      await kube.patchNamespaceAnnotations(namespace.metadata.name, placement.annotations);
    }
    await applyNamespaceSettings(kube, form);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * An office application's administrator password, or console token,
 * for someone allowed to read it.
 *
 * Only ever the Secret the package's record names, so the browser
 * can't ask for any other. Read as the person asking: whether they
 * see it is their RBAC's to decide, which for a Secret in cc-office
 * means cluster admins. Read-only, and not logged.
 *
 * @param packageName
 * @returns
 */
export async function revealAdminCredential(packageName: string): Promise<ActionResult<string>> {
  if (typeof packageName !== "string" || !/^[a-z0-9-]+$/.test(packageName)) {
    return { ok: false, error: "That isn't a package name." };
  }

  try {
    const kube = await getKube();
    const secret = findAdminSecret(await readPackageRecords(kube), packageName);
    if (secret === undefined) {
      return { ok: false, error: `${packageName} has no administrator's password on record.` };
    }

    const value = await kube.readSecretValue(secret.namespace, secret.name, secret.key);
    if (value === undefined) {
      return {
        ok: false,
        error: `There's no "${secret.key}" in the Secret ${secret.name} in ${secret.namespace}. Re-running ${packageName}'s install makes it.`,
      };
    }
    return { ok: true, value };
  } catch (error) {
    unstable_rethrow(error);
    if (isForbidden(error)) {
      return {
        ok: false,
        error: "Only people who can read Secrets in this application's namespace, cluster admins, can see this.",
      };
    }
    return { ok: false, error: describeError(error) };
  }
}

/**
 * Makes an agent for a namespace, and its first token. The token is
 * handed back this once and kept nowhere.
 *
 * @param namespace
 * @param name
 * @param days how long the token lasts
 * @returns
 */
export async function createAgent(namespace: string, name: string, days: number): Promise<ActionResult<AgentToken>> {
  const problem = agentNameProblem(name.trim());
  if (problem !== undefined) {
    return { ok: false, error: problem };
  }
  if (!TOKEN_LIFETIMES.includes(days as (typeof TOKEN_LIFETIMES)[number])) {
    return { ok: false, error: "Choose how long the token lasts." };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const viewer = await getViewer();
    await kube.createAgent(namespace, name.trim(), viewer?.username ?? "someone");
    return kube.requestAgentToken(namespace, name.trim(), days * 24 * 60 * 60);
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Another token for an agent. Those made before stay good until they
 * expire.
 *
 * @param namespace
 * @param name
 * @param days
 * @returns
 */
export async function renewAgentToken(
  namespace: string,
  name: string,
  days: number,
): Promise<ActionResult<AgentToken>> {
  if (!TOKEN_LIFETIMES.includes(days as (typeof TOKEN_LIFETIMES)[number])) {
    return { ok: false, error: "Choose how long the token lasts." };
  }
  const result = await run(async () => (await getKube()).requestAgentToken(namespace, name, days * 24 * 60 * 60));
  revalidatePath("/", "layout");
  return result;
}

/**
 * Deletes an agent, which ends every token it has.
 *
 * @param namespace
 * @param name
 * @returns
 */
export async function deleteAgent(namespace: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    await (await getKube()).deleteAgent(namespace, name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

// What a shared value's name may be: an environment variable's
const SHARED_NAME = /^[-._a-zA-Z][-._a-zA-Z0-9]*$/;

/**
 * Sets one of a namespace's shared values (lib/environment.ts): a
 * plain one in its ConfigMap, or a secret one in its Secret, making
 * either if it isn't there. Applications reading it are restarted by
 * Cirrus to pick it up.
 *
 * @param namespace
 * @param key the value's name
 * @param value
 * @param kind
 * @returns
 */
export async function setSharedValue(
  namespace: string,
  key: string,
  value: string,
  kind: SharedKind,
): Promise<ActionResult> {
  const name = key.trim();
  if (!SHARED_NAME.test(name)) {
    return { ok: false, error: "A name an environment variable can have, such as STRIPE_KEY." };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const [configMap, secretKeys] = await Promise.all([
      kube.getConfigMap(namespace, SHARED_ENV),
      settle(() => kube.listSecretKeys(namespace, SHARED_ENV)),
    ]);
    const other =
      kind === "config" ? secretKeys.ok && secretKeys.value?.includes(name) : configMap?.data?.[name] !== undefined;
    if (other) {
      throw new Error(
        `${name} is already a ${kind === "config" ? "secret" : "plain"} value here. Remove that one first.`,
      );
    }
    const labels = { ...CREATED_BY, [ENV_LABEL]: "namespace" };
    if (kind === "secret") {
      await kube.patchEnvironmentSecret(namespace, SHARED_ENV, { [name]: value }, labels);
      return undefined;
    }
    if (configMap !== undefined && configMap.metadata.labels?.[ENV_LABEL] === undefined) {
      throw new Error(
        `There's already a ConfigMap called ${SHARED_ENV} in ${namespace} that Meteorologist didn't make.`,
      );
    }
    await kube.saveConfigMap({
      metadata: { ...(configMap?.metadata ?? { name: SHARED_ENV, namespace }), labels },
      data: { ...configMap?.data, [name]: value },
    });
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Removes one of a namespace's shared values, unless an application
 * still reads it: it would stop starting.
 *
 * @param namespace
 * @param key
 * @param kind
 * @returns
 */
export async function removeSharedValue(namespace: string, key: string, kind: SharedKind): Promise<ActionResult> {
  const result = await run(async () => {
    const kube = await getKube();
    const users = sharedValueUsers(await kube.listWebApplications(namespace), key);
    if (users.length > 0) {
      throw new Error(
        `${users.join(", ")} still ${users.length === 1 ? "reads" : "read"} ${key}. Take it out of them first.`,
      );
    }
    if (kind === "secret") {
      await kube.patchEnvironmentSecret(
        namespace,
        SHARED_ENV,
        { [key]: null },
        { ...CREATED_BY, [ENV_LABEL]: "namespace" },
      );
      return undefined;
    }
    const configMap = await kube.getConfigMap(namespace, SHARED_ENV);
    if (configMap?.data?.[key] === undefined) return undefined;
    const data = { ...configMap.data };
    delete data[key];
    await kube.saveConfigMap({ ...configMap, data });
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * A secret environment value, read on request as the person asking, so
 * only someone who may read Secrets in the namespace sees it. Only from
 * the Secrets Meteorologist keeps them in.
 *
 * @param namespace
 * @param secret the namespace's shared Secret, or an application's
 * @param key
 * @returns
 */
export async function revealEnvironmentValue(
  namespace: string,
  secret: string,
  key: string,
): Promise<ActionResult<string>> {
  if (secret !== SHARED_ENV && !secret.endsWith("-secrets")) {
    return { ok: false, error: "Only environment values can be shown here." };
  }
  return run(async () => {
    const value = await (await getKube()).readSecretValue(namespace, secret, key);
    if (value === undefined) throw new Error(`${key} isn't in ${secret}.`);
    return value;
  });
}

/**
 * One value from a Secret Cirrus made for an application's database,
 * bucket or queue, read on request as the person asking, so only
 * someone who may read Secrets in the namespace sees it. The Secret is
 * named here from the application and the kind, never by the caller.
 *
 * @param namespace
 * @param app the application's name
 * @param kind postgres, bucket or rabbitmq
 * @param key
 * @returns
 */
export async function revealConnectionValue(
  namespace: string,
  app: string,
  kind: string,
  key: string,
): Promise<ActionResult<string>> {
  if (!isConnectionSecretKind(kind)) {
    return { ok: false, error: "Only an application's connection Secrets can be shown here." };
  }
  return run(async () => {
    const secret = connectionSecretName(app, kind);
    const value = await (await getKube()).readSecretValue(namespace, secret, key);
    if (value === undefined) throw new Error(`${key} isn't in ${secret}.`);
    return value;
  });
}

// How often a save is tried when Cirrus writes a status in the middle
// of it. Once is unlikely, so running out means something else is wrong
const SAVE_TRIES = 3;

/**
 * Changes a resource whose status Cirrus keeps writing, refusing only
 * if what people set has changed since the form was opened.
 *
 * Elsewhere that's told by the resourceVersion. An organization's moves
 * each time one of its pods starts, as Cirrus counts it, so going by
 * that would refuse nearly every save for nothing. Its generation only
 * moves with its spec.
 *
 * @param generation the one the form was opened with
 * @param read
 * @param replace given the resource as it is now
 * @returns
 */
async function replaceUnlessEdited<T extends { metadata: { generation?: number } }>(
  generation: number,
  read: () => Promise<T>,
  replace: (current: T) => Promise<T>,
): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    const current = await read();
    if (current.metadata.generation !== generation) {
      throw new KubeError(409, "the object has been modified", "Conflict");
    }
    try {
      return await replace(current);
    } catch (error) {
      if (!(error instanceof KubeError && error.status === 409) || tried === SAVE_TRIES) throw error;
    }
  }
}

/**
 * Makes an Organization from the form, or saves one being edited.
 *
 * @param form
 * @param generation the one the form was opened with, when editing
 * @returns
 */
export async function saveOrganization(
  form: OrganizationForm,
  generation?: number,
): Promise<ActionResult<{ name: string }>> {
  const result = await run(async () => {
    const problem = Object.values(validateOrganizationForm(form))[0];
    if (problem !== undefined) {
      throw new Error(problem);
    }
    const kube = await getKube();
    const saved =
      generation === undefined
        ? await kube.createOrganization(fromOrganizationForm(form))
        : await replaceUnlessEdited(
            generation,
            () => kube.getOrganization(form.name),
            (current) => kube.replaceOrganization(fromOrganizationForm(form, current)),
          );
    return { name: saved.metadata.name };
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Deletes an Organization, once its name has been typed to confirm.
 * Its namespaces are left as they are.
 *
 * @param name
 * @param typed what was typed to confirm
 * @returns
 */
export async function deleteOrganization(name: string, typed: string): Promise<ActionResult> {
  if (!confirmsDeletion(typed, name)) {
    return { ok: false, error: `Type ${name} to delete it.` };
  }
  const result = await run(async () => {
    await (await getKube()).deleteOrganization(name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Makes an OrganizationPlan from the form, or saves one being edited,
 * which changes every organization on it.
 *
 * @param form
 * @param generation the one the form was opened with, when editing
 * @returns
 */
export async function saveOrganizationPlan(form: PlanForm, generation?: number): Promise<ActionResult> {
  const result = await run(async () => {
    const problem = Object.values(validatePlanForm(form))[0];
    if (problem !== undefined) {
      throw new Error(problem);
    }
    const kube = await getKube();
    if (generation === undefined) {
      await kube.createOrganizationPlan(fromPlanForm(form));
    } else {
      await replaceUnlessEdited(
        generation,
        () => kube.getOrganizationPlan(form.name),
        (current) => kube.replaceOrganizationPlan(fromPlanForm(form, current)),
      );
    }
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Deletes an OrganizationPlan, once its name has been typed to confirm,
 * and only when no organization is on it: Cirrus makes nothing new for
 * one whose plan isn't there.
 *
 * @param name
 * @param typed what was typed to confirm
 * @returns
 */
export async function deleteOrganizationPlan(name: string, typed: string): Promise<ActionResult> {
  if (!confirmsDeletion(typed, name)) {
    return { ok: false, error: `Type ${name} to delete it.` };
  }
  const result = await run(async () => {
    const kube = await getKube();
    const on = (await kube.listOrganizations()).filter((each) => each.spec.plan === name);
    if (on.length > 0) {
      throw new Error(`Move ${on.map(titleOf).join(", ")} to another plan first.`);
    }
    await kube.deleteOrganizationPlan(name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

// How long making an agent waits for Cirrus to make its
// ServiceAccount before handing back without a token, and how often
// it looks. Cirrus is told at once, so this is seconds at most; any
// longer and the person is better told to ask again
const AGENT_WAIT_MS = 6_000;
const AGENT_POLL_MS = 500;

/**
 * Whether a lifetime is one that's offered.
 *
 * @param days
 * @returns
 */
function isLifetime(days: number): boolean {
  return TOKEN_LIFETIMES.includes(days as (typeof TOKEN_LIFETIMES)[number]);
}

/**
 * A token for an organization's agent, waiting a moment for Cirrus to
 * have made its ServiceAccount.
 *
 * @param namespace the agents'
 * @param name
 * @param seconds
 * @returns nothing when Cirrus hasn't in time
 */
async function tokenOnceMade(namespace: string, name: string, seconds: number): Promise<AgentToken | undefined> {
  const kube = await getKube();
  for (const until = Date.now() + AGENT_WAIT_MS; ;) {
    try {
      return await kube.requestOrganizationAgentToken(namespace, name, seconds);
    } catch (error) {
      const unmade = error instanceof KubeError && error.status === 409;
      if (!unmade || Date.now() >= until) {
        if (unmade) return undefined;
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, AGENT_POLL_MS));
  }
}

/**
 * Makes an agent for an organization, and its first token if Cirrus
 * has made its ServiceAccount by then. The token is handed back this
 * once and kept nowhere.
 *
 * @param organization
 * @param name
 * @param namespaces where it works; none for every namespace the
 *   organization has
 * @param days how long the token lasts
 * @returns the token, or nothing when Cirrus hasn't made the
 *   ServiceAccount yet and one has to be asked for again
 */
export async function createOrganizationAgent(
  organization: string,
  name: string,
  namespaces: string[],
  days: number,
): Promise<ActionResult<AgentToken | undefined>> {
  const agent = name.trim();
  const problem = agentNameProblem(agent);
  if (problem !== undefined) {
    return { ok: false, error: problem };
  }
  if (!isLifetime(days)) {
    return { ok: false, error: "Choose how long the token lasts." };
  }
  const namespace = agentsNamespace(organization);
  const result = await run(async () => {
    const kube = await getKube();
    const viewer = await getViewer();
    await kube.createOrganizationAgent({
      apiVersion: API_VERSION,
      kind: AGENT_KIND,
      metadata: {
        name: agent,
        namespace,
        annotations: { [CREATED_BY_ANNOTATION]: viewer?.username ?? "someone" },
      },
      spec: namespaces.length > 0 ? { namespaces } : {},
    });
    return tokenOnceMade(namespace, agent, days * 24 * 60 * 60);
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Another token for an organization's agent. Those made before stay
 * good until they expire.
 *
 * @param organization
 * @param name
 * @param days
 * @returns
 */
export async function renewOrganizationAgentToken(
  organization: string,
  name: string,
  days: number,
): Promise<ActionResult<AgentToken>> {
  if (!isLifetime(days)) {
    return { ok: false, error: "Choose how long the token lasts." };
  }
  const result = await run(async () => {
    const token = await tokenOnceMade(agentsNamespace(organization), name, days * 24 * 60 * 60);
    if (token === undefined) {
      throw new Error(
        `Cirrus hasn't made ${name}'s ServiceAccount yet, so there's nothing to make a token for. Try again in a moment; if it stays this way, the agent's status says why.`,
      );
    }
    return token;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Changes where an organization's agent works. Cirrus lets it in to
 * what's listed of the organization's namespaces and takes it out of
 * the rest; its tokens go on working.
 *
 * @param organization
 * @param name
 * @param namespaces none for every namespace the organization has
 * @returns
 */
export async function setOrganizationAgentNamespaces(
  organization: string,
  name: string,
  namespaces: string[],
): Promise<ActionResult> {
  const result = await run(async () => {
    await (await getKube()).setOrganizationAgentNamespaces(agentsNamespace(organization), name, namespaces);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}

/**
 * Deletes an organization's agent, which ends every token it has.
 *
 * @param organization
 * @param name
 * @returns
 */
export async function deleteOrganizationAgent(organization: string, name: string): Promise<ActionResult> {
  const result = await run(async () => {
    await (await getKube()).deleteOrganizationAgent(agentsNamespace(organization), name);
    return undefined;
  });
  revalidatePath("/", "layout");
  return result;
}
