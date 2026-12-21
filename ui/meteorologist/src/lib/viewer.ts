/**
 * @file
 * How the settings drawer describes who requests are made as.
 *
 * Someone signed in is acting as themselves, with the groups Authentik
 * says they're in, and can sign out. In the development modes there's
 * no person: requests are made as a kubeconfig's user or against a
 * pretend cluster, and saying "signed in as fixtures" beside a sign
 * out button that does nothing would mislead.
 *
 * Kept apart from the component so it can be tested without a
 * browser.
 */
import type { Viewer } from "./kube";

/**
 * Who the drawer says requests are made as.
 */
export interface SignedInAs {
  // What the section about them is called
  heading: string;
  // Shown beside the avatar, which takes its initial from it
  name: string;
  // What that means for what they see
  note: string;
  // Sorted, so the list reads the same on every page
  groups: string[];
  canSignOut: boolean;
}

/**
 * @param viewer
 * @returns
 */
export function signedInAs(viewer: Viewer): SignedInAs {
  if (viewer.mode === "user") {
    return {
      heading: "Signed in as",
      name: viewer.username,
      note:
        viewer.groups.length > 0
          ? "Everything here is done with your own permissions, which come from you and these groups."
          : "Everything here is done with your own permissions.",
      groups: [...viewer.groups].sort((a, b) => a.localeCompare(b)),
      canSignOut: true,
    };
  }
  return {
    heading: "Acting as",
    name: viewer.username,
    note:
      viewer.mode === "fixtures"
        ? "A pretend cluster held in memory, with no one signed in."
        : "The user in METEOROLOGIST_KUBECONFIG, not a signed-in person.",
    groups: [],
    canSignOut: false,
  };
}
