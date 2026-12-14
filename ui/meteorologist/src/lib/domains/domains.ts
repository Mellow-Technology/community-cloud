/**
 * @file
 * A namespace's domains: what it holds, what it's still proving, and
 * whether a hostname is under one.
 *
 * Cirrus decides which hostnames an application is given
 * (operators/cirrus/src/domains/ownership.rs), and this never
 * overrules it. What's here is for saying so sooner: in the form,
 * while the hostname can still be changed or the domain proved,
 * rather than in a condition some minutes after saving.
 *
 * `covers` follows the same rule Cirrus does, as far as one
 * namespace's own report lets it: a hostname is the namespace's when
 * it's under a domain it holds and not under a part of it someone
 * else holds, which the report lists as `except`. It can't know that
 * another application already serves the name, so a hostname this
 * passes may still be refused.
 */
import type { Domain, DomainsReport } from "./types";

// DNS's limit on a whole name
const MAX_DOMAIN_LENGTH = 253;

// Kubernetes's limit on a name
const MAX_NAME_LENGTH = 63;

/**
 * A domain as it's compared: lower case, no dot at the end, and no
 * "*." in front. As `normalise` in Cirrus.
 *
 * @param domain
 * @returns
 */
export function normalise(domain: string): string {
  const lowered = domain.trim().replace(/\.+$/, "").toLowerCase();
  return lowered.startsWith("*.") ? lowered.slice(2) : lowered;
}

/**
 * What's wrong with a domain as something to hold, if anything.
 *
 * @param domain
 * @returns
 */
export function domainProblem(domain: string): string | undefined {
  const name = normalise(domain);
  if (name === "") {
    return "Which domain?";
  }
  if (/^[a-z]+:\/\//.test(name) || name.includes("/")) {
    return "Only the domain, such as acme.example, without https:// or a path.";
  }
  const labels = name.split(".");
  if (labels.length < 2) {
    return "A domain has at least two parts, as acme.example has.";
  }
  if (name.length > MAX_DOMAIN_LENGTH || !labels.every((label) => /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/.test(label))) {
    return "That isn't a domain name: each part is letters, digits and hyphens, with dots between.";
  }
  return undefined;
}

/**
 * The name a Domain is kept under: the domain itself, with what a
 * Kubernetes name can't have replaced.
 *
 * @param domain
 * @returns
 */
export function resourceName(domain: string): string {
  return normalise(domain)
    .replace(/[^a-z0-9.-]/g, "-")
    .slice(0, MAX_NAME_LENGTH)
    .replace(/[.-]+$/, "");
}

/**
 * Whether a name is a domain or under it.
 *
 * @param name
 * @param domain
 * @returns
 */
export function within(name: string, domain: string): boolean {
  return domain !== "" && (name === domain || name.endsWith(`.${domain}`));
}

/**
 * Whether the namespace holds a hostname, by its own report.
 *
 * @param report
 * @param hostname
 * @returns
 */
export function covers(report: DomainsReport, hostname: string): boolean {
  const name = normalise(hostname);
  return report.held.some(
    (held) => within(name, held.domain) && !(held.except ?? []).some((excepted) => within(name, excepted)),
  );
}

/**
 * What to say beside a hostname the namespace doesn't hold, or nothing
 * when it does, or when hostnames aren't checked on this cluster.
 *
 * @param report missing from a Cirrus before domains were held, when
 *   nothing is said
 * @param hostname
 * @returns
 */
export function hostnameWarning(report: DomainsReport | undefined, hostname: string): string | undefined {
  const name = hostname.trim();
  if (report === undefined || report.ownership === "off" || name === "" || covers(report, name)) {
    return undefined;
  }
  return report.ownership === "enforce"
    ? `${name} isn't under a domain this namespace holds, so it won't be served. Prove the domain on the namespace's DNS tab first.`
    : `${name} isn't under a domain this namespace holds. It's served for now; proving the domain on the namespace's DNS tab keeps it that way.`;
}

/**
 * How a Domain stands, for a status dot and a sentence.
 *
 * - verified: the namespace holds it
 * - missing: held, but its record has gone and the grace period is
 *   running
 * - pending: not proved yet
 * - invalid: not a domain Cirrus can check
 */
export interface DomainState {
  state: "verified" | "missing" | "pending" | "invalid";
  tone: "success" | "warning" | "danger" | "neutral";
  label: string;
  message: string;
}

/**
 * @param domain
 * @returns
 */
export function domainState(domain: Domain): DomainState {
  const condition = domain.status?.conditions?.find((each) => each.type === "Verified");
  const message = condition?.message ?? "";
  if (condition?.reason === "Invalid") {
    return { state: "invalid", tone: "danger", label: "Not a domain", message };
  }
  if (domain.status?.verified === true) {
    return condition?.reason === "RecordMissing"
      ? { state: "missing", tone: "warning", label: "Record missing", message }
      : { state: "verified", tone: "success", label: "Verified", message };
  }
  if (condition?.reason === "Lapsed") {
    return { state: "pending", tone: "danger", label: "Lapsed", message };
  }
  return {
    state: "pending",
    tone: "neutral",
    label: condition === undefined ? "Waiting for Cirrus" : "Waiting for the record",
    message,
  };
}

/**
 * The domains a Namespace's annotation gives it.
 *
 * @param annotation
 * @returns
 */
export function annotatedDomains(annotation: string | undefined): string[] {
  return (annotation ?? "")
    .split(/[,\s]+/)
    .map(normalise)
    .filter((domain) => domain !== "");
}
