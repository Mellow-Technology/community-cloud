/**
 * @file
 * An application's environments: copies of it where a change is looked
 * at before the application gets it.
 *
 * An environment is a WebApplication of its own that names the one
 * it's of (`spec.environment`), which Cirrus keeps apart from the rest
 * of the namespace on the network and deletes with its application
 * (operators/cirrus/src/reconcile/separation.rs). This finds an
 * application's environments among the namespace's applications, and
 * starts a new one from the application's own settings.
 *
 * A new environment takes everything from its application but what
 * would make it the same thing or reach the same people: its
 * hostnames, the values of its secrets, the service it offers and how
 * many copies run. Secrets are kept by name and left without a value,
 * so whoever makes the environment chooses whether staging gets the
 * live payment key or a test one. Cirrus holds an application back
 * until its secrets have values, so none is forgotten.
 */
import { toForm, type WebApplicationForm } from "./form";
import type { WebApplication } from "./types";

// The condition Cirrus sets on an environment, written as SEPARATED in
// operators/cirrus/src/conditions.rs
export const SEPARATED_CONDITION = "Separated";

// The condition that says whether people sign in to see one, written
// as SIGN_IN in operators/cirrus/src/conditions.rs
export const SIGN_IN_CONDITION = "SignInRequired";

// Cirrus's reason for an environment anyone can open because it was
// made so, as against one that's meant to be behind a sign-in and
// isn't served (operators/cirrus/src/reconcile/gate.rs)
const PUBLIC_REASON = "Public";
const NO_HOSTNAMES_REASON = "NoHostnames";

// What Cirrus labels an environment's pods with, and so the longest
// its name can be: a label's value
export const ENVIRONMENT_LABEL = "community-cloud.technology/environment";
const NAME_LIMIT = 63;

// What most people call the first one
export const DEFAULT_ENVIRONMENT = "staging";

/**
 * What's wrong with an environment's name, if anything, as Cirrus
 * judges it.
 *
 * @param name
 * @returns
 */
export function environmentNameProblem(name: string): string | undefined {
  if (name === "") {
    return "Give the environment a name, such as staging.";
  }
  if (name.length > NAME_LIMIT || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name)) {
    return "An environment's name is lowercase letters, digits and hyphens, such as staging.";
  }
  return undefined;
}

/**
 * The name an application's environment is given as an application.
 *
 * @param of
 * @param environment
 * @returns
 */
export function environmentAppName(of: string, environment: string): string {
  return `${of}-${environment}`;
}

/**
 * An application's environments, among its namespace's applications,
 * by name.
 *
 * @param app
 * @param apps
 * @returns
 */
export function environmentsOf(app: WebApplication, apps: WebApplication[]): WebApplication[] {
  return apps
    .filter(
      (each) => each.metadata.namespace === app.metadata.namespace && each.spec.environment?.of === app.metadata.name,
    )
    .sort((a, b) => (a.spec.environment?.name ?? "").localeCompare(b.spec.environment?.name ?? ""));
}

/**
 * Whether an environment is kept apart on the network, and why not
 * when it isn't. Undefined for an application that isn't one, and for
 * one Cirrus hasn't looked at yet.
 *
 * @param app
 * @returns
 */
export function separation(app: WebApplication): { apart: boolean; message: string } | undefined {
  if (app.spec.environment === undefined) {
    return undefined;
  }
  const condition = app.status?.conditions?.find((each) => each.type === SEPARATED_CONDITION);
  return condition && { apart: condition.status === "True", message: condition.message || condition.reason || "" };
}

/**
 * Who can open an environment at its hostnames: "signIn" for people
 * who sign in and are let in, "public" for anyone, "unreached" for one
 * with no hostname, and "closed" for one that's meant to be behind a
 * sign-in Cirrus couldn't give it, which is served to nobody.
 * Undefined for an application that isn't an environment, and for one
 * Cirrus hasn't looked at yet.
 *
 * @param app
 * @returns
 */
export function signIn(
  app: WebApplication,
): { state: "signIn" | "public" | "unreached" | "closed"; message: string } | undefined {
  if (app.spec.environment === undefined) {
    return undefined;
  }
  const condition = app.status?.conditions?.find((each) => each.type === SIGN_IN_CONDITION);
  if (condition === undefined) {
    return undefined;
  }
  const message = condition.message || condition.reason || "";
  if (condition.status === "True") {
    return { state: "signIn", message };
  }
  if (condition.reason === PUBLIC_REASON) {
    return { state: "public", message };
  }
  return { state: condition.reason === NO_HOSTNAMES_REASON ? "unreached" : "closed", message };
}

/**
 * The form for a new environment of an application, started from the
 * application's settings.
 *
 * @param of
 * @param environment the environment's name
 * @returns
 */
export function environmentForm(of: WebApplication, environment: string): WebApplicationForm {
  // No secret counts as stored: its values are the application's
  const form = toForm(of, []);
  return {
    ...form,
    name: environmentAppName(of.metadata.name, environment),
    environmentOf: of.metadata.name,
    environmentName: environment,
    // Behind a sign-in unless whoever makes it says otherwise
    environmentPublic: false,
    // Its own address, which is for whoever makes it to choose
    hostnames: [],
    // One copy is enough to look at
    replicas: "1",
    // Where the application's volumes are says nothing of where its
    // copies should be
    volumes: form.volumes.map((volume) => ({ ...volume, node: "" })),
    // The application's offering is the application's; a second of the
    // same name would be taken for it
    offers: false,
    offerTitle: "",
    offerDescription: "",
    offerPath: "",
    offerApis: [],
    offerShareWith: "",
  };
}
