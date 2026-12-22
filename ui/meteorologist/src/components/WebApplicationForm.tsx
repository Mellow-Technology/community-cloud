"use client";

/**
 * @file
 * The guided setup for a WebApplication, for creating one and for
 * editing it.
 *
 * Laid out as numbered steps in the order someone thinks about an
 * application: where it lives, what it runs, how it runs, how it's
 * reached, its storage over the network and on its node, the network
 * services it's given, what it connects to, what it offers, how it's
 * updated, and its settings. Each
 * shared service says what it hands the application, so choosing one
 * doesn't mean reading Cirrus's source to find the variable names.
 *
 * When a choice needs something the namespace doesn't allow, the form
 * says so beside the choice and offers to allow it there and then.
 *
 * An image from GitLab is chosen, not typed: through one of the
 * namespace's GitLab connections (made on the namespace's GitLab page,
 * apart from any one application), from the projects its token can
 * see. That also tells Cirrus everything it needs to roll out new
 * images as pipelines build them.
 *
 * The conversion to and from the resource, the validation and the
 * warnings are all in src/lib/webapp, where they're tested; this only
 * draws them.
 */
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useTransition, type ReactNode } from "react";
import { Disclosure } from "gui-mellow/Accordion";
import { Table } from "gui-mellow/Table";
import { Alert } from "gui-mellow/Alert";
import { Badge } from "gui-mellow/Badge";
import { Button } from "gui-mellow/Button";
import { SelectField, TextField } from "gui-mellow/Field";
import { Steps } from "gui-mellow/Steps";
import { Switch } from "gui-mellow/Switch";

import { revealEnvironmentValue, saveWebApplication, setNamespaceCapability } from "@/lib/actions";
import { appSecretName, type SharedKind } from "@/lib/environment";
import { enabledCapabilities, type Capability } from "@/lib/capabilities";
import { publisherOf } from "@/lib/dns/providers";
import type { DnsProvider } from "@/lib/dns/types";
import { CONNECTION_KEY, type GitLabConnection } from "@/lib/gitlab/connections";
import type { ForgejoConnection } from "@/lib/forgejo/connections";
import type { GitHubConnection } from "@/lib/github/connections";
import {
  DEFAULT_TAG_PATTERN,
  forgejoConnectionFields,
  githubConnectionFields,
  soleConnection,
  splitList,
  validateForm,
  type EnvRow,
  type SharedEnvRow,
  type ImageSource,
  type VolumeRow,
  type WebApplicationForm as FormModel,
} from "@/lib/webapp/form";
import { REGIONS, regionName, sortRegions } from "@/lib/regions";
import { regionChoice, regionProblem } from "@/lib/webapp/region";
import { pullSecretsFor, registryOf, type PullSecret } from "@/lib/webapp/registry";
import {
  DEFAULT_GITLAB_REF,
  GPU_VENDOR_NAMES,
  GPU_VENDORS,
  STORAGE_TYPES,
  type GpuVendor,
  type StorageType,
  type VolumeStatus,
} from "@/lib/webapp/types";
import { ChoiceField } from "@/components/ChoiceField";
import { FormFooter } from "@/components/FormFooter";
import { ForgejoImagePicker } from "./ForgejoImagePicker";
import { GitHubImagePicker } from "./GitHubImagePicker";
import { GitLabImagePicker } from "./GitLabImagePicker";
import { ServiceConnections, ServiceOffer } from "./ServiceConnections";
import type { OfferingChoice } from "@/lib/offerings/present";
import type { Gpus } from "@/lib/mcp/capabilities";
import { allHeld, gpuSharing, gpuSupply, volumeKeepsFromGpu } from "@/lib/webapp/gpu";
import { projectsFor } from "@/lib/gitlab/projects";
import { postgresDatabase } from "@/lib/postgres";
import { hostnameWarning } from "@/lib/domains/domains";
import type { DomainsReport } from "@/lib/domains/types";
import { capabilityWarnings, postgresNote, type CapabilityWarning } from "@/lib/webapp/warnings";
import styles from "./WebApplicationForm.module.scss";
import { useAnnounce } from "@/components/StatusBar";
import { forgeTabHref } from "@/lib/namespace/tabs";

/**
 * A namespace the application could go in, with its labels so the form
 * can tell what it allows.
 */
export interface NamespaceChoice {
  name: string;
  labels: Record<string, string>;
  // Whether the person may turn a capability on here themselves
  canChangeCapabilities: boolean;
  // Undefined wherever it couldn't be found out
  hasPostgres?: boolean;
  storageQuota?: string;
  storageUsed?: string;
  gitlabConnections?: GitLabConnection[];
  // Its Forgejo connections, the cluster's own first
  forgejoConnections?: ForgejoConnection[];
  githubConnections?: GitHubConnection[];
  // Its registry credentials, and which registries each is for
  pullSecrets?: PullSecret[];
  // The DNS providers publishing its routes
  dnsProviders?: DnsProvider[];
  // Its shared environment values, by name only
  sharedEnv?: Array<{ key: string; kind: SharedKind }>;
  // The cluster's GPUs by vendor, as Cirrus reports them to it
  gpus?: Gpus[];
  // Each disk type's nodes, where a volume of it can be
  diskNodes?: Partial<Record<string, string[]>>;
  // The domains it holds, and whether hostnames have to be under one;
  // missing when Cirrus hasn't said
  domains?: DomainsReport;
}

export interface WebApplicationFormProps {
  initial: FormModel;
  namespaces: NamespaceChoice[];
  // The ServiceOfferings the person can see, to connect to
  offerings: OfferingChoice[];
  // Present when editing: the version the form was opened at
  resourceVersion?: string;
  // The regions the cluster's nodes are in; empty when they couldn't
  // be listed, and every region is offered
  regions?: string[];
  // Present when editing: where its volumes are, as Cirrus reports
  volumes?: VolumeStatus[];
}

/**
 * @param props
 * @returns
 */
export function WebApplicationForm({
  initial,
  namespaces: initialNamespaces,
  offerings,
  resourceVersion,
  regions = [],
  volumes,
}: WebApplicationFormProps) {
  const router = useRouter();
  const announce = useAnnounce();
  const editing = resourceVersion !== undefined;
  const [form, setForm] = useState(initial);
  // An application that already names its credentials keeps them
  const [pullAuto, setPullAuto] = useState(initial.imagePullSecrets.trim() === "");
  const [namespaces, setNamespaces] = useState(initialNamespaces);
  const [attempted, setAttempted] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [saving, startSaving] = useTransition();

  const errors = useMemo(() => validateForm(form), [form]);
  const shownErrors = attempted ? errors : {};
  const namespace = namespaces.find((choice) => choice.name === form.namespace);
  // Only what's on the form now: a volume taken off is no longer in the way
  const gpuBlocked =
    form.gpuVendor === ""
      ? undefined
      : volumeKeepsFromGpu(
          form.gpuVendor,
          namespace?.gpus?.find((each) => each.vendor === form.gpuVendor),
          // Where each will be: where it's asked to be, once it's moved
          volumes?.flatMap((volume) => {
            const row = form.volumes.find((each) => each.name === volume.name);
            if (row === undefined) return [];
            return [row.node.trim() !== "" ? { ...volume, node: row.node.trim() } : volume];
          }),
        );
  const warnings = capabilityWarnings(form, namespace?.labels);
  const postgres = namespace && postgresNote(namespace);
  const placement = regionChoice(namespace?.labels);
  const misplaced = regionProblem(form, namespace?.labels);
  const offeredRegions = regions.length > 0 ? regions : REGIONS.map((region) => region.code);
  const connections = namespace?.gitlabConnections ?? [];
  // An application's connection that's an unmarked Secret, from
  // before connections, is still offered
  const connectionChoices =
    form.gitlabTokenSecretName !== "" && !connections.some((each) => each.name === form.gitlabTokenSecretName)
      ? [...connections, { name: form.gitlabTokenSecretName, url: form.gitlabUrl }]
      : connections;
  const fromGitLab = form.imageSource === "gitlab";
  const fromForgejo = form.imageSource === "forgejo";
  const forgejoConnections = namespace?.forgejoConnections ?? [];
  const forgejoChosen = forgejoConnections.find((each) => each.name === form.forgejoConnection);
  // Whether the image comes from a forge that can say when there's a
  // new one, and whether it's set to roll those out
  const fromGitHub = form.imageSource === "github";
  const githubConnections = namespace?.githubConnections ?? [];
  const githubChosen = githubConnections.find((each) => each.name === form.githubConnection);
  const fromForge = fromGitLab || fromForgejo || fromGitHub;
  const following = (form.gitlab && fromGitLab) || (form.forgejo && fromForgejo) || (form.github && fromGitHub);

  // GitLab is slow to list projects, so each connection's are asked for
  // as the form opens, and are there by the time anyone reaches the
  // project field. See lib/gitlab/projects.ts.
  const connectionNames = connectionChoices.map((each) => each.name).join("\n");
  useEffect(() => {
    if (form.namespace === "") return;
    for (const name of connectionNames.split("\n").filter(Boolean)) {
      void projectsFor(form.namespace, name);
    }
  }, [form.namespace, connectionNames]);

  // Registry credentials follow the image, until someone chooses them:
  // the namespace's Secrets for the image's registry. Worked out here
  // rather than kept in step, so whatever changes the image changes them.
  const imageRegistry = registryOf(form.repository);
  const pullSelected = pullAuto
    ? pullSecretsFor(form.repository, namespace?.pullSecrets ?? [])
    : splitList(form.imagePullSecrets);
  const effective =
    pullAuto && namespace?.pullSecrets !== undefined ? { ...form, imagePullSecrets: pullSelected.join(", ") } : form;
  // Every Secret the namespace has, and any named that it doesn't
  const pullChoices = [
    ...(namespace?.pullSecrets ?? []),
    ...pullSelected
      .filter((name) => !(namespace?.pullSecrets ?? []).some((secret) => secret.name === name))
      .map((name) => ({ name, registries: [] })),
  ];

  const set = <K extends keyof FormModel>(key: K, value: FormModel[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  // Text inputs, wired to a field of the form
  const text = (key: { [K in keyof FormModel]: FormModel[K] extends string ? K : never }[keyof FormModel]) => ({
    value: form[key],
    error: shownErrors[key],
    onChange: (event: { target: { value: string } }) => set(key, event.target.value),
  });

  const warningFor = (field: keyof FormModel) =>
    warnings
      .filter((warning) => warning.field === field)
      .map((warning) => (
        <CapabilityWarningNotice
          key={warning.capability.id}
          warning={warning}
          namespace={form.namespace}
          canAllow={namespace?.canChangeCapabilities ?? false}
          onEnabled={(capability) =>
            setNamespaces((current) =>
              current.map((choice) =>
                choice.name === form.namespace
                  ? { ...choice, labels: { ...choice.labels, [capability.label]: capability.value } }
                  : choice,
              ),
            )
          }
        />
      ));

  const submit = () => {
    setAttempted(true);
    setSaveError(undefined);
    if (Object.keys(errors).length > 0) {
      return;
    }
    startSaving(async () => {
      const result = await saveWebApplication(effective, resourceVersion);
      if (result.ok) {
        announce(`${editing ? "Saved" : "Created"} ${result.value.name}`);
        router.push(`/apps/${encodeURIComponent(result.value.namespace)}/${encodeURIComponent(result.value.name)}`);
        router.refresh();
      } else {
        setSaveError(result.error);
      }
    });
  };

  const steps: Array<{ title: ReactNode; body: ReactNode }> = [
    {
      title: "Where it lives",
      body: (
        <div className={styles.fields}>
          {form.environmentOf !== "" && !editing && (
            <Alert tone="primary" title={`The ${form.environmentName} environment of ${form.environmentOf}`}>
              It starts from {form.environmentOf}&apos;s settings, with a database, bucket and queue of its own, all
              empty. Its secrets need values here: {form.environmentOf}&apos;s aren&apos;t copied, so a test key can be
              given where the live one would charge or email real people. It has no hostname until you give it one.
              Other applications in {form.namespace} can&apos;t connect to it, nor it to them, unless they&apos;re in
              the {form.environmentName} environment too.
            </Alert>
          )}
          <div className={styles.row}>
            <SelectField
              label="Namespace"
              required
              disabled={editing || form.environmentOf !== ""}
              value={form.namespace}
              error={shownErrors.namespace}
              hint={
                editing
                  ? "An application can't move between namespaces."
                  : form.environmentOf !== ""
                    ? `An environment lives beside its application, in ${form.namespace}.`
                    : undefined
              }
              onChange={(event) => {
                const chosen = namespaces.find((choice) => choice.name === event.target.value);
                setForm((current) => ({ ...current, namespace: event.target.value, ...soleConnection(chosen) }));
              }}
              options={[
                { value: "", label: "Choose a namespace", disabled: true },
                ...namespaces.map((choice) => ({ value: choice.name, label: choice.name })),
              ]}
            />
            <TextField
              label="Name"
              required
              disabled={editing}
              placeholder="shop"
              hint={editing ? undefined : "Also the name of its Deployment, Service and connection Secrets."}
              {...text("name")}
            />
          </div>
          {namespace && (
            <p className={styles.note}>
              {namespace.name} allows:{" "}
              {enabledCapabilities(namespace.labels).length > 0
                ? enabledCapabilities(namespace.labels).map((capability) => (
                    <Badge key={capability.id} tone="success" uppercase={false} className={styles.badge}>
                      {capability.title}
                    </Badge>
                  ))
                : "nothing beyond running containers."}
            </p>
          )}
        </div>
      ),
    },
    {
      title: "What it runs",
      body: (
        <div className={styles.fields}>
          <ChoiceField<ImageSource>
            label="Where the image comes from"
            value={form.imageSource}
            onChange={(value) => set("imageSource", value)}
            options={[
              { value: "forgejo", label: "A Forgejo repository" },
              { value: "gitlab", label: "A GitLab project" },
              { value: "github", label: "A GitHub repository" },
              { value: "other", label: "Any registry" },
            ]}
          />
          {fromForgejo &&
            (form.namespace === "" ? (
              <p className={styles.note}>Choose a namespace first: its Forgejo connections are what reach Forgejo.</p>
            ) : forgejoConnections.length === 0 ? (
              <Alert
                tone="primary"
                title={`${form.namespace} has no Forgejo yet`}
                actions={
                  <Button size="sm" variant="secondary" href={forgeTabHref(form.namespace, "forgejo")}>
                    Set it up
                  </Button>
                }
              >
                Turn on Forgejo for the namespace, where the cluster has its own, and Cirrus gives it an organization
                there with nothing to paste. Or add a connection to another Forgejo, with a token.
              </Alert>
            ) : (
              <ForgejoImagePicker
                key={`${form.namespace}/${form.forgejoConnection}`}
                namespace={form.namespace}
                connections={forgejoConnections}
                connection={form.forgejoConnection}
                repository={form.forgejoRepository}
                image={form.repository}
                error={shownErrors.forgejoConnection ?? shownErrors.forgejoRepository}
                onConnection={(connection) =>
                  setForm((current) => ({
                    ...current,
                    ...forgejoConnectionFields(connection),
                    forgejoRepository: "",
                  }))
                }
                onChoose={({ connection, repository, image }) =>
                  setForm((current) => ({
                    ...current,
                    ...forgejoConnectionFields(connection),
                    forgejoRepository: repository.fullName,
                    forgejoRef:
                      current.forgejoRef === DEFAULT_GITLAB_REF && repository.defaultBranch
                        ? repository.defaultBranch
                        : current.forgejoRef,
                    repository: image ?? current.repository,
                    // A first choice of repository is one to keep up to date
                    forgejo: current.forgejoRepository === "" && !editing ? true : current.forgejo,
                  }))
                }
                onImage={(image) => set("repository", image)}
              />
            ))}
          {fromGitHub &&
            (form.namespace === "" ? (
              <p className={styles.note}>Choose a namespace first: its GitHub connections are what reach GitHub.</p>
            ) : githubConnections.length === 0 ? (
              <Alert
                tone="primary"
                title={`${form.namespace} has no GitHub connections yet`}
                actions={
                  <Button size="sm" variant="secondary" href={forgeTabHref(form.namespace, "github")}>
                    Add a connection
                  </Button>
                }
              >
                A connection is a GitHub token kept in the namespace, shared by its applications. With one, the
                repository is chosen here, and Cirrus rolls out each image pushed for it.
              </Alert>
            ) : (
              <GitHubImagePicker
                key={`${form.namespace}/${form.githubConnection}`}
                namespace={form.namespace}
                connections={githubConnections}
                connection={form.githubConnection}
                repository={form.githubRepository}
                error={shownErrors.githubConnection ?? shownErrors.githubRepository}
                onConnection={(connection) =>
                  setForm((current) => ({
                    ...current,
                    ...githubConnectionFields(connection),
                    githubRepository: "",
                  }))
                }
                onChoose={({ connection, repository, image }) =>
                  setForm((current) => ({
                    ...current,
                    ...githubConnectionFields(connection),
                    githubRepository: repository.fullName,
                    githubRef:
                      current.githubRef === DEFAULT_GITLAB_REF && repository.defaultBranch
                        ? repository.defaultBranch
                        : current.githubRef,
                    repository: image,
                    // A first choice of repository is one to keep up to date
                    github: current.githubRepository === "" && !editing ? true : current.github,
                  }))
                }
              />
            ))}
          {fromGitLab &&
            (form.namespace === "" ? (
              <p className={styles.note}>Choose a namespace first: its GitLab connections are what reach GitLab.</p>
            ) : connectionChoices.length === 0 ? (
              <Alert
                tone="primary"
                title={`${form.namespace} has no GitLab connections yet`}
                actions={
                  <Button size="sm" variant="secondary" href={forgeTabHref(form.namespace, "gitlab")}>
                    Add one
                  </Button>
                }
              >
                A connection is a GitLab token kept in the namespace, shared by its applications. With one, the project
                and its image are chosen from a list, and new images can be rolled out as they&apos;re built.
              </Alert>
            ) : (
              <GitLabImagePicker
                key={`${form.namespace}/${form.gitlabTokenSecretName}`}
                namespace={form.namespace}
                connections={connectionChoices}
                connection={form.gitlabTokenSecretName}
                project={form.gitlabProject}
                image={form.repository}
                error={shownErrors.gitlabTokenSecretName ?? shownErrors.gitlabProject}
                onConnection={(connection) =>
                  setForm((current) => ({
                    ...current,
                    gitlabTokenSecretName: connection.name,
                    gitlabTokenSecretKey: CONNECTION_KEY,
                    gitlabUrl: connection.url,
                    gitlabProject: "",
                  }))
                }
                onChoose={({ connection, url, project, image }) =>
                  setForm((current) => ({
                    ...current,
                    gitlabTokenSecretName: connection,
                    gitlabUrl: url,
                    gitlabProject: project.path,
                    gitlabRef:
                      current.gitlabRef === DEFAULT_GITLAB_REF && project.defaultBranch
                        ? project.defaultBranch
                        : current.gitlabRef,
                    repository: image ?? current.repository,
                    // A first choice of project is one to keep up to date
                    gitlab: current.gitlabProject === "" && !editing ? true : current.gitlab,
                  }))
                }
                onImage={(image) => set("repository", image)}
              />
            ))}
          <div className={styles.row}>
            <TextField
              label="Image"
              required
              placeholder="registry.gitlab.com/group/app"
              hint={
                fromGitLab
                  ? "Filled in from the project's container registry. Without the tag."
                  : fromForgejo
                    ? `Filled in from the repository: where its image is pushed${forgejoChosen ? ` on ${forgejoChosen.registry}` : ""}. Without the tag.`
                    : fromGitHub
                      ? `Filled in from the repository: where the build workflow pushes it${githubChosen ? ` on ${githubChosen.registry}` : ""}. Change it if the image is pushed somewhere else. Without the tag.`
                      : "Without the tag, such as ghcr.io/owner/app."
              }
              {...text("repository")}
            />
            <TextField
              label="Tag"
              required
              placeholder="latest"
              hint={
                form.gitlab && fromGitLab
                  ? "What runs until the first pipeline Cirrus hears about."
                  : form.forgejo && fromForgejo
                    ? "What runs until Cirrus finds an image pushed for a commit on the branch."
                    : form.github && fromGitHub
                      ? "What runs until Cirrus finds an image pushed for a commit on the branch."
                      : undefined
              }
              {...text("tag")}
            />
          </div>
          {namespace?.pullSecrets === undefined ? (
            <TextField
              label="Pull secrets"
              placeholder="registry-credentials"
              hint="Usually empty: the namespace's own registry credentials are used. Name Secrets here, separated by commas, only to use these instead."
              {...text("imagePullSecrets")}
            />
          ) : (
            <fieldset className={styles.list}>
              <legend className={styles.legend}>Registry credentials</legend>
              {pullChoices.length === 0 ? (
                <p className={styles.note}>
                  {form.namespace} has no registry credentials. A public image needs none; for a private one, add them
                  under{" "}
                  <a href={`/namespaces/${encodeURIComponent(form.namespace)}`}>
                    the namespace&apos;s private registries
                  </a>
                  .
                </p>
              ) : (
                pullChoices.map((secret) => (
                  <Switch
                    key={secret.name}
                    label={secret.name}
                    checked={pullSelected.includes(secret.name)}
                    description={
                      secret.registries.length > 0
                        ? `For ${secret.registries.join(", ")}`
                        : "For a registry it doesn't name"
                    }
                    onChange={(event) => {
                      setPullAuto(false);
                      set(
                        "imagePullSecrets",
                        (event.target.checked
                          ? [...pullSelected, secret.name]
                          : pullSelected.filter((name) => name !== secret.name)
                        ).join(", "),
                      );
                    }}
                  />
                ))
              )}
              {pullChoices.length > 0 && (
                <p className={styles.note}>
                  {pullAuto
                    ? imageRegistry === undefined
                      ? "Chosen for you once there's an image: the credentials for its registry."
                      : pullSelected.length > 0
                        ? `Chosen for you: the credentials for ${imageRegistry}.`
                        : `None of these are for ${imageRegistry}, so none are named; a public image needs none.`
                    : "Chosen by hand."}{" "}
                  {!pullAuto && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setPullAuto(true);
                        set("imagePullSecrets", "");
                      }}
                    >
                      Choose for me
                    </Button>
                  )}
                </p>
              )}
            </fieldset>
          )}
        </div>
      ),
    },
    {
      title: "How it runs",
      body: (
        <div className={styles.fields}>
          <div className={styles.row}>
            <TextField label="Replicas" inputMode="numeric" {...text("replicas")} />
            <TextField
              label="Port"
              inputMode="numeric"
              placeholder="From the image"
              hint="Where it listens for HTTP. Leave blank to use the port the image EXPOSEs."
              {...text("port")}
            />
          </div>
          <TextField
            label="Health check path"
            placeholder="/healthz"
            hint="Answers 2xx once the application can serve. Rollouts wait for it."
            {...text("healthCheckPath")}
          />
          {placement.open ? (
            <SelectField
              label="Region"
              value={form.region}
              error={shownErrors.region}
              hint={
                (placement.namespaceRegion !== ""
                  ? `${form.namespace} prefers ${regionName(placement.namespaceRegion)}; choose another to run this application there instead. `
                  : "") +
                "Its database, queue and bucket stay where they are, so a region far from them slows every request that uses them." +
                (regions.length > 0
                  ? ""
                  : " The regions the cluster's nodes are in couldn't be listed, so every region is offered; pods in one without nodes wait.")
              }
              onChange={(event) => set("region", event.target.value)}
              options={[
                {
                  value: "",
                  label:
                    placement.namespaceRegion === ""
                      ? "Anywhere"
                      : `The namespace's — ${regionName(placement.namespaceRegion)}, preferred`,
                },
                ...sortRegions(offeredRegions).map((region) => ({ value: region, label: regionName(region) })),
                // A region set by hand that no node is in now
                ...(form.region !== "" && !offeredRegions.includes(form.region)
                  ? [{ value: form.region, label: `${regionName(form.region)} (no nodes)` }]
                  : []),
              ]}
            />
          ) : misplaced !== undefined ? (
            <Alert
              tone="warning"
              title="Its region isn't allowed here"
              actions={
                <Button size="sm" variant="secondary" onClick={() => set("region", "")}>
                  Run it in {regionName(placement.namespaceRegion)}
                </Button>
              }
            >
              {misplaced}
            </Alert>
          ) : (
            <p className={styles.note}>
              Runs in {regionName(placement.namespaceRegion)}, which {form.namespace} requires of every pod in it.
            </p>
          )}
          <div className={styles.row}>
            <SelectField
              label="GPU"
              value={form.gpuVendor}
              hint={gpuHint(form.gpuVendor, namespace?.gpus)}
              onChange={(event) => set("gpuVendor", event.target.value as GpuVendor | "")}
              options={[
                { value: "", label: "None" },
                ...GPU_VENDORS.map((vendor) => {
                  const gpus = namespace?.gpus?.find((each) => each.vendor === vendor);
                  const count =
                    gpus === undefined
                      ? ""
                      : gpus.available
                        ? ` (${gpus.cards} on the cluster)`
                        : " (none on the cluster)";
                  return { value: vendor, label: `${GPU_VENDOR_NAMES[vendor]}${count}` };
                }),
              ]}
            />
            {form.gpuVendor === "amd" && (
              <TextField label="Cards for each copy" inputMode="numeric" {...text("gpuCount")} />
            )}
          </div>
          {form.gpuVendor !== "" && gpuBlocked && (
            <Alert tone="warning" title="Its volume is on a node without this card">
              {gpuBlocked}
            </Alert>
          )}
          <Disclosure title="CPU and memory">
            <p className={styles.note}>Left empty, the application gets 256Mi of memory and no CPU limit.</p>
            <div className={styles.row}>
              <TextField label="CPU request" placeholder="100m" {...text("cpuRequest")} />
              <TextField label="Memory request" placeholder="256Mi" {...text("memoryRequest")} />
            </div>
            <div className={styles.row}>
              <TextField label="CPU limit" placeholder="1" {...text("cpuLimit")} />
              <TextField label="Memory limit" placeholder="512Mi" {...text("memoryLimit")} />
            </div>
          </Disclosure>
        </div>
      ),
    },
    {
      title: "How it's reached",
      body: (
        <div className={styles.fields}>
          <p className={styles.note}>
            Each hostname is served over HTTPS through the cluster Gateway, with a certificate from Let&apos;s Encrypt.{" "}
            {(namespace?.dnsProviders ?? []).length > 0
              ? `Names in ${namespace?.dnsProviders?.flatMap((provider) => provider.spec.domains).join(", ")} are put in DNS for you; point any other name at the cluster yourself.`
              : "Point its DNS at the cluster first."}{" "}
            Leave this empty for an application only other workloads talk to.
          </p>
          {form.environmentOf !== "" && (
            <Switch
              label="Anyone with its address can open it"
              checked={form.environmentPublic}
              onChange={(event) => set("environmentPublic", event.target.checked)}
              description={
                <>
                  Left off, people sign in with their Community Cloud account before any of its hostnames answer, and
                  only {form.namespace || "the namespace"}&apos;s people get through. Turn it on for a copy a client
                  without an account has to see, or one another service calls: a webhook can&apos;t sign in. The
                  application is told who&apos;s asking in the <code>X-Auth-Request-Email</code> header.
                </>
              }
            />
          )}
          <ListEditor
            label="Hostnames"
            values={form.hostnames}
            placeholder="app.example.org"
            addLabel="Add a hostname"
            error={shownErrors.hostnames}
            onChange={(hostnames) => set("hostnames", hostnames)}
          />
          {namespace?.dnsProviders !== undefined &&
            form.hostnames.some((hostname) => hostname.trim() !== "") &&
            namespace.dnsProviders.length > 0 && (
              <ul className={styles.preserved}>
                {form.hostnames
                  .map((hostname) => hostname.trim().toLowerCase())
                  .filter((hostname) => hostname !== "")
                  .map((hostname) => {
                    const publisher = publisherOf(namespace.dnsProviders ?? [], hostname);
                    return (
                      <li key={hostname}>
                        <code>{hostname}</code>{" "}
                        {publisher
                          ? `is published by ${publisher.metadata.name} (${publisher.spec.provider}).`
                          : "isn't in any domain published for this namespace; point it at the cluster by hand."}
                      </li>
                    );
                  })}
              </ul>
            )}
          {form.hostnames
            .map((hostname) => hostnameWarning(namespace?.domains, hostname))
            .filter((warning) => warning !== undefined)
            .map((warning) => (
              <Alert key={warning} tone="warning">
                {warning}
              </Alert>
            ))}
          {warningFor("hostnames")}
        </div>
      ),
    },
    {
      // Where it keeps things over the network: a database and a
      // bucket, each somewhere else in the cluster
      title: "Network storage",
      body: (
        <div className={styles.fields}>
          <Switch
            label="A Postgres database"
            checked={form.postgres}
            onChange={(event) => set("postgres", event.target.checked)}
            description={
              <>
                A database of its own, <code>{form.name ? postgresDatabase(form.name) : "<app>"}</code>, with a login of
                its own, on the Postgres server every application in the namespace shares. The server runs beside it, in
                its region. The connection details arrive as environment variables from the{" "}
                <code>{form.name || "<app>"}-postgres</code> Secret: <code>DATABASE_URL</code>, <code>PGHOST</code>,{" "}
                <code>PGPORT</code>, <code>PGDATABASE</code>, <code>PGUSER</code> and <code>PGPASSWORD</code>.
              </>
            }
          />
          {form.postgres && postgres && (
            <Alert tone={postgres.tone} className={styles.indented}>
              {postgres.message}
            </Alert>
          )}
          <Switch
            label="An S3 bucket"
            checked={form.bucket}
            onChange={(event) => set("bucket", event.target.checked)}
            description={
              <>
                A bucket in SeaweedFS with keys that reach only it. Provides <code>S3_ENDPOINT</code>,{" "}
                <code>S3_BUCKET</code>, <code>S3_REGION</code>, <code>S3_ACCESS_KEY_ID</code> and{" "}
                <code>S3_SECRET_ACCESS_KEY</code>, and the same as <code>AWS_*</code> for SDKs that look for those.
                Deleting the application keeps the bucket and its contents.
              </>
            }
          />
          {form.bucket && (
            <TextField
              label="Bucket quota"
              placeholder="10Gi"
              hint="The most the bucket may hold. Empty for no limit."
              className={styles.indented}
              {...text("bucketQuota")}
            />
          )}
          {warningFor("bucket")}
        </div>
      ),
    },
    {
      // Disk on the node it runs on, or memory of its own
      title: "Local storage",
      body: (
        <div className={styles.fields}>
          <VolumeEditor
            rows={form.volumes}
            appName={form.name}
            replicas={form.replicas}
            error={shownErrors.volumes}
            diskNodes={namespace?.diskNodes}
            placed={volumes}
            onChange={(volumes) => set("volumes", volumes)}
          />
        </div>
      ),
    },
    {
      // What it's given over the network that isn't somewhere to keep
      // things: a queue, for now
      title: "Network services",
      body: (
        <div className={styles.fields}>
          <Switch
            label="A RabbitMQ vhost"
            checked={form.rabbitmq}
            onChange={(event) => set("rabbitmq", event.target.checked)}
            description={
              <>
                Its own vhost and user in the cluster&apos;s shared RabbitMQ, from the{" "}
                <code>{form.name || "<app>"}-rabbitmq</code> Secret: <code>AMQP_URL</code>, <code>RABBITMQ_HOST</code>,{" "}
                <code>RABBITMQ_PORT</code>, <code>RABBITMQ_USERNAME</code>, <code>RABBITMQ_PASSWORD</code> and{" "}
                <code>RABBITMQ_VHOST</code>.
              </>
            }
          />
        </div>
      ),
    },
    {
      title: "What it connects to",
      body: <ServiceConnections form={form} offerings={offerings} errors={shownErrors} set={set} />,
    },
    {
      title: "What it offers",
      body: <ServiceOffer form={form} errors={shownErrors} set={set} />,
    },
    {
      title: "How it's updated",
      body: (
        <div className={styles.fields}>
          <Switch
            label="Update automatically on image builds"
            checked={following}
            disabled={!fromForge}
            onChange={(event) => set(fromForgejo ? "forgejo" : fromGitHub ? "github" : "gitlab", event.target.checked)}
            description={
              fromForgejo ? (
                <>
                  When an image for{" "}
                  {form.forgejoFollow === "tags" ? "a tag matching the pattern below" : "a commit on the branch below"}{" "}
                  is pushed
                  {form.forgejoRepository ? (
                    <>
                      {" "}
                      to <code>{form.forgejoRepository}</code>
                    </>
                  ) : null}
                  , Cirrus rolls it out, whatever pushed it.{" "}
                  {forgejoChosen?.builtin
                    ? "The namespace's organization tells Cirrus as it happens."
                    : "It adds a webhook to the repository to hear about them."}{" "}
                  It also checks every few minutes in case one is missed.
                </>
              ) : fromGitHub ? (
                <>
                  When an image for{" "}
                  {form.githubFollow === "tags" ? "a tag matching the pattern below" : "a commit on the branch below"}{" "}
                  is pushed
                  {form.githubRepository ? (
                    <>
                      {" "}
                      for <code>{form.githubRepository}</code>
                    </>
                  ) : null}
                  , Cirrus rolls it out, whatever built it. It adds a webhook to the repository to hear about them, and
                  checks every few minutes in case one is missed.
                </>
              ) : fromGitLab ? (
                <>
                  When a pipeline on the branch below succeeds, Cirrus rolls out the image it built
                  {form.gitlabProject ? (
                    <>
                      {" "}
                      for <code>{form.gitlabProject}</code>
                    </>
                  ) : null}
                  . It registers a webhook on the project to hear about them, and checks every few minutes in case one
                  is missed.
                </>
              ) : (
                "Only for an image from a Forgejo or GitHub repository or a GitLab project, chosen under What it runs. Otherwise, change the tag here to roll out a new one."
              )
            }
          />
          {form.forgejo && fromForgejo && (
            <div className={styles.indented}>
              <ChoiceField<"branch" | "tags">
                label="Roll out"
                value={form.forgejoFollow}
                onChange={(value) => set("forgejoFollow", value)}
                options={[
                  { value: "branch", label: "Commits on a branch" },
                  { value: "tags", label: "Tags" },
                ]}
              />
              <div className={styles.row}>
                {form.forgejoFollow === "tags" ? (
                  <TextField
                    label="Tags"
                    placeholder={DEFAULT_TAG_PATTERN}
                    hint="Which tags: * matches anything, ? one character. The newest version with an image is rolled out."
                    {...text("forgejoTags")}
                  />
                ) : (
                  <TextField
                    label="Branch"
                    placeholder={DEFAULT_GITLAB_REF}
                    hint="Whose commits' images are rolled out."
                    {...text("forgejoRef")}
                  />
                )}
                <TextField
                  label="Image tag"
                  placeholder={
                    form.forgejoFollow === "tags" ? "The tag's name, or its commit" : "Found from the commit"
                  }
                  hint="Only if images aren't tagged as cc-build tags them. {commit_sha}, {short_sha} and {ref} are filled in; {ref} is the branch or the tag."
                  {...text("forgejoImageTag")}
                />
              </div>
            </div>
          )}
          {form.github && fromGitHub && (
            <div className={styles.indented}>
              <ChoiceField<"branch" | "tags">
                label="Roll out"
                value={form.githubFollow}
                onChange={(value) => set("githubFollow", value)}
                options={[
                  { value: "branch", label: "Commits on a branch" },
                  { value: "tags", label: "Tags" },
                ]}
              />
              <div className={styles.row}>
                {form.githubFollow === "tags" ? (
                  <TextField
                    label="Tags"
                    placeholder={DEFAULT_TAG_PATTERN}
                    hint="Which tags: * matches anything, ? one character. The newest version with an image is rolled out."
                    {...text("githubTags")}
                  />
                ) : (
                  <TextField
                    label="Branch"
                    placeholder={DEFAULT_GITLAB_REF}
                    hint="Whose commits' images are rolled out."
                    {...text("githubRef")}
                  />
                )}
                <TextField
                  label="Image tag"
                  placeholder={form.githubFollow === "tags" ? "The tag's name, or its commit" : "Found from the commit"}
                  hint="Only if images aren't tagged with their commit's SHA, whole or shortened, or sha- and its first seven characters. {commit_sha}, {short_sha} and {ref} are filled in; {ref} is the branch or the tag."
                  {...text("githubImageTag")}
                />
              </div>
            </div>
          )}
          {form.gitlab && fromGitLab && (
            <div className={styles.indented}>
              <div className={styles.row}>
                <TextField
                  label="Branch or tag"
                  placeholder={DEFAULT_GITLAB_REF}
                  hint="Whose successful pipelines are rolled out."
                  {...text("gitlabRef")}
                />
                <TextField
                  label="Image tag"
                  placeholder="Found from the commit"
                  hint="Only if the pipeline doesn't tag the image with its commit. {commit_sha}, {short_sha} and {ref} are filled in."
                  {...text("gitlabImageTag")}
                />
              </div>
              <Switch
                label="Otherwise, use the image pushed while the pipeline ran"
                checked={form.gitlabFindByPushTime}
                onChange={(event) => set("gitlabFindByPushTime", event.target.checked)}
                description="For a pipeline that tags its image latest or with a version. If it pushed different images, nothing is rolled out and the image tag has to be set."
              />
            </div>
          )}

          <Switch
            label="Run migrations before each rollout"
            checked={form.migrations}
            onChange={(event) => set("migrations", event.target.checked)}
            description="A Job with the new image and the same environment, run to completion before the new version replaces the old. If it fails, the old version keeps running."
          />
          {form.migrations && (
            <div className={styles.indented}>
              <div className={styles.fields}>
                <div className={styles.row}>
                  <TextField
                    label="Command"
                    multiline
                    rows={3}
                    required
                    placeholder={"npm\nrun\nmigrate"}
                    hint="Replaces the image's entrypoint. One part per line."
                    {...text("migrationCommand")}
                  />
                  <TextField label="Arguments" multiline rows={3} hint="One per line." {...text("migrationArgs")} />
                </div>
                <TextField
                  label="Time limit, in seconds"
                  inputMode="numeric"
                  placeholder="No limit"
                  {...text("migrationTimeoutSeconds")}
                />
              </div>
            </div>
          )}
        </div>
      ),
    },
    {
      title: "Settings",
      body: (
        <div className={styles.fields}>
          <p className={styles.note}>
            Environment variables, set after the ones Cirrus provides, so one set here wins. Mark API keys and other
            secrets as secret: they&apos;re kept in a Secret of the application&apos;s own,{" "}
            <code>{appSecretName(form.name || "<app>")}</code>, not in the application, where anyone who can see it
            could read them. Changing a value restarts the application.
          </p>
          <EnvEditor
            rows={form.env}
            error={shownErrors.env}
            onChange={(env) => set("env", env)}
            reveal={
              editing ? (name) => revealEnvironmentValue(form.namespace, appSecretName(form.name), name) : undefined
            }
          />
          <SharedEnvPicker
            namespace={form.namespace}
            available={namespace?.sharedEnv}
            rows={form.sharedEnv}
            onChange={(sharedEnv) => set("sharedEnv", sharedEnv)}
          />
          {form.preservedEnv.length > 0 && (
            <div>
              <p className={styles.note}>Read from elsewhere, and kept as they are:</p>
              <ul className={styles.preserved}>
                {form.preservedEnv.map((variable) => (
                  <li key={variable.name}>
                    <code>{variable.name}</code>{" "}
                    {variable.valueFrom?.secretKeyRef
                      ? `from Secret ${variable.valueFrom.secretKeyRef.name}, key ${variable.valueFrom.secretKeyRef.key}`
                      : variable.valueFrom?.configMapKeyRef
                        ? `from ConfigMap ${variable.valueFrom.configMapKeyRef.name}, key ${variable.valueFrom.configMapKeyRef.key}`
                        : "from the pod's own fields"}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ),
    },
  ];

  return (
    <form
      className={styles.form}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Steps className={styles.steps} steps={steps} level={2} />

      <FormFooter
        problems={errors}
        attempted={attempted}
        error={saveError}
        submitLabel={editing ? "Save changes" : form.environmentOf !== "" ? "Create environment" : "Create application"}
        saving={saving}
        cancelHref={editing ? `/apps/${encodeURIComponent(form.namespace)}/${encodeURIComponent(form.name)}` : "/apps"}
      >
        {(warnings.length > 0 || misplaced !== undefined) && (
          <Alert tone="warning" title="It can be saved, but won't fully work yet">
            {[...warnings.map((warning) => warning.message), ...(misplaced !== undefined ? [misplaced] : [])].join(" ")}
          </Alert>
        )}
      </FormFooter>
    </form>
  );
}

/**
 * A namespace lacking a capability the form needs, and a button that
 * turns it on.
 *
 * @param props
 * @param props.warning
 * @param props.namespace
 * @param props.canAllow whether the person may turn it on themselves
 * @param props.onEnabled
 * @returns
 */
function CapabilityWarningNotice({
  warning,
  namespace,
  canAllow,
  onEnabled,
}: {
  warning: CapabilityWarning;
  namespace: string;
  canAllow: boolean;
  onEnabled: (capability: Capability) => void;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string>();
  const capability = warning.capability;

  return (
    <Alert
      tone="warning"
      title={`${namespace} doesn't allow ${capability.title.toLowerCase()}`}
      actions={
        !canAllow ? undefined : (
          <Button
            size="sm"
            variant="secondary"
            loading={pending}
            onClick={() =>
              startTransition(async () => {
                setError(undefined);
                const result = await setNamespaceCapability(namespace, capability.id, true);
                if (result.ok) {
                  onEnabled(capability);
                } else {
                  setError(result.error);
                }
              })
            }
          >
            Allow it
          </Button>
        )
      }
    >
      {warning.message} {canAllow ? "Allowing it labels" : "A cluster admin can allow it by labelling"} the namespace{" "}
      <code>{`${capability.label}=${capability.value}`}</code>.{error && <p className={styles.error}>{error}</p>}
    </Alert>
  );
}

/**
 * A list of single values, one text box each, that rows can be added
 * to and removed from.
 *
 * GUI Mellow has no repeating field, so this is one, built from its
 * TextField and Button.
 *
 * @param props
 * @returns
 */
function ListEditor({
  label,
  values,
  placeholder,
  addLabel,
  error,
  onChange,
}: {
  label: string;
  values: string[];
  placeholder?: string;
  addLabel: string;
  error?: string;
  onChange: (values: string[]) => void;
}) {
  return (
    <fieldset className={styles.list}>
      <legend className={styles.legend}>{label}</legend>
      {values.map((value, index) => (
        <div className={styles.listRow} key={index}>
          <TextField
            label={`${label} ${index + 1}`}
            className={styles.grow}
            placeholder={placeholder}
            value={value}
            onChange={(event) => onChange(values.map((old, at) => (at === index ? event.target.value : old)))}
          />
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Remove ${value || `row ${index + 1}`}`}
            onClick={() => onChange(values.filter((_, at) => at !== index))}
          >
            Remove
          </Button>
        </div>
      ))}
      {error && <p className={styles.error}>{error}</p>}
      <div>
        <Button variant="secondary" size="sm" onClick={() => onChange([...values, ""])}>
          {addLabel}
        </Button>
      </div>
    </fieldset>
  );
}

/**
 * Environment variables as a table, a name and a value to a row, each
 * plain or secret. A secret already kept isn't shown: leaving it blank
 * keeps it, and Show, inside its field, reads it on request, for
 * whoever may read Secrets. Show and Hide also uncover and cover one
 * being typed.
 *
 * @param props
 * @param props.rows
 * @param props.error
 * @param props.onChange
 * @param props.reveal reads a kept secret's value, when editing
 * @returns
 */
function EnvEditor({
  rows,
  error,
  onChange,
  reveal,
}: {
  rows: EnvRow[];
  error?: string;
  onChange: (rows: EnvRow[]) => void;
  reveal?: (name: string) => Promise<{ ok: true; value: string } | { ok: false; error: string }>;
}) {
  const [revealError, setRevealError] = useState<string>();
  const update = (index: number, change: Partial<EnvRow>) =>
    onChange(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));

  // The rows whose secret value is shown as typed rather than as dots
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set());

  // Shows a row's secret, or hides it again. A kept one that hasn't
  // been read yet is read first, and stays hidden if that's refused.
  const toggle = async (index: number) => {
    const row = rows[index];
    if (row === undefined) return;
    setRevealError(undefined);
    if (!shown.has(index) && row.stored && row.value === "") {
      if (reveal === undefined) return;
      const read = await reveal(row.name);
      if (!read.ok) {
        setRevealError(read.error);
        return;
      }
      update(index, { value: read.value });
    }
    setShown((before) => {
      const after = new Set(before);
      if (!after.delete(index)) after.add(index);
      return after;
    });
  };

  return (
    <fieldset className={styles.list}>
      <legend className={styles.legend}>Environment variables</legend>
      {rows.length > 0 && (
        <Table
          className={`${styles.fieldTable} ${styles.envTable}`}
          columns={[
            "Name",
            "Value",
            { label: "Secret", align: "center" },
            { label: <span className={styles.srOnly}>Actions</span>, align: "end" },
          ]}
          rows={rows.map((row, index) => [
            <TextField
              key="name"
              label="Name"
              hideLabel
              placeholder="LOG_LEVEL"
              value={row.name}
              // A kept secret is under its name; renaming it is a new one
              disabled={row.stored}
              onChange={(event) => update(index, { name: event.target.value })}
            />,
            <span key="value" className={styles.envValue}>
              <TextField
                label={`Value of ${row.name || `row ${index + 1}`}`}
                hideLabel
                controlClassName={row.secret ? styles.envSecret : undefined}
                type={row.secret && !shown.has(index) ? "password" : "text"}
                autoComplete="off"
                placeholder={row.stored ? "Kept; type to replace" : row.secret ? "Not set yet" : "info"}
                hint={
                  row.secret
                    ? (row.description ?? (row.stored ? undefined : "Needs a value before it rolls out."))
                    : undefined
                }
                value={row.value}
                onChange={(event) => update(index, { value: event.target.value })}
              />
              {/* In the field, at its end: for a secret with something
                  to show, typed here or kept and readable */}
              {row.secret && (row.value !== "" || (row.stored && reveal !== undefined)) && (
                <Button
                  className={styles.envToggle}
                  variant="ghost"
                  size="sm"
                  aria-label={`${shown.has(index) ? "Hide" : "Show"} the value of ${row.name || `row ${index + 1}`}`}
                  aria-pressed={shown.has(index)}
                  onClick={() => void toggle(index)}
                >
                  {shown.has(index) ? "Hide" : "Show"}
                </Button>
              )}
            </span>,
            <Switch
              key="secret"
              className={styles.rowSwitch}
              label={`${row.name || `Row ${index + 1}`} is secret`}
              hideLabel
              checked={row.secret ?? false}
              // A kept one stops being secret by being removed and added
              // again as plain, so its value is never copied into the spec
              disabled={row.stored}
              onChange={(event) => update(index, { secret: event.target.checked })}
            />,
            <span key="actions" className={styles.rowActions}>
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Remove ${row.name || `row ${index + 1}`}`}
                onClick={() => {
                  // Rows are known by where they are, so what's shown
                  // would pass to the row that moves up: hide them all
                  setShown(new Set());
                  onChange(rows.filter((_, at) => at !== index));
                }}
              >
                Remove
              </Button>
            </span>,
          ])}
        />
      )}
      {error && <p className={styles.error}>{error}</p>}
      {revealError && <p className={styles.error}>{revealError}</p>}
      <div>
        <Button variant="secondary" size="sm" onClick={() => onChange([...rows, { name: "", value: "" }])}>
          Add a variable
        </Button>
      </div>
    </fieldset>
  );
}

/**
 * The namespace's shared values, each one the application may read as
 * a variable of the same name.
 *
 * @param props
 * @param props.namespace
 * @param props.available what the namespace has, by name, if known
 * @param props.rows the ones it reads
 * @param props.onChange
 * @returns
 */
function SharedEnvPicker({
  namespace,
  available,
  rows,
  onChange,
}: {
  namespace: string;
  available?: Array<{ key: string; kind: SharedKind }>;
  rows: SharedEnvRow[];
  onChange: (rows: SharedEnvRow[]) => void;
}) {
  const reads = (key: string) => rows.some((row) => row.key === key);
  // Ones it reads that the namespace doesn't have: Cirrus waits for them
  const missing = rows.filter((row) => !(available ?? []).some((each) => each.key === row.key));
  const environmentTab = `/namespaces/${encodeURIComponent(namespace)}?tab=environment`;

  return (
    <fieldset className={styles.list}>
      <legend className={styles.legend}>Shared with the namespace</legend>
      {namespace === "" ? (
        <p className={styles.note}>Choose a namespace to see the values it shares.</p>
      ) : available === undefined ? (
        <p className={styles.note}>The namespace&apos;s shared values couldn&apos;t be read.</p>
      ) : available.length === 0 ? (
        <p className={styles.note}>
          {namespace} shares no values yet. Add them on its <a href={environmentTab}>Environment tab</a>, for whatever
          several applications use.
        </p>
      ) : (
        <>
          <p className={styles.note}>
            Values kept once for {namespace}, on its <a href={environmentTab}>Environment tab</a>. Each one chosen is
            set as a variable of the same name, and changing one there restarts the applications reading it.
          </p>
          {available.map((each) => (
            <Switch
              key={`${each.kind}/${each.key}`}
              label={each.key}
              description={each.kind === "secret" ? "Secret" : "Plain"}
              checked={reads(each.key)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...rows, { key: each.key, name: each.key }]
                    : rows.filter((row) => row.key !== each.key),
                )
              }
            />
          ))}
        </>
      )}
      {missing.map((row) => (
        <div className={styles.listRow} key={row.key}>
          <p className={styles.note}>
            <code>{row.name}</code> reads {row.key}, which {namespace} doesn&apos;t share yet, so it waits until
            it&apos;s added on the Environment tab.
          </p>
          <Button variant="ghost" size="sm" onClick={() => onChange(rows.filter((other) => other !== row))}>
            Remove
          </Button>
        </div>
      ))}
    </fieldset>
  );
}

/**
 * The application's volumes as a table: a name, where it's mounted,
 * how big, which disks and, where there's a choice, which node, to a
 * row.
 *
 * @param props
 * @param props.rows
 * @param props.appName for the claims' names
 * @param props.replicas as typed, to say what sharing a volume means
 * @param props.error
 * @param props.diskNodes each disk type's nodes, as Cirrus reports them
 * @param props.placed where the volumes are now, when editing
 * @param props.onChange
 * @returns
 */
function VolumeEditor({
  rows,
  appName,
  replicas,
  error,
  diskNodes,
  placed,
  onChange,
}: {
  rows: VolumeRow[];
  appName: string;
  replicas: string;
  error?: string;
  diskNodes?: Partial<Record<string, string[]>>;
  placed?: VolumeStatus[];
  onChange: (rows: VolumeRow[]) => void;
}) {
  const update = (index: number, change: Partial<VolumeRow>) =>
    onChange(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
  const several = Number(replicas) > 1;
  const where = (row: VolumeRow) => placed?.find((each) => each.name === row.name.trim());
  // The Node column, when there's a node to choose or something to say
  // about where a volume is: not for a cluster that reports no nodes
  // for its disks and volumes that name none
  const withNodes =
    diskNodes !== undefined || rows.some((row) => row.node !== "" || volumeNote(row, where(row)) !== undefined);

  return (
    <fieldset className={styles.list}>
      {/* Named for assistive technology only: the section's own
          heading, Local storage, already says it on the page */}
      <legend className={styles.srOnly}>Volumes</legend>
      <p className={styles.note}>
        Disk of its own, kept across restarts and rollouts, on one of Community Cloud&apos;s storage types. Each is a
        claim, <code>{appName || "<app>"}-&lt;name&gt;</code>, on one node, shared by every copy
        {several ? ", so all its copies run on that node" : ""}, and a rollout stops the old copy before starting the
        new one. A volume can grow but not shrink, and its type can&apos;t change. Deleting the application keeps them
        and what&apos;s on them. A RAM disk is different: memory of each copy&apos;s own, emptied whenever it restarts,
        for caches and scratch files; its size is added to the application&apos;s memory.
      </p>
      {rows.length > 0 && (
        <Table
          className={`${styles.fieldTable} ${styles.volumeTable}`}
          columns={[
            "Name",
            "Mounted at",
            "Size",
            "Type",
            ...(withNodes ? ["Node"] : []),
            { label: <span className={styles.srOnly}>Actions</span>, align: "end" },
          ]}
          rows={rows.map((row, index) => {
            const here = where(row);
            const called = row.name || `volume ${index + 1}`;
            const note = volumeNote(row, here);
            return [
              <TextField
                key="name"
                label="Name"
                hideLabel
                placeholder="uploads"
                value={row.name}
                onChange={(event) => update(index, { name: event.target.value })}
                autoCapitalize="none"
                spellCheck={false}
              />,
              <TextField
                key="mount"
                label={`Where ${called} is mounted`}
                hideLabel
                placeholder="/app/uploads"
                value={row.mountPath}
                onChange={(event) => update(index, { mountPath: event.target.value })}
                autoCapitalize="none"
                spellCheck={false}
              />,
              <TextField
                key="size"
                label={`Size of ${called}`}
                hideLabel
                placeholder="10Gi"
                value={row.size}
                onChange={(event) => update(index, { size: event.target.value })}
              />,
              <SelectField
                key="type"
                label={`Type of ${called}`}
                hideLabel
                value={row.type}
                options={STORAGE_TYPES.map((type) => ({ value: type.value, label: type.label }))}
                onChange={(event) => update(index, { type: event.target.value as StorageType })}
              />,
              ...(withNodes
                ? [
                    <div key="node" className={styles.nodeCell}>
                      {/* A RAM disk is each copy's own memory, on
                          whichever node the copy runs */}
                      {row.type !== "ram" && (diskNodes !== undefined || row.node !== "") && (
                        <SelectField
                          label={`Node of ${called}`}
                          hideLabel
                          value={row.node}
                          options={[
                            { value: "", label: here?.node ? `Where it is, ${here.node}` : "Wherever it's made" },
                            ...[...new Set([...(diskNodes?.[row.type] ?? []), ...(row.node ? [row.node] : [])])]
                              .filter((node) => node !== here?.node || row.node === node)
                              .map((node) => ({
                                value: node,
                                label: node === here?.node ? `${node}, where it is` : node,
                              })),
                          ]}
                          onChange={(event) => update(index, { node: event.target.value })}
                        />
                      )}
                      {note && <p className={styles.note}>{note}</p>}
                    </div>,
                  ]
                : []),
              <span key="actions" className={styles.rowActions}>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${called}`}
                  onClick={() => onChange(rows.filter((_, at) => at !== index))}
                >
                  Remove
                </Button>
              </span>,
            ];
          })}
        />
      )}
      {error && <p className={styles.error}>{error}</p>}
      <div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onChange([...rows, { name: "", mountPath: "", size: "", type: "fast", node: "" }])}
        >
          Add a volume
        </Button>
      </div>
    </fieldset>
  );
}

/**
 * What saving a volume's node will do, or what its move is doing.
 *
 * @param row the volume as the form has it
 * @param here where it is, as Cirrus reports
 * @returns
 */
function volumeNote(row: VolumeRow, here: VolumeStatus | undefined): string | undefined {
  const moving = here?.moving;
  if (moving?.phase === "Failed") {
    return `Moving it to ${moving.to} failed, so it's still on ${here?.node ?? "its node"}: ${moving.message ?? "see its page"}. Try again from the application's page.`;
  }
  if (moving !== undefined) {
    return `Being moved to ${moving.to}: ${moving.phase === "Copying" ? "copying its data" : "waiting for the application to stop"}. It starts again on ${moving.to} once the copy is checked.`;
  }
  const to = row.node.trim();
  if (to !== "" && here?.node !== undefined && here.node !== to) {
    return `Saving moves it from ${here.node} to ${to}: the application stops, its data is copied across and checked, and it starts again on ${to}. The copy on ${here.node} is kept until an admin removes it.`;
  }
  if (to !== "" && here?.node === undefined) {
    return `It's made on ${to}, and the application's copies run there.`;
  }
  return undefined;
}

/**
 * What choosing a GPU means, for the field's hint.
 *
 * @param vendor the one chosen, "" for none
 * @param gpus what Cirrus reports the cluster has, if it does
 * @returns
 */
function gpuHint(vendor: GpuVendor | "", gpus: Gpus[] | undefined): string {
  if (vendor === "") {
    return "For an application that computes on a GPU. Its image brings CUDA or ROCm.";
  }
  const found = gpus?.find((each) => each.vendor === vendor);
  const supply = gpuSupply(found);
  const waits = allHeld(found) ? " A copy started now waits for one to be free." : "";
  const root =
    vendor === "amd" ? " An image that doesn't run as root needs the node's render group in supplementalGroups." : "";
  return `${supply === undefined ? "" : `${supply}${waits} `}${gpuSharing(vendor)}${root} Copies hold their cards while they run, so rollouts replace them rather than overlap.`;
}
