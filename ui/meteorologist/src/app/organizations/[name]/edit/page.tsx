/**
 * @file
 * Changing an organization.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ErrorNotice } from "@/components/ErrorNotice";
import { OrganizationForm } from "@/components/OrganizationForm";
import { PageHeader } from "@/components/PageHeader";
import { getKube } from "@/lib/kube";
import { isNotFound, settle } from "@/lib/kube/client";
import { organizationChoices } from "@/lib/organizations/choices";
import { toOrganizationForm } from "@/lib/organizations/form";
import { organizationHref, titleOf } from "@/lib/organizations/present";

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: `Edit ${decodeURIComponent((await params).name)}` };
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export default async function EditOrganizationPage({ params }: { params: Promise<{ name: string }> }) {
  const name = decodeURIComponent((await params).name);
  const kube = await getKube();
  const [found, choices] = await Promise.all([settle(() => kube.getOrganization(name)), organizationChoices()]);
  if (!found.ok && isNotFound(found.error)) {
    notFound();
  }
  return (
    <>
      <PageHeader
        eyebrow="Cluster"
        title={found.ok ? `Edit ${titleOf(found.value)}` : "Edit organization"}
        description="Cirrus applies changes as soon as they're saved."
        back={{ href: organizationHref(name), label: name }}
      />
      {found.ok ? (
        <OrganizationForm
          initial={toOrganizationForm(found.value)}
          generation={found.value.metadata.generation ?? 1}
          {...choices}
        />
      ) : (
        <ErrorNotice error={found.error} title="Couldn't read this organization" />
      )}
    </>
  );
}
