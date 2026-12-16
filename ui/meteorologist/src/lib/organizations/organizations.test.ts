import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULTS_WHEN_BLANK,
  RESERVED_PREFIXES,
  emptyOrganizationForm,
  emptyPlanForm,
  fromOrganizationForm,
  fromPlanForm,
  toOrganizationForm,
  validateOrganizationForm,
  validatePlanForm,
  type OrganizationForm,
} from "./form";
import { limitUse, organizationHealth } from "./present";
import { MEMBER_STATES, NAMESPACE_STATES, ORGANIZATION_LABEL, ROLES, type Organization } from "./types";

const form = (patch: Partial<OrganizationForm> = {}): OrganizationForm => ({
  ...emptyOrganizationForm(),
  name: "acme",
  plan: "small",
  ...patch,
});

const organization = (patch: Partial<Organization> = {}): Organization => ({
  metadata: { name: "acme", generation: 2, finalizers: ["x"] },
  spec: { plan: "small" },
  ...patch,
});

describe("what Cirrus and Meteorologist both say", () => {
  const read = (file: string) =>
    readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src/organizations", file), "utf8");
  const cirrus = read("mod.rs");
  // An enum's variants, less the comments on them
  const variants = (name: string) =>
    cirrus
      .split(`pub enum ${name} {`)[1]!
      .split("\n}")[0]!
      .split("\n")
      .map((line) => line.trim().replace(",", ""))
      .filter((line) => /^[A-Z]\w+$/.test(line));

  test("the roles and states are Cirrus's", () => {
    expect(variants("Role").map((role) => role.toLowerCase())).toEqual([...ROLES]);
    expect(variants("MemberState").toSorted()).toEqual([...MEMBER_STATES].toSorted());
    expect(variants("NamespaceState").toSorted()).toEqual([...NAMESPACE_STATES].toSorted());
  });

  test("so are the label, the names it keeps, and what it fills in", () => {
    expect(cirrus).toContain(`ORGANIZATION_LABEL: &str = "${ORGANIZATION_LABEL}"`);
    expect(cirrus).toContain(`= [${RESERVED_PREFIXES.map((prefix) => `"${prefix}"`).join(", ")}];`);
    const pool = read("pool.rs");
    expect(pool).toContain(`const CPU_REQUEST: &str = "${DEFAULTS_WHEN_BLANK.cpuRequest}"`);
    expect(pool).toContain(`const MEMORY_REQUEST: &str = "${DEFAULTS_WHEN_BLANK.memoryRequest}"`);
    expect(pool).toContain(`const MEMORY_LIMIT: &str = "${DEFAULTS_WHEN_BLANK.memoryLimit}"`);
  });
});

describe("an organization's form", () => {
  test("leaves out what's blank, so it's the plan's", () => {
    const made = fromOrganizationForm(
      form({
        limits: { ...emptyOrganizationForm().limits, storage: " 100Gi ", nvidiaGpu: "0" },
        namespaces: ["acme", " "],
        members: [
          { email: " ana@acme.example ", role: "owner" },
          { email: "", role: "member" },
        ],
      }),
    );
    expect(made.spec).toEqual({
      plan: "small",
      limits: { storage: "100Gi", nvidiaGpu: 0 },
      namespaces: ["acme"],
      members: [{ email: "ana@acme.example", role: "owner" }],
    });
  });

  test("clears what was emptied, and keeps the finalizer", () => {
    const existing = organization({ spec: { title: "Acme", plan: "small", namespaces: ["acme"] } });
    const saved = fromOrganizationForm({ ...toOrganizationForm(existing), title: "", namespaces: [] }, existing);
    expect(saved.spec).toEqual({ plan: "small" });
    expect(saved.metadata.finalizers).toEqual(["x"]);
  });

  test("needs a plan or limits of its own, never neither", () => {
    expect(validateOrganizationForm(form())).toEqual({});
    expect(validateOrganizationForm(form({ plan: "" })).plan).toBeDefined();
    const own = { ...emptyOrganizationForm().limits, cpu: "2" };
    expect(validateOrganizationForm(form({ plan: "", limits: own }))).toEqual({});
  });

  test("refuses the cluster's namespaces, and one listed twice", () => {
    const errors = validateOrganizationForm(form({ namespaces: ["acme", "cc-office", "default", "acme", "Acme", ""] }));
    expect(Object.keys(errors)).toEqual(["namespaces.1", "namespaces.2", "namespaces.3", "namespaces.4"]);
  });

  test("refuses someone listed twice, whatever the capitals", () => {
    const members = ["ana@acme.example", "Ana@Acme.example", "ana", ""].map((email) => ({
      email,
      role: "member" as const,
    }));
    expect(Object.keys(validateOrganizationForm(form({ members })))).toEqual(["members.1", "members.2"]);
  });

  test("refuses limits Kubernetes couldn't read", () => {
    const limits = { cpu: "four", memory: "8 Gi", storage: "50Gi", nvidiaGpu: "1.5", amdGpu: "2" };
    expect(Object.keys(validateOrganizationForm(form({ limits })))).toEqual([
      "limits.cpu",
      "limits.memory",
      "limits.nvidiaGpu",
    ]);
  });
});

describe("a plan's form", () => {
  test("always has limits, even with none set, since Cirrus requires them", () => {
    expect(fromPlanForm({ ...emptyPlanForm(), name: "open" }).spec).toEqual({ limits: {} });
  });

  test("refuses a container reserving more than its limit, the one filled in included", () => {
    const plan = { ...emptyPlanForm(), name: "small" };
    expect(validatePlanForm(plan)).toEqual({});
    const over = { ...plan, defaults: { ...plan.defaults, memoryRequest: "1Gi" } };
    expect(validatePlanForm(over)["defaults.memoryRequest"]).toContain("512Mi");
    expect(validatePlanForm({ ...over, defaults: { ...over.defaults, memoryLimit: "2Gi" } })).toEqual({});
  });
});

describe("how an organization is doing", () => {
  const ready = { type: "Ready", status: "True" as const };

  test("waits until Cirrus has seen the latest change", () => {
    expect(organizationHealth(organization()).state).toBe("Waiting");
    expect(organizationHealth(organization({ status: { observedGeneration: 1, conditions: [ready] } })).state).toBe(
      "Waiting",
    );
    expect(organizationHealth(organization({ status: { observedGeneration: 2, conditions: [ready] } })).state).toBe(
      "Ready",
    );
  });

  test("being over its limits is a problem, though Cirrus says Ready", () => {
    const over = { type: "WithinLimits", status: "False" as const, message: "requests.cpu is 5 of 4" };
    const health = organizationHealth(organization({ status: { observedGeneration: 2, conditions: [ready, over] } }));
    expect(health).toMatchObject({ state: "Problem", message: "requests.cpu is 5 of 4" });
  });

  test("shows use against each limit, and no GPUs unless there are some", () => {
    const use = limitUse(
      organization({
        status: {
          limits: { "requests.cpu": "4", "limits.memory": "8Gi", "requests.nvidia.com/gpu": "0" },
          used: { "requests.cpu": "1250m", "limits.memory": "2Gi" },
        },
      }),
    );
    expect(use.map(({ label, used, limit, fraction }) => [label, used, limit, fraction])).toEqual([
      ["CPU", "1.25", "4", 0.3125],
      ["Memory", "2 GiB", "8 GiB", 0.25],
    ]);
  });
});
