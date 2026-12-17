/**
 * @file
 * What the organization form offers and warns about, read from the
 * cluster.
 */
import "server-only";

import { getKube } from "../kube";
import { settle } from "../kube/client";
import { ORGANIZATION_LABEL, type OrganizationPlan } from "./types";

/**
 * The plans there are, and every namespace with whose it is. Either
 * that can't be read is left empty: the form still works, without the
 * warning, and Cirrus says what's wrong afterwards.
 *
 * @returns
 */
export async function organizationChoices(): Promise<{
  plans: OrganizationPlan[];
  namespaces: { name: string; organization?: string }[];
}> {
  const kube = await getKube();
  const [plans, namespaces] = await Promise.all([
    settle(() => kube.listOrganizationPlans()),
    settle(() => kube.listNamespaces()),
  ]);
  return {
    plans: plans.ok ? plans.value.toSorted((a, b) => a.metadata.name.localeCompare(b.metadata.name)) : [],
    namespaces: namespaces.ok
      ? namespaces.value.map(({ metadata }) => ({
          name: metadata.name,
          organization: metadata.labels?.[ORGANIZATION_LABEL],
        }))
      : [],
  };
}
