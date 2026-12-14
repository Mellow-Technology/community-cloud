/**
 * @file
 * Cirrus's Domain: a namespace saying a domain is its own, and Cirrus
 * saying whether it has proved it.
 *
 * The shapes follow operators/cirrus/src/domains/mod.rs. Only what
 * Meteorologist reads or writes is here.
 */
import type { Condition, ObjectMeta } from "../kube/types";

export const DOMAIN_PLURAL = "domains";

// On a Namespace: domains it holds on its owner's say-so, with commas
// between. DOMAINS_ANNOTATION in operators/cirrus/src/domains/mod.rs.
export const DOMAINS_ANNOTATION = "network.community-cloud.technology/domains";

/**
 * A Domain.
 *
 * - status.verified: the one thing here that grants anything, and only
 *   Cirrus writes it
 * - status.record, status.value: the TXT record that proves it
 */
export interface Domain {
  apiVersion?: string;
  kind?: string;
  metadata: ObjectMeta;
  spec: { domain: string };
  status?: {
    record?: string;
    value?: string;
    verified?: boolean;
    verifiedDomain?: string;
    verifiedAt?: string;
    lastSeen?: string;
    lastChecked?: string;
    conditions?: Condition[];
  };
}

/**
 * What a namespace may serve, as Cirrus reports it in the namespace's
 * capabilities.
 *
 * - ownership: "enforce" when a hostname outside `held` isn't served,
 *   "report" when it is and the application says so, "off" when
 *   nothing is checked
 * - held: each domain, how the namespace came by it ("verified" by a
 *   TXT record, "granted" by the Namespace's annotation, "dns" for a
 *   DnsProvider's), and the parts of it that aren't the namespace's
 */
export interface DomainsReport {
  ownership: "enforce" | "report" | "off";
  held: Array<{ domain: string; source: "verified" | "granted" | "dns"; except?: string[] }>;
}
