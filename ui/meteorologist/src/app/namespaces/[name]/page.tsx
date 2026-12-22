/**
 * @file
 * One namespace, in tabs: General (its capabilities, whether it's
 * closed to other namespaces, its Postgres and what it's using, with
 * its settings under a tab of their own), Environment (values its applications
 * share), DNS (the providers publishing it),
 * Forges (its Forgejo, GitLab and GitHub connections and builds, a tab
 * each),
 * and Agents (tokens for managing its
 * applications over MCP). Applications, the other tab, is a
 * route of its own: ./applications/page.tsx.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card } from "gui-mellow/Card";
import { Grid } from "gui-mellow/Grid";
import { Stat } from "gui-mellow/Stat";
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import { AgentTokens } from "@/components/AgentTokens";
import { CapabilitySwitch } from "@/components/CapabilitySwitch";
import { DetailList } from "@/components/DetailList";
import { ErrorNotice } from "@/components/ErrorNotice";
import { GitLabBuilds } from "@/components/GitLabBuilds";
import { GitLabConnections } from "@/components/GitLabConnections";
import { GitLabRunner } from "@/components/GitLabRunner";
import { InfoDrawer, InfoDrawerEntry } from "@/components/InfoDrawer";
import { NamespaceDns } from "@/components/NamespaceDns";
import { NamespaceDomains } from "@/components/NamespaceDomains";
import { NamespaceHeader } from "@/components/NamespaceHeader";
import { NamespaceNetwork } from "@/components/NamespaceNetwork";
import { SharedEnvironment, type SharedValue } from "@/components/SharedEnvironment";
import { NamespaceSettingsForm } from "@/components/NamespaceSettingsForm";
import { NamespaceTabs } from "@/components/NamespaceTabs";
import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { getCapability, hasCapability, offeredCapabilities } from "@/lib/capabilities";
import { ForgejoConnections } from "@/components/ForgejoConnections";
import { GitHubConnections } from "@/components/GitHubConnections";
import { connectionsIn as githubConnectionsIn } from "@/lib/github/connections";
import { ForgeTabs } from "@/components/ForgeTabs";
import { GeneralTabs } from "@/components/GeneralTabs";
import {
  BUILTIN_CONNECTION as FORGEJO_BUILTIN_CONNECTION,
  connectionsIn as forgejoConnectionsIn,
} from "@/lib/forgejo/connections";
import { annotatedDomains } from "@/lib/domains/domains";
import { DOMAINS_ANNOTATION } from "@/lib/domains/types";
import { DNS_NAMESPACE } from "@/lib/dns/types";
import { readCapabilities } from "@/lib/mcp/capabilities";
import { findBuiltinForgejo } from "@/lib/forgejo/builtin";

import { getPublicUrl } from "@/lib/config";
import { SHARED_ENV, sharedValueUsers } from "@/lib/environment";
import { BUILDS_CONFIG_MAP, buildSettingsFrom, includeUrl } from "@/lib/gitlab/builds";
import { connectionsIn } from "@/lib/gitlab/connections";
import { hasRunner } from "@/lib/gitlab/runner";
import { storageNamespaces } from "@/lib/storage/namespaces";
import { getKube } from "@/lib/kube";
import { isForbidden, isNotFound, settle } from "@/lib/kube/client";
import type { PostgresCluster } from "@/lib/kube/types";
import {
  DEFAULT_SERVICE_ACCOUNT,
  PULL_SECRET_TYPE,
  SETTINGS_NAME,
  describePlacement,
  toNamespaceForm,
} from "@/lib/namespace/settings";
import { namespacesAllowing } from "@/lib/namespace/access";
import { isolationOf, sharedWith, trustedNamespaces } from "@/lib/namespace/isolation";
import { forgeTab, generalTab, namespaceTab, type NamespaceTab } from "@/lib/namespace/tabs";
import { quotaFigures } from "@/lib/namespace/usage";
import { getNamespaces } from "@/lib/reach";
import { POSTGRES_CLUSTER, POSTGRES_STORAGE, postgresDatabase } from "@/lib/postgres";
import { GROUP, PLURAL } from "@/lib/webapp/types";

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: decodeURIComponent((await params).name) };
}

/**
 * Whether CloudNativePG says a Cluster is up.
 *
 * @param cluster
 * @returns
 */
function postgresTone(cluster: PostgresCluster): "success" | "warning" {
  const ready = cluster.status?.readyInstances ?? 0;
  return ready > 0 && ready >= (cluster.spec?.instances ?? 1) ? "success" : "warning";
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export default async function NamespacePage({
  params,
  searchParams,
}: {
  params: Promise<{ name: string }>;
  searchParams: Promise<{ tab?: string; forge?: string; show?: string }>;
}) {
  const name = decodeURIComponent((await params).name);
  const { tab, forge, show } = await searchParams;
  const selected = namespaceTab(tab);
  const selectedForge = forgeTab(forge);
  const selectedGeneral = generalTab(show);
  const kube = await getKube();
  // Only what this cluster can do: Forgejo only with its Forgejo
  const builtinForgejo = await findBuiltinForgejo(kube);
  const capabilities = offeredCapabilities({ forgejo: builtinForgejo !== undefined });
  const found = await settle(() => kube.getNamespace(name));

  if (!found.ok) {
    if (isNotFound(found.error)) {
      notFound();
    }
    return (
      <>
        <PageHeader title={name} back={{ href: "/namespaces", label: "Namespaces" }} />
        <ErrorNotice error={found.error} title="Couldn't read this namespace" />
      </>
    );
  }

  const namespace = found.value;
  const [
    quotas,
    limitRange,
    serviceAccount,
    secrets,
    clusters,
    apps,
    regions,
    dns,
    builds,
    labelling,
    limiting,
    deploying,
    agents,
    binding,
    sharedConfig,
    sharedSecretKeys,
    changingConfig,
    domains,
    held,
    storage,
    offerings,
    everyNamespace,
  ] = await Promise.all([
    settle(() => kube.listResourceQuotas(name)),
    settle(() => kube.getLimitRange(name, SETTINGS_NAME)),
    settle(() => kube.getServiceAccount(name, DEFAULT_SERVICE_ACCOUNT)),
    settle(() => kube.listSecrets(name)),
    settle(() => kube.listPostgresClusters(name)),
    settle(() => kube.listWebApplications(name)),
    settle(() => kube.listRegions()),
    settle(() => kube.listDnsProviders()),
    settle(() => kube.getConfigMap(name, BUILDS_CONFIG_MAP)),
    namespacesAllowing(kube, { verb: "patch", resource: "namespaces" }, [name]),
    namespacesAllowing(kube, { verb: "patch", resource: "resourcequotas" }, [name]),
    namespacesAllowing(kube, { verb: "create", resource: PLURAL, group: GROUP }, [name]),
    settle(() => kube.listAgents(name)),
    namespacesAllowing(kube, { verb: "create", resource: "rolebindings", group: "rbac.authorization.k8s.io" }, [name]),
    settle(() => kube.getConfigMap(name, SHARED_ENV)),
    settle(() => kube.listSecretKeys(name, SHARED_ENV)),
    // Saving writes a ConfigMap or a Secret, which "edit" may
    namespacesAllowing(kube, { verb: "update", resource: "secrets" }, [name]),
    settle(() => kube.listDomains(name)),
    // Cirrus's report on the namespace: the domains it holds, how
    // setting it up on Forgejo went, and how its GitLab runner is
    settle(() => readCapabilities(kube, name)),
    storageNamespaces(kube, [namespace]),
    settle(() => kube.listServiceOfferings(name)),
    getNamespaces(),
  ]);
  const appList = apps.ok ? apps.value : [];
  const sharedValues: SharedValue[] = [
    ...Object.entries((sharedConfig.ok ? sharedConfig.value?.data : undefined) ?? {}).map(([key, value]) => ({
      key,
      kind: "config" as const,
      value,
      usedBy: sharedValueUsers(appList, key),
    })),
    ...((sharedSecretKeys.ok ? sharedSecretKeys.value : undefined) ?? []).map((key) => ({
      key,
      kind: "secret" as const,
      usedBy: sharedValueUsers(appList, key),
    })),
  ].sort((a, b) => a.key.localeCompare(b.key));
  const canLabel = labelling.size > 0;
  // Saving the settings writes the namespace and its quota, so it
  // takes both. The "edit" role has neither, on purpose: a team
  // shouldn't be able to raise its own limits.
  const canChangeSettings = canLabel && limiting.size > 0;
  const connections = secrets.ok ? connectionsIn(secrets.value) : [];
  const forgejoConnections = secrets.ok ? forgejoConnectionsIn(secrets.value) : [];
  const githubConnections = secrets.ok ? githubConnectionsIn(secrets.value) : [];
  const gitLabRunner = secrets.ok && hasRunner(secrets.value);
  // Cirrus's report, for how setting the namespace up on Forgejo went,
  // and how its GitLab runner is
  const report = builtinForgejo !== undefined || gitLabRunner ? held : undefined;
  const buildSettings = builds.ok ? buildSettingsFrom(builds.value) : undefined;
  const usedBy: Record<string, string[]> = {};
  for (const app of apps.ok ? apps.value : []) {
    const forgejo = app.spec.source?.forgejo;
    const secret =
      app.spec.source?.gitlab?.tokenSecret.name ??
      app.spec.source?.github?.tokenSecret.name ??
      (forgejo === undefined ? undefined : (forgejo.tokenSecret?.name ?? FORGEJO_BUILTIN_CONNECTION));
    if (secret !== undefined) {
      (usedBy[secret] ??= []).push(app.metadata.name);
    }
  }

  const ours = quotas.ok ? quotas.value.find((quota) => quota.metadata.name === SETTINGS_NAME) : undefined;
  const postgres = clusters.ok
    ? clusters.value.find((cluster) => cluster.metadata.name === POSTGRES_CLUSTER)
    : undefined;
  const usingPostgres = apps.ok ? apps.value.filter((app) => app.spec.postgres !== undefined) : [];
  const settingsReadable = quotas.ok && limitRange.ok && serviceAccount.ok;
  const usage = quotaFigures(ours);

  return (
    <>
      <NamespaceHeader name={name} canDeploy={deploying.size > 0} />

      <NamespaceTabs namespace={name} selected={selected} storage={storage.length > 0}>
        {
          {
            general: (
              <GeneralTabs namespace={name} selected={selectedGeneral}>
                {
                  {
                    overview: (
                      <>
                        <Grid min="300px" gap={5}>
                          <Card title="Capabilities" level={2}>
                            <DetailList
                              items={capabilities.map((capability) => ({
                                label: capability.title,
                                value: (
                                  <CapabilitySwitch
                                    namespace={name}
                                    capability={capability.id}
                                    enabled={hasCapability(namespace.metadata.labels, capability)}
                                    readOnly={!canLabel}
                                  />
                                ),
                              }))}
                            />
                            <DetailList items={[{ label: "Region", value: describePlacement(namespace.metadata) }]} />
                          </Card>

                          {held.ok ? (
                            <NamespaceNetwork
                              namespace={name}
                              isolation={isolationOf(namespace, held.value?.isolation)}
                              shared={offerings.ok ? sharedWith(offerings.value) : undefined}
                              trusted={everyNamespace.ok ? trustedNamespaces(everyNamespace.value) : []}
                              canChange={canLabel}
                            />
                          ) : (
                            <Card title="Network" level={2}>
                              <ErrorNotice error={held.error} title="Couldn't read whether it's closed" />
                            </Card>
                          )}

                          <Card title="Postgres server" level={2}>
                            {!clusters.ok ? (
                              <ErrorNotice error={clusters.error} title="Couldn't look for it" />
                            ) : postgres ? (
                              <DetailList
                                items={[
                                  {
                                    label: "State",
                                    value: (
                                      <StatusDot tone={postgresTone(postgres)}>
                                        {postgres.status?.phase ?? "Not started yet"}
                                      </StatusDot>
                                    ),
                                  },
                                  {
                                    label: "Instances",
                                    value: `${postgres.status?.readyInstances ?? 0} of ${postgres.spec?.instances ?? 1} ready`,
                                  },
                                  { label: "Volume", value: postgres.spec?.storage?.size },
                                  { label: "Host", value: <code>{`${POSTGRES_CLUSTER}-rw.${name}.svc`}</code> },
                                  {
                                    label: "Databases",
                                    // How many, not which: the cards beside this one
                                    // grow with it. They're listed under Usage.
                                    value: usingPostgres.length || "None yet",
                                  },
                                ]}
                              />
                            ) : (
                              <p className={styles.empty}>
                                None yet. Cirrus starts <code>{POSTGRES_CLUSTER}</code>, with a {POSTGRES_STORAGE}{" "}
                                volume, when the first application here asks for a database, and every later one gets a
                                database of its own on it. It stays when the applications go.
                              </p>
                            )}
                          </Card>
                        </Grid>

                        {usage.length > 0 && (
                          <section className={styles.section}>
                            <h2 className={styles.heading}>Usage</h2>
                            <Grid min="180px" gap={4}>
                              {usage.map((each) => (
                                <Stat
                                  key={each.key}
                                  label={each.label}
                                  value={each.used}
                                  total={each.limit}
                                  unit={each.unit}
                                  meter={each.comparable}
                                />
                              ))}
                            </Grid>
                          </section>
                        )}

                        {postgres !== undefined && usingPostgres.length > 0 && (
                          <section className={styles.section}>
                            <h2 className={styles.heading}>
                              Databases on <code>{POSTGRES_CLUSTER}</code>
                            </h2>
                            <Table
                              columns={["Database", "Application"]}
                              rows={usingPostgres
                                .toSorted((a, b) => a.metadata.name.localeCompare(b.metadata.name))
                                .map((app) => [
                                  <code key="database">{postgresDatabase(app.metadata.name)}</code>,
                                  <Link
                                    key="application"
                                    href={`/apps/${encodeURIComponent(name)}/${encodeURIComponent(app.metadata.name)}`}
                                  >
                                    {app.metadata.name}
                                  </Link>,
                                ])}
                            />
                          </section>
                        )}

                        {quotas.ok && quotas.value.some((quota) => quota.metadata.name !== SETTINGS_NAME) && (
                          <section className={styles.section}>
                            <h2 className={styles.heading}>Other quotas</h2>
                            <p className={styles.empty}>
                              Made outside Meteorologist, and left as they are. They apply too.
                            </p>
                            <Table
                              columns={["Quota", "Limits"]}
                              rows={quotas.value
                                .filter((quota) => quota.metadata.name !== SETTINGS_NAME)
                                .map((quota) => [
                                  quota.metadata.name,
                                  Object.entries(quota.spec?.hard ?? {})
                                    .map(([key, value]) => `${key}=${value}`)
                                    .join(", "),
                                ])}
                            />
                          </section>
                        )}
                      </>
                    ),
                    settings: !canChangeSettings ? (
                      <p className={styles.empty}>
                        The region, limits and default registries here are set by a cluster admin.
                      </p>
                    ) : settingsReadable ? (
                      <NamespaceSettingsForm
                        initial={toNamespaceForm(
                          name,
                          namespace.metadata,
                          ours,
                          limitRange.value,
                          serviceAccount.value,
                        )}
                        existing={{
                          pullSecrets: secrets.ok
                            ? secrets.value
                                .filter((secret) => secret.type === PULL_SECRET_TYPE)
                                .map((secret) => secret.name)
                            : [],
                          hasPostgres: postgres !== undefined,
                          storageUsed: ours?.status?.used?.["requests.storage"],
                        }}
                        regions={regions.ok ? regions.value : []}
                      />
                    ) : (
                      <ErrorNotice
                        error={[quotas, limitRange, serviceAccount].find((read) => !read.ok)?.error}
                        title="Couldn't read this namespace's settings"
                      />
                    ),
                  }[selectedGeneral]
                }
              </GeneralTabs>
            ),
            dns: (
              <section className={styles.section}>
                <h2 className={styles.heading}>Domains</h2>
                {domains.ok ? (
                  <NamespaceDomains
                    namespace={name}
                    domains={domains.value}
                    report={held.ok ? held.value?.domains : undefined}
                    granted={annotatedDomains(namespace.metadata.annotations?.[DOMAINS_ANNOTATION])}
                    canGrant={canLabel}
                    canChange={deploying.size > 0}
                  />
                ) : (
                  <ErrorNotice error={domains.error} title="Couldn't list this namespace's domains" />
                )}
                <h2 className={styles.heading}>
                  DNS records{" "}
                  <InfoDrawer title="DNS records" label="About DNS records">
                    <InfoDrawerEntry title="Who writes them">
                      <p>
                        Hostnames on this namespace&apos;s applications are put in DNS, pointing at the cluster, by
                        ExternalDNS: one instance per provider, run by Cirrus in <code>{DNS_NAMESPACE}</code>, where
                        nobody with access only to this namespace can read the credentials.
                      </p>
                    </InfoDrawerEntry>
                    <InfoDrawerEntry title="What's written">
                      <p>Only names inside a provider&apos;s domains are ever written.</p>
                    </InfoDrawerEntry>
                  </InfoDrawer>
                </h2>
                {dns.ok ? (
                  <NamespaceDns namespace={name} providers={dns.value} />
                ) : isForbidden(dns.error) ? (
                  <p className={styles.empty}>
                    DNS providers belong to the whole cluster, so only cluster admins see and change them.
                  </p>
                ) : (
                  <ErrorNotice error={dns.error} title="Couldn't list DNS providers" />
                )}
              </section>
            ),
            forges: (
              <ForgeTabs namespace={name} selected={selectedForge}>
                {
                  {
                    forgejo: secrets.ok ? (
                      <ForgejoConnections
                        namespace={name}
                        builtin={builtinForgejo?.url}
                        enabled={hasCapability(namespace.metadata.labels, getCapability("forgejo"))}
                        canEnable={canLabel}
                        report={report?.ok ? report.value?.forge : undefined}
                        connections={forgejoConnections}
                        usedBy={usedBy}
                      />
                    ) : isForbidden(secrets.error) ? (
                      <p className={styles.empty}>
                        Forgejo connections are kept in Secrets, and you don&apos;t have access to the Secrets in this
                        namespace.
                      </p>
                    ) : (
                      <ErrorNotice error={secrets.error} title="Couldn't list this namespace's Secrets" />
                    ),
                    github: secrets.ok ? (
                      <GitHubConnections namespace={name} connections={githubConnections} usedBy={usedBy} />
                    ) : isForbidden(secrets.error) ? (
                      <p className={styles.empty}>
                        GitHub connections are kept in Secrets, and you don&apos;t have access to the Secrets in this
                        namespace.
                      </p>
                    ) : (
                      <ErrorNotice error={secrets.error} title="Couldn't list this namespace's Secrets" />
                    ),
                    gitlab: (
                      <>
                        {secrets.ok ? (
                          <GitLabConnections namespace={name} connections={connections} usedBy={usedBy} />
                        ) : isForbidden(secrets.error) ? (
                          <p className={styles.empty}>
                            GitLab connections are kept in Secrets, and you don&apos;t have access to the Secrets in
                            this namespace.
                          </p>
                        ) : (
                          <ErrorNotice error={secrets.error} title="Couldn't list this namespace's Secrets" />
                        )}
                        {secrets.ok && builds.ok && (
                          <GitLabRunner
                            namespace={name}
                            exists={gitLabRunner}
                            report={report?.ok ? report.value?.gitlabBuilder : undefined}
                            clusterBuilds={buildSettings?.runner === "cluster"}
                          />
                        )}
                        {builds.ok ? (
                          <GitLabBuilds
                            namespace={name}
                            configured={buildSettings !== undefined}
                            build={buildSettings?.build ?? {}}
                            projects={Object.entries(buildSettings?.projects ?? {}).map(([project, build]) => ({
                              project,
                              build,
                            }))}
                            exampleUrls={
                              buildSettings && {
                                dockerfile: includeUrl(
                                  getPublicUrl(),
                                  "dockerfile",
                                  name,
                                  buildSettings.key,
                                  "group/project",
                                ),
                                bake: includeUrl(getPublicUrl(), "bake", name, buildSettings.key, "group/project"),
                              }
                            }
                          />
                        ) : (
                          <ErrorNotice
                            error={builds.error}
                            title="Couldn't read this namespace's GitLab build settings"
                          />
                        )}
                      </>
                    ),
                  }[selectedForge]
                }
              </ForgeTabs>
            ),
            environment:
              sharedConfig.ok || sharedSecretKeys.ok ? (
                <SharedEnvironment namespace={name} values={sharedValues} canEdit={changingConfig.size > 0} />
              ) : (
                <ErrorNotice error={sharedConfig.error} title="Couldn't read this namespace's shared environment" />
              ),
            agents: agents.ok ? (
              <AgentTokens
                namespace={name}
                agents={agents.value}
                canManage={binding.size > 0}
                publicUrl={getPublicUrl()}
              />
            ) : isForbidden(agents.error) ? (
              <p className={styles.empty}>
                Agents are ServiceAccounts, and you don&apos;t have access to the ServiceAccounts in this namespace.
              </p>
            ) : (
              <ErrorNotice error={agents.error} title="Couldn't list this namespace's agents" />
            ),
          }[selected as Exclude<NamespaceTab, "applications" | "storage">]
        }
      </NamespaceTabs>
    </>
  );
}
