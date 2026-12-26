/**
 * @file
 * One WebApplication: how it's doing and why, what it's running, and
 * what it asked for.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Disclosure } from "gui-mellow/Accordion";
import { Alert } from "gui-mellow/Alert";
import { Card } from "gui-mellow/Card";
import { CodeBlock } from "gui-mellow/CodeBlock";
import { Grid } from "gui-mellow/Grid";
import { TagList } from "gui-mellow/Tag";
import { stringify } from "yaml";

import { VolumeMoves } from "@/components/VolumeMoves";
import { AppHistory } from "@/components/AppHistory";
import { ConditionsTable } from "@/components/ConditionsTable";
import { AddEnvironment } from "@/components/AddEnvironment";
import { AppActions } from "@/components/AppActions";
import { AppConnections } from "@/components/AppConnections";
import { ConnectionSecrets, type FoundConnectionSecret } from "@/components/ConnectionSecrets";
import { InfoDrawer, InfoDrawerEntry } from "@/components/InfoDrawer";
import { DetailList } from "@/components/DetailList";
import { CertificateBadge } from "@/components/CertificateBadge";
import { ErrorNotice } from "@/components/ErrorNotice";
import { HealthBadge } from "@/components/HealthBadge";
import { LiveRefresh } from "@/components/LiveRefresh";
import { PageHeader } from "@/components/PageHeader";
import { ProjectBuild } from "@/components/ProjectBuild";
import { ReleaseControl } from "@/components/ReleaseControl";
import { ForgejoBuild } from "@/components/ForgejoBuild";
import { GitHubBuild } from "@/components/GitHubBuild";
import styles from "@/components/page.module.scss";
import { getPublicUrl } from "@/lib/config";
import { BUILDS_CONFIG_MAP, buildSettingsFrom, includeUrl } from "@/lib/gitlab/builds";
import { getKube } from "@/lib/kube";
import { describeError, isForbidden, isNotFound, settle } from "@/lib/kube/client";
import { POSTGRES_CLUSTER, postgresDatabase } from "@/lib/postgres";
import { certificateStatus, findCertificate } from "@/lib/webapp/certificate";
import { connectionSecrets } from "@/lib/webapp/connectionSecrets";
import { deletionSummary } from "@/lib/webapp/deletion";
import { forgeStatus } from "@/lib/webapp/forge";
import { allHeld, describeGpu, gpuSharing, gpuSupply } from "@/lib/webapp/gpu";
import { readCapabilities } from "@/lib/mcp/capabilities";
import { appHealth, unheldHostnames } from "@/lib/webapp/health";
import { portLabel, requestedServices, specImage } from "@/lib/webapp/present";
import { environmentsOf, separation, signIn } from "@/lib/webapp/environments";
import { promotionCandidates, releaseName, releaseState } from "@/lib/webapp/release";
import { GROUP, PLURAL, STORAGE_TYPES, type StorageType } from "@/lib/webapp/types";
import { when } from "@/lib/format";
import { bucketHref, bucketName } from "@/lib/storage/present";
import { userTabHref } from "@/lib/storage/userTabs";
import { identityName } from "@/lib/storage/users";

interface Params {
  namespace: string;
  name: string;
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { name } = await params;
  return { title: decodeURIComponent(name) };
}

/**
 * A storage type as people read it.
 *
 * @param type
 * @returns
 */
function storageLabel(type: StorageType | undefined): string {
  const found = STORAGE_TYPES.find((each) => each.value === (type ?? "fast"));
  if (found === undefined) {
    return String(type);
  }
  return found.storageClass ? `${found.value} (${found.storageClass})` : "a RAM disk, emptied on restart";
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export default async function AppPage({ params }: { params: Promise<Params> }) {
  const { namespace, name } = await params;
  const kube = await getKube();
  const allowed = (verb: string) =>
    kube.canI({ verb, resource: PLURAL, group: GROUP, namespace: decodeURIComponent(namespace) }).catch(() => false);
  const [
    found,
    certificates,
    builds,
    canEdit,
    canDelete,
    canCreate,
    capabilities,
    buckets,
    identities,
    siblings,
    events,
  ] = await Promise.all([
    settle(() => kube.getWebApplication(decodeURIComponent(namespace), decodeURIComponent(name))),
    settle(() => kube.listCertificates(decodeURIComponent(namespace))),
    settle(() => kube.getConfigMap(decodeURIComponent(namespace), BUILDS_CONFIG_MAP)),
    allowed("update"),
    allowed("delete"),
    allowed("create"),
    // Cirrus's report, for how many GPUs there are and how many are held
    settle(() => readCapabilities(kube, decodeURIComponent(namespace))),
    // The bucket and S3 user Cirrus made for it, to link; refused or
    // missing, they're just not linked
    settle(() => kube.listBuckets(decodeURIComponent(namespace))),
    settle(() => kube.listS3Identities(decodeURIComponent(namespace))),
    // The namespace's other applications, for a release one of them
    // runs that could be promoted to this one
    settle(() => kube.listWebApplications(decodeURIComponent(namespace))),
    // What Cirrus has recorded happening to it lately
    settle(() => kube.listApplicationEvents(decodeURIComponent(namespace), decodeURIComponent(name))),
  ]);

  if (!found.ok) {
    if (isNotFound(found.error)) {
      notFound();
    }
    return (
      <>
        <PageHeader title={decodeURIComponent(name)} back={{ href: "/apps", label: "Applications" }} />
        <ErrorNotice error={found.error} title="Couldn't read this application" />
      </>
    );
  }

  const app = found.value;
  const health = appHealth(app);
  const forge = forgeStatus(app);
  const releases = releaseState(app);
  const candidates = promotionCandidates(app, siblings.ok ? siblings.value : []);
  const environments = environmentsOf(app, siblings.ok ? siblings.value : []);
  const environment = app.spec.environment;
  const apart = separation(app);
  const gate = signIn(app);
  const unheld = unheldHostnames(app);
  const certificate = certificates.ok ? certificateStatus(app, findCertificate(app, certificates.value)) : undefined;
  const status = app.status;
  const gitlab = app.spec.source?.gitlab;
  const forgejo = app.spec.source?.forgejo;
  const github = app.spec.source?.github;
  const githubUrl = (github?.url ?? "https://github.com").replace(/\/+$/, "");
  const forgeReport = capabilities.ok ? capabilities.value?.forge : undefined;
  const editHref = `/apps/${namespace}/${name}/edit`;
  const buildSettings = builds.ok ? buildSettingsFrom(builds.value) : undefined;
  const appNamespace = app.metadata.namespace ?? decodeURIComponent(namespace);
  const gpu = app.spec.gpu;
  const ownedByApp = (resource: { metadata: { ownerReferences?: Array<{ kind: string; name: string }> } }) =>
    resource.metadata.ownerReferences?.some(
      (owner) => owner.kind === "WebApplication" && owner.name === app.metadata.name,
    );
  const bucket = buckets.ok ? buckets.value.find(ownedByApp) : undefined;
  const s3User = identities.ok ? identities.value.find(ownedByApp) : undefined;
  const gpus =
    gpu && capabilities.ok ? capabilities.value?.gpus?.find((each) => each.vendor === gpu.vendor) : undefined;
  // The Secrets Cirrus makes for its own services, and what's in each
  // by name. Read after the application, whose spec says which to look
  // for; refused, the row says so rather than the page failing.
  const given: FoundConnectionSecret[] = await Promise.all(
    connectionSecrets(app).map(async (secret) => {
      const keys = await settle(() => kube.listSecretKeys(appNamespace, secret.secret));
      if (keys.ok) return { ...secret, keys: keys.value };
      return {
        ...secret,
        problem: isForbidden(keys.error)
          ? `You can't read Secrets in ${appNamespace}`
          : `Couldn't be read: ${describeError(keys.error)}`,
      };
    }),
  );

  return (
    <>
      <PageHeader
        eyebrow={app.metadata.namespace}
        title={app.metadata.name}
        back={{ href: "/apps", label: "Applications" }}
        actions={
          <AppActions
            namespace={app.metadata.namespace ?? decodeURIComponent(namespace)}
            name={app.metadata.name}
            url={status?.url}
            editHref={editHref}
            summary={deletionSummary(
              app,
              environments.map((each) => each.metadata.name),
            )}
            deleting={health.state === "deleting"}
            canEdit={canEdit}
            canDelete={canDelete}
          />
        }
      />

      <LiveRefresh namespace={app.metadata.namespace ?? decodeURIComponent(namespace)} name={app.metadata.name} />

      <Alert tone={health.tone} title={<HealthBadge health={health} />} className={styles.stats}>
        {health.message}
      </Alert>
      {environment !== undefined && (
        <Alert
          tone={apart?.apart === false ? "warning" : "primary"}
          title={
            <>
              The {environment.name} environment of{" "}
              <Link href={`/apps/${namespace}/${encodeURIComponent(environment.of)}`}>{environment.of}</Link>
            </>
          }
          className={styles.stats}
        >
          {apart === undefined
            ? "Cirrus hasn't said yet whether it's kept apart from the rest of the namespace."
            : apart.apart
              ? `Kept apart on the network: the namespace's other applications can't connect to it, nor it to them, unless they're in the ${environment.name} environment too. Deleting ${environment.of} deletes it.`
              : `Not kept apart from the rest of the namespace: ${apart.message}`}
        </Alert>
      )}
      {gate?.state === "closed" && (
        <Alert tone="danger" title="Not served: it couldn't be put behind a sign-in" className={styles.stats}>
          {gate.message}. An environment is only opened to people who sign in, unless it&apos;s made public in its
          settings.
        </Alert>
      )}
      {gate?.state === "public" && (
        <Alert tone="warning" title="Anyone with its address can open it" className={styles.stats}>
          This environment was made public, so nobody signs in to see it. Change that under &ldquo;How it&apos;s
          reached&rdquo; in its settings.
        </Alert>
      )}
      {unheld !== undefined && (
        <Alert tone="warning" title="A hostname outside this namespace's domains" className={styles.stats}>
          {unheld}
        </Alert>
      )}
      <VolumeMoves
        namespace={appNamespace}
        name={app.metadata.name}
        volumes={status?.volumes}
        canEdit={canEdit}
        className={styles.stats}
      />

      {/* Two cards to a row at most: a column is never narrower than
          half the row, so a third doesn't fit however wide the page */}
      <Grid min="max(320px, calc((100% - var(--gm-grid-gap)) / 2))" gap={5}>
        <Card title="Running" level={2}>
          <DetailList
            items={[
              { label: "Address", value: status?.url && <a href={status.url}>{status.url}</a> },
              ...(gate?.state === "signIn" ? [{ label: "Sign-in", value: `Required: ${gate.message}` }] : []),
              {
                label: "Certificate",
                value: !app.spec.hostnames?.length ? undefined : !certificates.ok ? (
                  describeError(certificates.error)
                ) : (
                  <>
                    <CertificateBadge status={certificate} />
                    {certificate?.message && <span className={styles.detail}>{certificate.message}</span>}
                  </>
                ),
              },
              { label: "Running", value: status?.deployedImage && <code>{status.deployedImage}</code> },
              { label: "Spec image", value: <code>{specImage(app)}</code> },
              {
                label: "Forge status",
                value: forge && (
                  <>
                    <HealthBadge health={forge} />
                    {forge.message && <span className={styles.detail}>{forge.message}</span>}
                  </>
                ),
              },
              {
                label: "Latest release",
                value: status?.release && (
                  <>
                    <code>{status.release.tag}</code> from commit <code>{status.release.commit.slice(0, 12)}</code>
                  </>
                ),
              },
              { label: "Last deployed", value: when(status?.deployedAt) },
              { label: "Migration job", value: status?.migrationJob && <code>{status.migrationJob}</code> },
              { label: "Replicas", value: String(app.spec.replicas ?? 1) },
              { label: "Port", value: portLabel(app) },
              { label: "Health check", value: app.spec.healthCheck?.path && <code>{app.spec.healthCheck.path}</code> },
              { label: "Last checked", value: when(status?.lastChecked) },
            ]}
          />
        </Card>

        <Card title="Asks for" level={2}>
          <DetailList
            items={[
              {
                label: "Services",
                value: requestedServices(app).length > 0 ? <TagList tags={requestedServices(app)} /> : "Nothing shared",
              },
              {
                label: "Hostnames",
                value: app.spec.hostnames?.length ? <TagList tags={app.spec.hostnames} /> : undefined,
              },
              {
                label: "Database",
                value:
                  app.spec.postgres === undefined ? undefined : (
                    <>
                      <code>{postgresDatabase(app.metadata.name)}</code>, its own, on {namespace}&apos;s shared Postgres
                      server, <code>{POSTGRES_CLUSTER}</code>
                    </>
                  ),
              },
              {
                label: "Bucket",
                value:
                  app.spec.bucket === undefined ? undefined : (
                    <>
                      {bucket ? (
                        <Link href={bucketHref(bucket)}>
                          <code>{bucketName(bucket)}</code>
                        </Link>
                      ) : (
                        "Its own, in SeaweedFS"
                      )}
                      {app.spec.bucket.quota && `, up to ${app.spec.bucket.quota}`}
                      {s3User && (
                        <span className={styles.detail}>
                          Used as the S3 user{" "}
                          <Link href={userTabHref(appNamespace, s3User.metadata.name, "edit")}>
                            <code>{identityName(s3User)}</code>
                          </Link>
                          .
                        </span>
                      )}
                    </>
                  ),
              },
              {
                label: "GPU",
                value: gpu && (
                  <>
                    {describeGpu(gpu)}
                    <span className={styles.detail}>
                      {[
                        gpuSupply(gpus),
                        // Its own copies hold cards too, so only worth
                        // saying while one of them is waiting
                        allHeld(gpus) && health.state !== "healthy"
                          ? "A copy waiting for one waits until one is free."
                          : undefined,
                        gpuSharing(gpu.vendor),
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    </span>
                  </>
                ),
              },
              {
                label: "Volumes",
                value: app.spec.volumes?.length ? (
                  <>
                    {app.spec.volumes.map((volume) => {
                      const placed = status?.volumes?.find((each) => each.name === volume.name);
                      return (
                        <span key={volume.name} className={styles.detail}>
                          <code>{volume.mountPath}</code>: {volume.size}, {storageLabel(volume.type)}
                          {volume.type !== "ram" && (
                            <>
                              , in <code>{placed?.claim ?? `${app.metadata.name}-${volume.name}`}</code>
                              {placed?.node && <> on {placed.node}</>}
                              {placed?.previous && (
                                <>
                                  . Moved from {placed.previous.node ?? "another node"}, where the old copy,{" "}
                                  <code>{placed.previous.claim}</code>, is kept until an admin removes it
                                </>
                              )}
                            </>
                          )}
                        </span>
                      );
                    })}
                  </>
                ) : undefined,
              },
              {
                label: "Source",
                value: gitlab ? (
                  <>
                    <code>{gitlab.project}</code> at <code>{gitlab.ref ?? "main"}</code> on{" "}
                    {gitlab.url ?? "https://gitlab.com"}
                  </>
                ) : github ? (
                  <>
                    <a href={`${githubUrl}/${github.repository}`}>
                      <code>{github.repository}</code>
                    </a>
                    ,{" "}
                    {github.tags !== undefined ? (
                      <>
                        tags matching <code>{github.tags}</code>
                      </>
                    ) : (
                      <>
                        at <code>{github.ref ?? "main"}</code>
                      </>
                    )}
                    , on {githubUrl.replace(/^https?:\/\//, "")}
                  </>
                ) : (
                  forgejo && (
                    <>
                      <code>{forgejo.repository}</code>,{" "}
                      {forgejo.tags !== undefined ? (
                        <>
                          tags matching <code>{forgejo.tags}</code>
                        </>
                      ) : (
                        <>
                          at <code>{forgejo.ref ?? "main"}</code>
                        </>
                      )}
                      , on {forgejo.url ?? forgeReport?.url ?? "the cluster's Forgejo"}
                    </>
                  )
                ),
              },
              {
                label: "Image tag",
                value:
                  (gitlab ?? forgejo ?? github) &&
                  ((gitlab ?? forgejo ?? github)?.imageTag !== undefined ? (
                    <code>{(gitlab ?? forgejo ?? github)?.imageTag}</code>
                  ) : (
                    "Found from the commit"
                  )),
              },
              {
                label: "Push time fallback",
                value: gitlab?.findImageByPushTime
                  ? "On: the image pushed while the pipeline ran, if none is found by tag"
                  : undefined,
              },
              { label: "Webhook", value: status?.webhook && <code>{status.webhook.url}</code> },
            ]}
          />
        </Card>

        {(app.spec.source !== undefined || releases.policy === "promote") && (
          <Card title="Releases" level={2}>
            {releases.problem !== undefined && (
              <Alert tone="danger" title="What was promoted can't be run" className={styles.stats}>
                {releases.problem}
              </Alert>
            )}
            <DetailList
              items={[
                {
                  label: "New images",
                  value:
                    releases.policy === "promote" ? "Wait to be promoted" : "Rolled out as soon as Cirrus finds them",
                },
                {
                  label: "Held at",
                  value:
                    releases.policy !== "promote" ? undefined : releases.promoted ? (
                      <>
                        Commit <code>{releaseName(releases.promoted)}</code>
                      </>
                    ) : (
                      "The image it's running"
                    ),
                },
                {
                  label: "Newest found",
                  value:
                    releases.policy !== "promote" ? undefined : releases.waiting ? (
                      <>
                        Commit <code>{releaseName(releases.waiting)}</code>, which hasn&apos;t been promoted
                      </>
                    ) : (
                      "Nothing but what it's held at"
                    ),
                },
              ]}
            />
            {canEdit && (
              <ReleaseControl
                namespace={appNamespace}
                name={app.metadata.name}
                policy={releases.policy}
                candidates={candidates}
                waiting={releases.waiting && releaseName(releases.waiting)}
                migrates={app.spec.migrations !== undefined}
              />
            )}
          </Card>
        )}

        {environment === undefined && (environments.length > 0 || canCreate) && (
          <Card title="Environments" level={2}>
            {environments.length === 0 ? (
              <p className={styles.detail}>
                None yet. An environment is a copy of {app.metadata.name}, with its own data, where a change is looked
                at before {app.metadata.name} gets it.
              </p>
            ) : (
              <DetailList
                items={environments.map((each) => ({
                  label: each.spec.environment?.name ?? each.metadata.name,
                  value: (
                    <>
                      <Link href={`/apps/${namespace}/${encodeURIComponent(each.metadata.name)}`}>
                        {each.metadata.name}
                      </Link>{" "}
                      <HealthBadge health={appHealth(each)} />
                      {signIn(each)?.state === "public" && <span className={styles.detail}>Public</span>}
                      {each.status?.release && (
                        <span className={styles.detail}>
                          Commit <code>{releaseName(each.status.release)}</code>
                        </span>
                      )}
                    </>
                  ),
                }))}
              />
            )}
            {canCreate && (
              <AddEnvironment
                namespace={appNamespace}
                name={app.metadata.name}
                taken={environments.map((each) => each.spec.environment?.name ?? "")}
              />
            )}
          </Card>
        )}
      </Grid>

      {gitlab &&
        (builds.ok ? (
          <ProjectBuild
            namespace={appNamespace}
            project={gitlab.project}
            own={buildSettings?.projects[gitlab.project.toLowerCase()] ?? {}}
            namespaceBuild={buildSettings?.build ?? {}}
            urls={
              buildSettings && {
                dockerfile: includeUrl(getPublicUrl(), "dockerfile", appNamespace, buildSettings.key, gitlab.project),
                bake: includeUrl(getPublicUrl(), "bake", appNamespace, buildSettings.key, gitlab.project),
              }
            }
            imageTag={gitlab.imageTag}
          />
        ) : (
          <section className={styles.section}>
            <h2 className={styles.heading}>Building on GitLab CI</h2>
            <ErrorNotice error={builds.error} title="Couldn't read this namespace's GitLab build settings" />
          </section>
        ))}

      {forgejo && forgejo.url === undefined && (
        <ForgejoBuild
          namespace={appNamespace}
          repository={forgejo.repository}
          branch={forgejo.ref ?? "main"}
          tags={forgejo.tags}
          builds={forgeReport?.builds}
          webUrl={forgeReport ? `${forgeReport.url}/${forgejo.repository}` : undefined}
          canEdit={canEdit}
        />
      )}

      {github && (
        <GitHubBuild
          namespace={appNamespace}
          connection={github.tokenSecret.name}
          repository={github.repository}
          branch={github.ref ?? "main"}
          tags={github.tags}
          image={app.spec.image.repository}
          webUrl={`${githubUrl}/${github.repository}`}
          canEdit={canEdit}
        />
      )}

      <AppConnections app={app} kube={kube} />

      {given.length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.heading}>
            Connection secrets{" "}
            <InfoDrawer title="Connection secrets" label="About connection secrets">
              <InfoDrawerEntry title="What they are">
                <p>
                  For a database, a bucket or a queue of its own, Cirrus makes the application a Secret with the address
                  and the login, and sets each name in it as an environment variable. They&apos;re here for whoever
                  needs to connect some other way: a database client, say.
                </p>
              </InfoDrawerEntry>
              <InfoDrawerEntry title="Seeing a value">
                <p>
                  Only the names are read with the page. Show reads one value, as you, so it works for whoever may read
                  Secrets in {appNamespace}.
                </p>
              </InfoDrawerEntry>
              <InfoDrawerEntry title="Not made yet">
                <p>
                  Cirrus makes each once the service behind it is ready, which the conditions below report on. The
                  application waits for it.
                </p>
              </InfoDrawerEntry>
            </InfoDrawer>
          </h2>
          <ConnectionSecrets namespace={appNamespace} app={app.metadata.name} secrets={given} />
        </section>
      )}

      <AppHistory events={events} />

      <ConditionsTable conditions={status?.conditions} reporter="Cirrus" />

      <section className={styles.section}>
        <Disclosure title="The resource, as stored">
          <CodeBlock
            code={stringify({
              apiVersion: app.apiVersion,
              kind: app.kind,
              metadata: { name: app.metadata.name, namespace: app.metadata.namespace },
              spec: app.spec,
            })}
            language="yaml"
            title="WebApplication"
          />
        </Disclosure>
      </section>
    </>
  );
}
