/**
 * @file
 * How an application's new images reach it, and what could be promoted
 * to it.
 *
 * Cirrus rolls out each new image as it's found unless the application
 * says to wait (`spec.release.policy: promote`), and then it runs the
 * release in `spec.release.promoted` until someone changes that.
 * Promoting is that change. What can be promoted is worked out here
 * rather than typed in: the newest image Cirrus has found for the
 * application itself, and what another application in the namespace
 * built from the same repository is running, such as a copy someone
 * looks at before production gets the same image.
 *
 * A release is only taken from another application once that one has
 * finished rolling it out. Promoting what it was merely told to run
 * would skip the look the copy is there for.
 */
import type { Release, WebApplication } from "./types";

export type ReleasePolicy = "automatic" | "promote";

// The condition Cirrus sets on an application that waits, written as
// PROMOTED in operators/cirrus/src/conditions.rs
export const PROMOTED_CONDITION = "Promoted";

// Enough of a commit to tell two apart, as forges show them
const SHORT_COMMIT = 12;

/**
 * A release that could be promoted to an application.
 */
export interface Candidate {
  // The application running it, or undefined for the application's own
  // newest
  from?: string;
  release: Release;
  // The image it would run
  reference: string;
}

/**
 * Where an application stands with its releases.
 */
export interface ReleaseState {
  policy: ReleasePolicy;
  // The image running, as Cirrus reports it
  running?: string;
  // The release it's held at, when one was promoted
  promoted?: Release;
  // The newest Cirrus has found, when it isn't what's running
  waiting?: Release;
  // Why what was promoted can't be run, in Cirrus's words
  problem?: string;
}

/**
 * The image a release is run as: by digest when the registry gave one.
 * Has to match Release::reference in operators/cirrus/src/crd.rs, since
 * it's compared with the image Cirrus says is running.
 *
 * @param release
 * @returns
 */
export function releaseReference(release: Release): string {
  return release.digest ? `${release.repository}@${release.digest}` : `${release.repository}:${release.tag}`;
}

/**
 * A release as a short name: its commit, cut down.
 *
 * @param release
 * @returns
 */
export function releaseName(release: Release): string {
  return release.commit.slice(0, SHORT_COMMIT);
}

/**
 * @param app
 * @returns
 */
export function releasePolicy(app: WebApplication): ReleasePolicy {
  return app.spec.release?.policy === "promote" ? "promote" : "automatic";
}

/**
 * The image an application that waits is meant to be on: what was
 * promoted, or else what it's running.
 *
 * @param app
 * @returns
 */
function heldAt(app: WebApplication): string | undefined {
  const promoted = app.spec.release?.promoted;
  return promoted !== undefined && promoted.repository === app.spec.image.repository
    ? releaseReference(promoted)
    : app.status?.deployedImage;
}

/**
 * @param app
 * @returns
 */
export function releaseState(app: WebApplication): ReleaseState {
  const policy = releasePolicy(app);
  const running = app.status?.deployedImage;
  const newest = app.status?.release;
  const ours = newest !== undefined && newest.repository === app.spec.image.repository ? newest : undefined;
  if (policy === "automatic") {
    return { policy, running };
  }
  const condition = app.status?.conditions?.find((each) => each.type === PROMOTED_CONDITION);
  return {
    policy,
    running,
    promoted: app.spec.release?.promoted,
    waiting: ours !== undefined && releaseReference(ours) !== heldAt(app) ? ours : undefined,
    problem: condition?.status === "False" ? condition.message || condition.reason : undefined,
  };
}

/**
 * Whether an application has finished rolling out the newest release
 * it found, so that release is what it's been running.
 *
 * @param app
 * @returns
 */
function settledOn(app: WebApplication): Release | undefined {
  const release = app.status?.release;
  const rolledOut = app.status?.conditions?.some((each) => each.type === "RolledOut" && each.status === "True");
  return release !== undefined && rolledOut && releaseReference(release) === app.status?.deployedImage
    ? release
    : undefined;
}

/**
 * What could be promoted to an application: its own newest release, and
 * what the namespace's other applications built from the same
 * repository are running. Nothing it's already held at, and each image
 * once, the application's own first.
 *
 * @param app
 * @param others the namespace's applications; the application itself
 *   is skipped
 * @returns
 */
export function promotionCandidates(app: WebApplication, others: WebApplication[]): Candidate[] {
  const repository = app.spec.image.repository;
  const current = heldAt(app);
  const found: Candidate[] = [];
  const add = (release: Release | undefined, from?: string) => {
    if (release === undefined || release.repository !== repository) {
      return;
    }
    const reference = releaseReference(release);
    if (reference !== current && !found.some((each) => each.reference === reference)) {
      found.push({ from, release, reference });
    }
  };
  add(app.status?.release);
  for (const other of others) {
    if (other.metadata.name !== app.metadata.name && other.spec.image.repository === repository) {
      add(settledOn(other), other.metadata.name);
    }
  }
  return found;
}

/**
 * The application, set to wait for promotion or to take new images as
 * they come.
 *
 * Waiting starts from the release it's running when Cirrus knows which
 * that is, so the page can say which commit it's held at. Otherwise
 * nothing is promoted, and Cirrus keeps it on the image it has. Going
 * back to automatic takes `release` out altogether.
 *
 * @param app
 * @param policy
 * @returns a copy
 */
export function withReleasePolicy(app: WebApplication, policy: ReleasePolicy): WebApplication {
  const spec = { ...app.spec };
  if (policy === "automatic") {
    delete spec.release;
  } else {
    const promoted = spec.release?.promoted ?? settledOn(app);
    spec.release = { policy, ...(promoted !== undefined && { promoted }) };
  }
  return { ...app, spec };
}

/**
 * The application, with a release promoted to it.
 *
 * @param app
 * @param release
 * @returns a copy
 */
export function withPromoted(app: WebApplication, release: Release): WebApplication {
  return { ...app, spec: { ...app.spec, release: { policy: "promote", promoted: release } } };
}
