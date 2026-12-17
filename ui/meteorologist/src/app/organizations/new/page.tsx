/**
 * @file
 * Taking on an organization.
 */
import type { Metadata } from "next";

import { OrganizationForm } from "@/components/OrganizationForm";
import { PageHeader } from "@/components/PageHeader";
import { emptyOrganizationForm } from "@/lib/organizations/form";
import { organizationChoices } from "@/lib/organizations/choices";

export const metadata: Metadata = { title: "New organization" };

/**
 * @returns
 */
export default async function NewOrganizationPage() {
  return (
    <>
      <PageHeader
        eyebrow="Cluster"
        title="New organization"
        description="Cirrus makes its namespaces, holds it to its limits, and lets its people in."
        back={{ href: "/organizations", label: "Organizations" }}
      />
      <OrganizationForm initial={emptyOrganizationForm()} {...await organizationChoices()} />
    </>
  );
}
