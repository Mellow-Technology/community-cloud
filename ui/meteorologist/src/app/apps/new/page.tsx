/**
 * @file
 * Creating a WebApplication, with the guided form.
 */
import type { Metadata } from "next";

import { ErrorNotice } from "@/components/ErrorNotice";
import { CantMakeHere, NoNamespaces } from "@/components/NoNamespaces";
import { PageHeader } from "@/components/PageHeader";
import { WebApplicationForm } from "@/components/WebApplicationForm";
import { getKube } from "@/lib/kube";
import { settle } from "@/lib/kube/client";
import { namespacesAllowing, reachableNamespaces } from "@/lib/namespace/access";
import { namespaceChoices } from "@/lib/namespace/choices";
import { tenantNamespaces } from "@/lib/namespace/system";
import { offeringChoices } from "@/lib/offerings/choices";
import { emptyForm, soleConnection } from "@/lib/webapp/form";
import { GROUP, PLURAL } from "@/lib/webapp/types";

export const metadata: Metadata = { title: "New application" };

/**
 * @param props
 * @param props.searchParams
 * @returns
 */
export default async function NewAppPage({ searchParams }: { searchParams: Promise<{ namespace?: string }> }) {
  const { namespace } = await searchParams;
  const kube = await getKube();
  const namespaces = await settle(() => reachableNamespaces(kube));
  // Not the cluster's own: nothing made here belongs in one
  const reached = tenantNamespaces(namespaces.ok ? namespaces.value : [], namespace);
  // Only where it could be saved, which seeing a namespace doesn't mean
  const deployable = await namespacesAllowing(
    kube,
    { verb: "create", resource: PLURAL, group: GROUP },
    reached.map((ns) => ns.metadata.name),
  );
  // Listing nodes may be refused; then every region is offered
  const [choices, offerings, regions] = await Promise.all([
    namespaceChoices(
      kube,
      reached.filter((ns) => deployable.has(ns.metadata.name)),
    ),
    offeringChoices(kube, reached),
    settle(() => kube.listRegions()),
  ]);

  return (
    <>
      <PageHeader
        eyebrow="Cirrus"
        title="New application"
        description="Say what to run and what it needs. Cirrus makes the database, bucket, queue, addresses and rollouts."
        back={{ href: "/apps", label: "Applications" }}
      />
      {!namespaces.ok && <ErrorNotice error={namespaces.error} title="Couldn't list namespaces" />}
      {namespaces.ok && choices.length === 0 ? (
        reached.length === 0 ? (
          <NoNamespaces />
        ) : (
          <CantMakeHere seen={reached.length} action="make applications" />
        )
      ) : (
        <WebApplicationForm
          initial={{
            ...emptyForm(namespace ?? ""),
            ...soleConnection(choices.find((choice) => choice.name === namespace)),
          }}
          namespaces={choices}
          offerings={offerings}
          regions={regions.ok ? regions.value : []}
        />
      )}
    </>
  );
}
