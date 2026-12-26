/**
 * @file
 * The organizations whose agents the signed-in person looks after:
 * the ones they're an owner of, going by their groups.
 *
 * The groups only decide which links are shown. Each links to a page
 * that reads as the person, where RBAC decides what they see.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { getViewer } from "@/lib/kube";
import { managedOrganizations } from "@/lib/organizations/agents";

export const metadata: Metadata = { title: "Agents" };

/**
 * @returns
 */
export default async function OrganizationAgentsIndex() {
  const viewer = await getViewer();
  const organizations = managedOrganizations(viewer?.groups ?? []);
  const [only] = organizations;
  if (only !== undefined && organizations.length === 1) {
    redirect(`/organization-agents/${encodeURIComponent(only)}`);
  }
  return (
    <>
      <PageHeader eyebrow="Organizations" title="Agents" />
      {organizations.length === 0 ? (
        <p className={styles.empty}>
          An organization&apos;s agents are looked after by its owners, and you aren&apos;t an owner of one. An agent
          for one namespace is made on that namespace&apos;s Agents tab. Cluster admins find every organization&apos;s
          agents on its page, under Organizations.
        </p>
      ) : (
        <ul>
          {organizations.map((each) => (
            <li key={each}>
              <Link href={`/organization-agents/${encodeURIComponent(each)}`}>{each}</Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
