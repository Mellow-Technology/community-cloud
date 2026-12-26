/**
 * @file
 * An organization's agents, for the people who look after them: its
 * owners.
 *
 * Apart from the organization's own page (app/organizations), which is
 * for cluster admins: an owner can't read their Organization, which
 * holds its limits and whose namespaces are whose, and isn't theirs to
 * change. What an owner may do is in the namespace Cirrus keeps for
 * the organization's agents, and this page reads only that. It's open
 * to anyone signed in, and the API server refuses everyone it should.
 */
import type { Metadata } from "next";

import { OrganizationAgentsSection } from "@/components/OrganizationAgentsSection";
import { PageHeader } from "@/components/PageHeader";
import { getIsAdmin } from "@/lib/reach";
import { organizationHref } from "@/lib/organizations/present";

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: `${decodeURIComponent((await params).name)} agents` };
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export default async function OrganizationAgentsPage({ params }: { params: Promise<{ name: string }> }) {
  const name = decodeURIComponent((await params).name);
  // Only a cluster admin has the organization's own page to go back to
  const admin = await getIsAdmin();
  return (
    <>
      <PageHeader
        eyebrow="Organization"
        title={name}
        back={admin ? { href: organizationHref(name), label: name } : { href: "/organization-agents", label: "Agents" }}
      />
      <OrganizationAgentsSection organization={name} />
    </>
  );
}
