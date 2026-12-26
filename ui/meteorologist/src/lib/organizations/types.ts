/**
 * @file
 * Cirrus's Organization and OrganizationPlan
 * (community-cloud.technology/v1alpha1), as far as Meteorologist reads
 * and writes them. operators/cirrus/src/organizations/mod.rs defines
 * them, and form.test.ts checks the two agree.
 *
 * Both are cluster-scoped, and nothing a tenant is given reaches
 * either, so only cluster admins have a use for what's here.
 */
import type { Condition, ObjectMeta } from "../kube/types";

export const ORGANIZATION_PLURAL = "organizations";
export const PLAN_PLURAL = "organizationplans";

// On a Namespace: whose it is
export const ORGANIZATION_LABEL = "community-cloud.technology/organization";

export const ROLES = ["owner", "admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];

/**
 * The most an organization may use, over all its namespaces together.
 * CPU, memory or storage left out has no limit; GPUs left out are none.
 */
export interface Limits {
  cpu?: string;
  memory?: string;
  storage?: string;
  nvidiaGpu?: number;
  amdGpu?: number;
}

export interface ContainerDefaults {
  cpuRequest?: string;
  cpuLimit?: string;
  memoryRequest?: string;
  memoryLimit?: string;
}

export interface OrganizationPlan {
  apiVersion?: string;
  kind?: string;
  metadata: ObjectMeta;
  spec: { title?: string; limits: Limits; containerDefaults?: ContainerDefaults };
}

export interface OrganizationMember {
  email: string;
  role: Role;
}

export interface OrganizationSpec {
  title?: string;
  plan?: string;
  limits?: Limits;
  namespaces?: string[];
  members?: OrganizationMember[];
}

export const MEMBER_STATES = ["Joined", "Invited", "Lapsed", "Gone", "Refused", "Unsent"] as const;
export type MemberState = (typeof MEMBER_STATES)[number];

export const NAMESPACE_STATES = ["Ready", "Refused", "Terminating", "Detached"] as const;
export type NamespaceState = (typeof NAMESPACE_STATES)[number];

export interface OrganizationStatus {
  observedGeneration?: number;
  conditions?: Condition[];
  // As a ResourceQuota names them: "requests.cpu"
  limits?: Record<string, string>;
  used?: Record<string, string>;
  namespaces?: { name: string; state: NamespaceState; message?: string }[];
  groups?: { role: string; group: string }[];
  members?: { email: string; role: Role; state: MemberState; invitedUntil?: string; message?: string }[];
  // Where its agents are kept (./agents.ts), once Cirrus has made it
  agentsNamespace?: string;
}

export interface Organization {
  apiVersion?: string;
  kind?: string;
  metadata: ObjectMeta;
  spec: OrganizationSpec;
  status?: OrganizationStatus;
}
