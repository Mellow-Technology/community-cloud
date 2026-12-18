/**
 * @file
 * Creating a WebApplication, with the guided form.
 */
import type { Metadata } from "next";

import { Alert } from "gui-mellow/Alert";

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
import { DEFAULT_ENVIRONMENT, environmentForm, environmentNameProblem } from "@/lib/webapp/environments";
import { emptyForm, soleConnection } from "@/lib/webapp/form";
import { GROUP, PLURAL } from "@/lib/webapp/types";

export const metadata: Metadata = { title: "New application" };

/**
 * @param props
 * @param props.searchParams
 * @returns
 */
export default async function NewAppPage({
  searchParams,
}: {
  searchParams: Promise<{ namespace?: string; environmentOf?: string; environment?: string }>;
}) {
  const { namespace, environmentOf, environment = DEFAULT_ENVIRONMENT } = await searchParams;
  const kube = await getKube();
  // A new environment starts from the application it's of
  const of =
    namespace !== undefined && environmentOf !== undefined
      ? await settle(() => kube.getWebApplication(namespace, environmentOf))
      : undefined;
  const nameProblem = of === undefined ? undefined : environmentNameProblem(environment);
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
        title={of?.ok ? `New environment of ${environmentOf}` : "New application"}
        description={
          of?.ok
            ? `A copy of ${environmentOf} to look at changes in before ${environmentOf} gets them.`
            : "Say what to run and what it needs. Cirrus makes the database, bucket, queue, addresses and rollouts."
        }
        back={
          of?.ok
            ? {
                href: `/apps/${encodeURIComponent(namespace ?? "")}/${encodeURIComponent(environmentOf ?? "")}`,
                label: environmentOf ?? "",
              }
            : { href: "/apps", label: "Applications" }
        }
      />
      {!namespaces.ok && <ErrorNotice error={namespaces.error} title="Couldn't list namespaces" />}
      {of !== undefined && !of.ok && (
        <ErrorNotice error={of.error} title={`Couldn't read ${environmentOf}, to start an environment from`} />
      )}
      {of?.ok && (nameProblem !== undefined || of.value.spec.environment !== undefined) ? (
        <Alert tone="danger" title="That environment can't be made">
          {nameProblem ??
            `${environmentOf} is an environment itself, of ${of.value.spec.environment?.of}. Add environments to that one.`}
        </Alert>
      ) : namespaces.ok && choices.length === 0 ? (
        reached.length === 0 ? (
          <NoNamespaces />
        ) : (
          <CantMakeHere seen={reached.length} action="make applications" />
        )
      ) : (
        <WebApplicationForm
          initial={
            of?.ok
              ? environmentForm(of.value, environment)
              : {
                  ...emptyForm(namespace ?? ""),
                  ...soleConnection(choices.find((choice) => choice.name === namespace)),
                }
          }
          namespaces={choices}
          offerings={offerings}
          regions={regions.ok ? regions.value : []}
        />
      )}
    </>
  );
}
