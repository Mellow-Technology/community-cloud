/**
 * @file
 * An Organization and an OrganizationPlan as their forms edit them, and
 * back.
 *
 * Cirrus reports a mistake in either on the resource's status, a moment
 * after it's saved. What can be told from the form alone is said here
 * first, by the same rules (operators/cirrus/src/organizations).
 *
 * Turning a form back into a resource starts from the resource as it
 * is, so what the form doesn't show is kept.
 */
import { GROUP, VERSION } from "../webapp/types";
import { QUANTITY, parseQuantity } from "../quantity";
import type { ContainerDefaults, Limits, Organization, OrganizationPlan, Role } from "./types";

export interface LimitsForm {
  cpu: string;
  memory: string;
  storage: string;
  nvidiaGpu: string;
  amdGpu: string;
}

export interface OrganizationForm {
  name: string;
  title: string;
  // Blank is no plan
  plan: string;
  limits: LimitsForm;
  namespaces: string[];
  members: { email: string; role: Role }[];
}

export interface PlanForm {
  name: string;
  title: string;
  limits: LimitsForm;
  defaults: Required<ContainerDefaults>;
}

export type OrganizationFormErrors = Partial<
  Record<"name" | "plan" | `limits.${keyof LimitsForm}` | `namespaces.${number}` | `members.${number}`, string>
>;
export type PlanFormErrors = Partial<
  Record<"name" | `limits.${keyof LimitsForm}` | `defaults.${keyof ContainerDefaults}`, string>
>;

const NO_LIMITS: LimitsForm = { cpu: "", memory: "", storage: "", nvidiaGpu: "", amdGpu: "" };
const NO_DEFAULTS: Required<ContainerDefaults> = { cpuRequest: "", cpuLimit: "", memoryRequest: "", memoryLimit: "" };

// What Cirrus gives a container when the plan doesn't say
// (pool.rs), shown where nothing is typed
export const DEFAULTS_WHEN_BLANK = { cpuRequest: "100m", memoryRequest: "128Mi", memoryLimit: "512Mi" };

// Names that already mean something to the cluster, which Cirrus
// refuses an organization (organizations/mod.rs). It refuses others by
// how the cluster is set up, and says so on the organization
export const RESERVED_PREFIXES = ["kube-", "cc-", "cirrus-"];

// A DNS label: a Namespace's name, and a label's value
const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const MAX_NAME = 63;

// The longest an address can be in an email's envelope
const MAX_EMAIL = 254;

// The largest a Kubernetes int32 field holds; a u32 in Cirrus, but
// nobody has this many
const MAX_GPUS = 2 ** 31 - 1;

const NAME_PROBLEM =
  "Name it with lower-case letters, digits and hyphens, starting and ending with a letter or digit, 63 at most.";

/**
 * @returns
 */
export function emptyOrganizationForm(): OrganizationForm {
  return { name: "", title: "", plan: "", limits: NO_LIMITS, namespaces: [], members: [] };
}

/**
 * @returns
 */
export function emptyPlanForm(): PlanForm {
  return { name: "", title: "", limits: NO_LIMITS, defaults: NO_DEFAULTS };
}

/**
 * @param limits
 * @returns
 */
function toLimitsForm(limits: Limits = {}): LimitsForm {
  return {
    cpu: limits.cpu ?? "",
    memory: limits.memory ?? "",
    storage: limits.storage ?? "",
    nvidiaGpu: limits.nvidiaGpu?.toString() ?? "",
    amdGpu: limits.amdGpu?.toString() ?? "",
  };
}

/**
 * The limits that were typed. A blank one is left out, so it's the
 * plan's, or on a plan, no limit.
 *
 * @param form
 * @returns nothing, when none were
 */
function fromLimitsForm(form: LimitsForm): Limits | undefined {
  const limits: Limits = {};
  for (const key of ["cpu", "memory", "storage"] as const) {
    if (form[key].trim() !== "") limits[key] = form[key].trim();
  }
  for (const key of ["nvidiaGpu", "amdGpu"] as const) {
    if (form[key].trim() !== "") limits[key] = Number(form[key].trim());
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

/**
 * @param organization
 * @returns
 */
export function toOrganizationForm({ metadata, spec }: Organization): OrganizationForm {
  return {
    name: metadata.name,
    title: spec.title ?? "",
    plan: spec.plan ?? "",
    limits: toLimitsForm(spec.limits),
    namespaces: [...(spec.namespaces ?? [])],
    members: (spec.members ?? []).map(({ email, role }) => ({ email, role })),
  };
}

/**
 * @param plan
 * @returns
 */
export function toPlanForm({ metadata, spec }: OrganizationPlan): PlanForm {
  return {
    name: metadata.name,
    title: spec.title ?? "",
    limits: toLimitsForm(spec.limits),
    defaults: { ...NO_DEFAULTS, ...spec.containerDefaults },
  };
}

/**
 * An object's fields that have something in them, or nothing when none
 * do, since an empty one left in a spec reads as if it meant something.
 *
 * @param fields
 * @returns
 */
function filled<T extends object>(fields: T): T {
  return Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) => value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0),
    ),
  ) as T;
}

/**
 * The Organization the form describes. Rows left blank are dropped.
 *
 * @param form already checked with validateOrganizationForm
 * @param existing the one it edits
 * @returns
 */
export function fromOrganizationForm(form: OrganizationForm, existing?: Organization): Organization {
  return {
    apiVersion: `${GROUP}/${VERSION}`,
    kind: "Organization",
    metadata: existing ? { ...existing.metadata } : { name: form.name.trim() },
    spec: filled({
      ...existing?.spec,
      title: form.title.trim(),
      plan: form.plan,
      limits: fromLimitsForm(form.limits),
      namespaces: form.namespaces.map((name) => name.trim()).filter((name) => name !== ""),
      members: form.members
        .map(({ email, role }) => ({ email: email.trim(), role }))
        .filter(({ email }) => email !== ""),
    }),
  };
}

/**
 * The OrganizationPlan the form describes.
 *
 * @param form already checked with validatePlanForm
 * @param existing the one it edits
 * @returns
 */
export function fromPlanForm(form: PlanForm, existing?: OrganizationPlan): OrganizationPlan {
  const defaults = filled(
    Object.fromEntries(Object.entries(form.defaults).map(([key, value]) => [key, value.trim()])) as ContainerDefaults,
  );
  return {
    apiVersion: `${GROUP}/${VERSION}`,
    kind: "OrganizationPlan",
    metadata: existing ? { ...existing.metadata } : { name: form.name.trim() },
    spec: filled({
      ...existing?.spec,
      title: form.title.trim(),
      limits: fromLimitsForm(form.limits) ?? {},
      containerDefaults: Object.keys(defaults).length > 0 ? defaults : undefined,
    }),
  };
}

/**
 * @param name
 * @returns
 */
function isLabel(name: string): boolean {
  return name.length <= MAX_NAME && LABEL.test(name);
}

/**
 * What's wrong with the limits, by field.
 *
 * @param limits
 * @returns
 */
function limitProblems(limits: LimitsForm): Partial<Record<`limits.${keyof LimitsForm}`, string>> {
  const errors: Partial<Record<`limits.${keyof LimitsForm}`, string>> = {};
  const unreadable = (value: string) => value.trim() !== "" && !QUANTITY.test(value.trim());
  if (unreadable(limits.cpu)) errors["limits.cpu"] = "CPUs, such as 4 or 500m.";
  if (unreadable(limits.memory)) errors["limits.memory"] = "A size, such as 8Gi.";
  if (unreadable(limits.storage)) errors["limits.storage"] = "A size, such as 50Gi.";
  for (const key of ["nvidiaGpu", "amdGpu"] as const) {
    const value = limits[key].trim();
    if (value !== "" && (!/^\d+$/.test(value) || Number(value) > MAX_GPUS)) {
      errors[`limits.${key}`] = "A whole number of GPUs.";
    }
  }
  return errors;
}

/**
 * What's wrong with an organization's form, by field. Empty when
 * nothing is.
 *
 * @param form
 * @returns
 */
export function validateOrganizationForm(form: OrganizationForm): OrganizationFormErrors {
  const errors: OrganizationFormErrors = {};
  if (!isLabel(form.name.trim())) {
    errors.name = NAME_PROBLEM;
  }
  if (form.plan === "" && fromLimitsForm(form.limits) === undefined) {
    errors.plan = "Choose a plan, or set limits of its own: one with neither isn't given anything.";
  }
  Object.assign(errors, limitProblems(form.limits));

  const namespaces = form.namespaces.map((name) => name.trim());
  namespaces.forEach((name, index) => {
    if (name === "") return;
    if (!isLabel(name)) {
      errors[`namespaces.${index}`] = NAME_PROBLEM;
    } else if (name === "default" || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      errors[`namespaces.${index}`] =
        `${name} is a name the cluster keeps for itself, as it does any starting with ${RESERVED_PREFIXES.join(", ")}.`;
    } else if (namespaces.indexOf(name) !== index) {
      errors[`namespaces.${index}`] = `${name} is listed already.`;
    }
  });

  // An address is one person, whatever its capitals
  const emails = form.members.map(({ email }) => email.trim().toLowerCase());
  emails.forEach((email, index) => {
    if (email === "") return;
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > MAX_EMAIL) {
      errors[`members.${index}`] = "An email address, such as ana@example.com.";
    } else if (emails.indexOf(email) !== index) {
      errors[`members.${index}`] = `${email} is listed already, and can only have one role.`;
    }
  });
  return errors;
}

/**
 * What's wrong with a plan's form, by field. Empty when nothing is.
 *
 * @param form
 * @returns
 */
export function validatePlanForm(form: PlanForm): PlanFormErrors {
  const errors: PlanFormErrors = {};
  if (!isLabel(form.name.trim())) {
    errors.name = NAME_PROBLEM;
  }
  Object.assign(errors, limitProblems(form.limits));
  for (const [request, limit, example] of [
    ["cpuRequest", "cpuLimit", "CPUs, such as 1 or 100m."],
    ["memoryRequest", "memoryLimit", "A size, such as 256Mi."],
  ] as const) {
    for (const key of [request, limit]) {
      const value = form.defaults[key].trim();
      if (value !== "" && !QUANTITY.test(value)) errors[`defaults.${key}`] = example;
    }
    // Including what Cirrus fills in: a request typed over the default
    // limit is refused as much as one typed over a typed limit
    const given = (key: keyof ContainerDefaults) =>
      form.defaults[key].trim() || (DEFAULTS_WHEN_BLANK as ContainerDefaults)[key];
    const low = parseQuantity(given(request));
    const high = parseQuantity(given(limit));
    if (low !== undefined && high !== undefined && low > high && !errors[`defaults.${request}`]) {
      errors[`defaults.${request}`] = `More than the limit, which is ${given(limit)}.`;
    }
  }
  return errors;
}
