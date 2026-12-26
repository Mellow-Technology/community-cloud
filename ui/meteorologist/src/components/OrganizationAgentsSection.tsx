/**
 * @file
 * An organization's agents, read as the signed-in person and handed to
 * the component that lists and changes them.
 *
 * Shared by the organization's own page, which cluster admins see, and
 * the page its owners have (app/organization-agents), since an owner
 * can't read the Organization. So nothing here reads it: the
 * organization's title and namespaces come from the ConfigMap Cirrus
 * keeps beside the agents, which both may read.
 */
import { ErrorNotice } from "@/components/ErrorNotice";
import { OrganizationAgents } from "@/components/OrganizationAgents";
import styles from "@/components/page.module.scss";
import { getPublicUrl } from "@/lib/config";
import { getKube } from "@/lib/kube";
import { isForbidden, isNotFound, settle } from "@/lib/kube/client";
import { SCOPE_NAME, agentRow, agentsNamespace, organizationScope } from "@/lib/organizations/agents";

/**
 * @param props
 * @param props.organization its name
 * @returns
 */
export async function OrganizationAgentsSection({ organization }: { organization: string }) {
  const kube = await getKube();
  const namespace = agentsNamespace(organization);
  const [agents, scope] = await Promise.all([
    settle(() => kube.listOrganizationAgents(namespace)),
    settle(() => kube.getConfigMap(namespace, SCOPE_NAME)),
  ]);

  if (!agents.ok) {
    return (
      <section className={styles.section}>
        <h2 className={styles.heading}>Agents</h2>
        {isForbidden(agents.error) ? (
          <p className={styles.empty}>
            An organization&apos;s agents are looked after by its owners and by cluster admins, and you aren&apos;t
            signed in as either for {organization}.
          </p>
        ) : isNotFound(agents.error) ? (
          <p className={styles.empty}>
            This cluster&apos;s Cirrus doesn&apos;t have agents for organizations yet: it needs a newer one.
          </p>
        ) : (
          <ErrorNotice error={agents.error} title="Couldn't list this organization's agents" />
        )}
      </section>
    );
  }
  const known = scope.ok ? organizationScope(scope.value) : undefined;
  if (known === undefined) {
    return (
      <section className={styles.section}>
        <h2 className={styles.heading}>Agents</h2>
        <p className={styles.empty}>
          Cirrus hasn&apos;t made somewhere to keep {organization}&apos;s agents yet. It does once the organization can
          be read: its AgentsReady condition says why if it stays this way.
        </p>
      </section>
    );
  }
  return (
    <OrganizationAgents
      organization={organization}
      title={known.title ?? organization}
      namespaces={known.namespaces}
      agents={agents.value.map(agentRow).sort((a, b) => a.name.localeCompare(b.name))}
      publicUrl={getPublicUrl()}
    />
  );
}
