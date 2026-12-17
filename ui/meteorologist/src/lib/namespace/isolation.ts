/**
 * @file
 * Whether a namespace is closed to the others on the network, in words
 * a person can act on.
 *
 * Two things say it, and they can disagree. The label on the Namespace
 * is what an admin asked for; the report in its capabilities is what
 * Cirrus has done about it (operators/cirrus/src/isolation.rs), a few
 * moments later. Showing either alone misleads: the label calls a
 * namespace closed when Cilium refused its policy, and the report
 * calls one open for the seconds after it was closed. So both are read,
 * and where they differ it's said to be on its way.
 *
 * The case that matters most is a namespace meant to be closed that
 * isn't, since whoever asked for it believes its databases are out of
 * the neighbours' reach. That's the only one shown as a failure.
 *
 * Which namespaces are trusted is shown and not changed here: trusting
 * one lets its pods into every closed namespace at once, which is too
 * much for a switch on a page about one of them.
 */
import type { Capabilities } from "../mcp/capabilities";
import type { ServiceOffering } from "../offerings/types";
import type { Namespace } from "../kube/types";
import { ISOLATION_LABEL } from "./settings";
import { isSystemNamespace } from "./system";

// The other labels Cirrus reads, as isolation.rs spells them
export const PLATFORM_LABEL = "community-cloud.technology/platform";
export const TRUSTED_LABEL = "network.community-cloud.technology/trusted";

// Who's let in to every closed namespace by name unless the cluster
// says otherwise (CIRRUS_TRUSTED_NAMESPACES): Prometheus's, and those
// in operators/cirrus/src/settings.rs. A cluster that changed the list
// isn't known here, so it's only ever given as what's usual.
export const USUALLY_TRUSTED = ["community-cloud", "cnpg-system", "rabbitmq-system", "tailscale"] as const;

// How Cirrus says the policy is written and Cilium hasn't answered.
// It reports that as failed. A Cirrus before 0.20 says it of every
// namespace just closed, and looks again only three minutes later.
export const NOT_TAKEN_YET = "Cilium hasn't taken it yet";

export type IsolationReport = NonNullable<Capabilities["isolation"]>;

/**
 * What to show for a namespace.
 *
 * - state: "platform" is one of the cluster's own, never closed this
 *   way; "unknown" is one Cirrus hasn't reported on
 * - label, message: the state in a word or two, and what it means
 * - closed: what the switch shows, which is what was asked for
 * - switchable: whether the label would change anything
 * - settling: whether Cirrus is still acting on a change
 */
export interface Isolation {
  state: "closed" | "closing" | "open" | "opening" | "failed" | "unknown" | "platform";
  tone: "success" | "warning" | "danger" | "neutral";
  label: string;
  message: string;
  closed: boolean;
  switchable: boolean;
  settling: boolean;
}

/**
 * Whether a namespace is closed, and why not when it isn't.
 *
 * @param namespace
 * @param report Cirrus's, when it has made one
 * @returns
 */
export function isolationOf(namespace: Pick<Namespace, "metadata">, report: IsolationReport | undefined): Isolation {
  const asked = namespace.metadata.labels?.[ISOLATION_LABEL];
  const wanted = asked === "on";
  const settled = { switchable: true, settling: false };

  const platform = namespace.metadata.labels?.[PLATFORM_LABEL] === "true";
  if (platform || (isSystemNamespace(namespace) && asked === undefined && (report?.state ?? "open") === "open")) {
    return {
      state: "platform",
      tone: "neutral",
      label: "Cluster's own",
      message: "One of the cluster's own namespaces, which have network policies of their own where they need them.",
      closed: false,
      switchable: false,
      settling: false,
    };
  }

  if (report === undefined) {
    return {
      ...settled,
      state: "unknown",
      tone: "neutral",
      label: "Not reported",
      message: wanted
        ? "It's labelled to be closed, and Cirrus hasn't said whether it is."
        : "Cirrus hasn't said whether other namespaces can reach this one. Unless it's labelled to be closed, they usually can.",
      closed: wanted,
    };
  }

  const closing: Isolation = {
    state: "closing",
    tone: "warning",
    label: "Closing",
    message: "Cirrus is closing it. Until that's done, other namespaces can still reach it.",
    closed: true,
    switchable: true,
    settling: true,
  };

  if (report.state === "failed") {
    if (asked !== "off" && report.reason?.includes(NOT_TAKEN_YET)) {
      return {
        ...closing,
        message:
          "Its policy is in place, and Cirrus is waiting to see that Cilium has taken it. That can take a few minutes to show here.",
      };
    }
    return {
      ...settled,
      state: "failed",
      tone: "danger",
      label: asked === "off" ? "Couldn't be opened" : "Not closed",
      message: `${
        asked === "off"
          ? "It's meant to be open, and may still be refusing other namespaces."
          : "It's meant to be closed, and other namespaces may be able to reach it."
      } ${report.reason ?? "Cirrus didn't say why."}`,
      closed: asked !== "off",
    };
  }

  if (report.state === "closed") {
    if (asked === "off") {
      return {
        state: "opening",
        tone: "warning",
        label: "Opening",
        message: "Cirrus is opening it to the other namespaces.",
        closed: false,
        switchable: true,
        settling: true,
      };
    }
    return {
      ...settled,
      state: "closed",
      tone: "success",
      label: "Closed",
      message: "Pods in other namespaces can't connect to anything here unless it's been shared with them.",
      closed: true,
    };
  }

  // Open for a reason that isn't the label: the cluster closes none,
  // has no Cilium to do it with, or counts this one as its own. The
  // label would change nothing.
  if (report.reason !== undefined && !report.reason.includes(ISOLATION_LABEL)) {
    return {
      state: "open",
      tone: wanted ? "warning" : "neutral",
      label: "Open",
      message: report.reason,
      closed: false,
      switchable: false,
      settling: false,
    };
  }
  if (wanted) return closing;
  return asked === "off"
    ? {
        ...settled,
        state: "open",
        tone: "neutral",
        label: "Open on purpose",
        message: "An admin left it open, so any pod in the cluster can connect to what's here.",
        closed: false,
      }
    : {
        ...settled,
        state: "open",
        tone: "warning",
        label: "Open",
        message:
          "Nobody has said whether it should be closed, so any pod in the cluster can connect to what's here, its databases included.",
        closed: false,
      };
}

/**
 * The namespaces labelled as trusted, which are let in to every closed
 * one.
 *
 * @param namespaces those the person can see
 * @returns
 */
export function trustedNamespaces(namespaces: Array<Pick<Namespace, "metadata">>): string[] {
  return namespaces
    .filter(({ metadata }) => metadata.labels?.[TRUSTED_LABEL] === "true")
    .map(({ metadata }) => metadata.name)
    .sort();
}

/**
 * The namespaces a namespace's offerings are shared with, and what each
 * may reach. They stay let in when it's closed, on the offering's port.
 *
 * @param offerings the namespace's own
 * @returns
 */
export function sharedWith(offerings: ServiceOffering[]): Array<{ namespace: string; offerings: string[] }> {
  const shared = new Map<string, Set<string>>();
  for (const offering of offerings) {
    for (const each of offering.spec.shareWith ?? []) {
      // As Cirrus reads them: trimmed, and never the namespace itself
      const namespace = each.trim();
      if (namespace === "" || namespace === offering.metadata.namespace) continue;
      shared.set(namespace, (shared.get(namespace) ?? new Set()).add(offering.spec.title));
    }
  }
  return [...shared]
    .map(([namespace, titles]) => ({ namespace, offerings: [...titles].sort() }))
    .sort((a, b) => a.namespace.localeCompare(b.namespace));
}
