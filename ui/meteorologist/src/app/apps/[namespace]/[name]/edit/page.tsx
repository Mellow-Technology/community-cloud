/**
 * @file
 * Editing a WebApplication, with the guided form.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ErrorNotice } from "@/components/ErrorNotice";
import { PageHeader } from "@/components/PageHeader";
import { WebApplicationForm } from "@/components/WebApplicationForm";
import { getKube } from "@/lib/kube";
import { isNotFound, settle } from "@/lib/kube/client";
import { reachableNamespaces } from "@/lib/namespace/access";
import { namespaceChoices } from "@/lib/namespace/choices";
import { offeringChoices } from "@/lib/offerings/choices";
import { appSecretName } from "@/lib/environment";
import { toForm } from "@/lib/webapp/form";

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
export default async function EditAppPage({ params }: { params: Promise<{ namespace: string; name: string }> }) {
  const { namespace, name } = await params;
  const kube = await getKube();
  const [found, ns, stored, regions] = await Promise.all([
    settle(() => kube.getWebApplication(decodeURIComponent(namespace), decodeURIComponent(name))),
    settle(() => kube.getNamespace(decodeURIComponent(namespace))),
    // Which of its secrets have a value, by name; without access to
    // Secrets, what Cirrus last reported is used instead
    settle(() => kube.listSecretKeys(decodeURIComponent(namespace), appSecretName(decodeURIComponent(name)))),
    // Listing nodes may be refused; then every region is offered
    settle(() => kube.listRegions()),
  ]);
  const choices = ns.ok ? await namespaceChoices(kube, [ns.value], ns.value.metadata.name) : [];
  // Any namespace's offerings may be shared with this one
  const reached = await settle(() => reachableNamespaces(kube));
  const offerings = await offeringChoices(kube, reached.ok ? reached.value : ns.ok ? [ns.value] : []);
  const back = { href: `/apps/${namespace}/${name}`, label: decodeURIComponent(name) };

  if (!found.ok) {
    if (isNotFound(found.error)) {
      notFound();
    }
    return (
      <>
        <PageHeader title="Edit application" back={back} />
        <ErrorNotice error={found.error} title="Couldn't read this application" />
      </>
    );
  }

  return (
    <>
      <PageHeader
        eyebrow={found.value.metadata.namespace}
        title={`Edit ${found.value.metadata.name}`}
        description="Changes are applied by Cirrus as soon as they're saved."
        back={back}
      />
      <WebApplicationForm
        initial={toForm(found.value, stored.ok ? (stored.value ?? []) : undefined)}
        resourceVersion={found.value.metadata.resourceVersion ?? ""}
        namespaces={choices}
        offerings={offerings}
        regions={regions.ok ? regions.value : []}
        volumes={found.value.status?.volumes}
      />
    </>
  );
}
