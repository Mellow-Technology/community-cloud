/**
 * @file
 * Whether an application can choose its own region, from its
 * namespace's placement.
 *
 * A namespace can be placed in a region (../namespace/settings.ts),
 * and an admission policy then gives every pod there a node affinity
 * for it. An application with a region of its own is given a node
 * selector on it instead, which the policy steps aside for, so it can
 * run somewhere else:
 *
 * - With no region on the namespace, it chooses where it runs.
 * - With one the namespace only prefers, it can run in another.
 * - With one the namespace requires, it can't. That's a promise about
 *   every pod there, and Cirrus holds back an application asking for
 *   another region, so the form doesn't offer the choice.
 */
import { placementOf, type Affinity } from "../namespace/settings";
import { regionName } from "../regions";
import type { WebApplicationForm } from "./form";

/**
 * What a namespace's placement leaves an application to choose.
 */
export interface RegionChoice {
  // Whether the application may name a region of its own
  open: boolean;
  // The namespace's region, "" when it has none
  namespaceRegion: string;
  affinity: Affinity;
}

/**
 * @param labels the namespace's labels; missing when it couldn't be
 *   read, when the choice is offered and Cirrus has the last word
 * @returns
 */
export function regionChoice(labels: Record<string, string> | undefined): RegionChoice {
  const { region, affinity } = placementOf({ labels });
  return { open: region === "" || affinity === "preferred", namespaceRegion: region, affinity };
}

/**
 * Why the application can't have the region it names, the way Cirrus
 * would say it, or nothing.
 *
 * Its namespace's own region is no problem even when required: asking
 * for it changes nothing.
 *
 * @param form
 * @param labels
 * @returns
 */
export function regionProblem(
  form: WebApplicationForm,
  labels: Record<string, string> | undefined,
): string | undefined {
  const region = form.region.trim();
  const choice = regionChoice(labels);
  if (region === "" || choice.open || region === choice.namespaceRegion) {
    return undefined;
  }
  return `${form.namespace} requires its pods to run in ${regionName(choice.namespaceRegion)}, so Cirrus won't roll this out in ${regionName(region)}. Run it in the namespace's region instead.`;
}
