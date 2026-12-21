/**
 * @file
 * Making a plan organizations can be put on.
 */
import type { Metadata } from "next";

import { PageHeader } from "@/components/PageHeader";
import { PlanForm } from "@/components/PlanForm";
import { emptyPlanForm } from "@/lib/organizations/form";
import { organizationTabHref } from "@/lib/organizations/tabs";

export const metadata: Metadata = { title: "New plan" };

/**
 * @returns
 */
export default function NewPlanPage() {
  return (
    <>
      <PageHeader
        eyebrow="Organizations"
        title="New plan"
        description="A size organizations can be given. The limits are for all of an organization's namespaces together."
        back={{ href: organizationTabHref("plans"), label: "Plans" }}
      />
      <PlanForm initial={emptyPlanForm()} />
    </>
  );
}
