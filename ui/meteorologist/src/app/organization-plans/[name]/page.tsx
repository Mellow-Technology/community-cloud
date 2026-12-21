/**
 * @file
 * Changing a plan, and so every organization on it.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ErrorNotice } from "@/components/ErrorNotice";
import { PageHeader } from "@/components/PageHeader";
import { PlanForm } from "@/components/PlanForm";
import { getKube } from "@/lib/kube";
import { isNotFound, settle } from "@/lib/kube/client";
import { toPlanForm } from "@/lib/organizations/form";
import { titleOf } from "@/lib/organizations/present";
import { organizationTabHref } from "@/lib/organizations/tabs";

/**
 * @param props
 * @param props.params
 * @returns
 */
export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: decodeURIComponent((await params).name) };
}

/**
 * @param props
 * @param props.params
 * @returns
 */
export default async function PlanPage({ params }: { params: Promise<{ name: string }> }) {
  const name = decodeURIComponent((await params).name);
  const kube = await getKube();
  const found = await settle(async () => {
    const [plan, organizations] = await Promise.all([kube.getOrganizationPlan(name), kube.listOrganizations()]);
    return { plan, on: organizations.filter((each) => each.spec.plan === name).map(titleOf) };
  });
  if (!found.ok && isNotFound(found.error)) {
    notFound();
  }
  return (
    <>
      <PageHeader
        eyebrow="Organizations"
        title={found.ok ? `${titleOf(found.value.plan)} plan` : name}
        back={{ href: organizationTabHref("plans"), label: "Plans" }}
      />
      {found.ok ? (
        <PlanForm
          initial={toPlanForm(found.value.plan)}
          generation={found.value.plan.metadata.generation ?? 1}
          organizations={found.value.on}
        />
      ) : (
        <ErrorNotice error={found.error} title="Couldn't read this plan" />
      )}
    </>
  );
}
