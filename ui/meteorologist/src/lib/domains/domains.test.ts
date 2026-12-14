import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  annotatedDomains,
  covers,
  domainProblem,
  domainState,
  hostnameWarning,
  normalise,
  resourceName,
} from "./domains";
import { DOMAINS_ANNOTATION, type Domain, type DomainsReport } from "./types";

const report = (ownership: DomainsReport["ownership"], held: DomainsReport["held"]): DomainsReport => ({
  ownership,
  held,
});

const domain = (status: Domain["status"]): Domain => ({
  metadata: { name: "acme.example", namespace: "team" },
  spec: { domain: "acme.example" },
  status,
});

describe("a domain", () => {
  test("is compared without case, a final dot or a wildcard", () => {
    expect(normalise(" Acme.Example. ")).toBe("acme.example");
    expect(normalise("*.acme.example")).toBe("acme.example");
  });

  test("needs two parts and DNS's characters", () => {
    expect(domainProblem("acme.example")).toBeUndefined();
    expect(domainProblem("shop.acme.example")).toBeUndefined();
    expect(domainProblem("")).toBe("Which domain?");
    expect(domainProblem("com")).toContain("two parts");
    expect(domainProblem("https://acme.example")).toContain("without https://");
    expect(domainProblem("acme.example/shop")).toContain("without https://");
    expect(domainProblem("acme..example")).toContain("isn't a domain name");
    expect(domainProblem("-acme.example")).toContain("isn't a domain name");
  });

  test("is kept under its own name", () => {
    expect(resourceName("Acme.Example.")).toBe("acme.example");
    expect(resourceName("_dmarc.acme.example")).toBe("-dmarc.acme.example");
    expect(resourceName(`${"a".repeat(62)}.example`).length).toBeLessThanOrEqual(63);
    expect(resourceName(`${"a".repeat(62)}.example`)).not.toMatch(/[.-]$/);
  });

  test("is named by the annotation Cirrus reads", () => {
    const cirrus = readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src/domains/mod.rs"), "utf8");
    expect(cirrus).toContain(`pub const DOMAINS_ANNOTATION: &str = "${DOMAINS_ANNOTATION}";`);
    expect(annotatedDomains("acme.example, Shop.Example\n*.wild.example,")).toEqual([
      "acme.example",
      "shop.example",
      "wild.example",
    ]);
    expect(annotatedDomains(undefined)).toEqual([]);
  });
});

describe("a hostname", () => {
  const held = report("enforce", [
    { domain: "acme.example", source: "verified", except: ["blog.acme.example"] },
    { domain: "shop.example", source: "granted" },
  ]);

  test("is the namespace's under a domain it holds", () => {
    expect(covers(held, "acme.example")).toBe(true);
    expect(covers(held, "Www.Acme.Example.")).toBe(true);
    expect(covers(held, "*.shop.example")).toBe(true);
    // Not one that only ends the same way
    expect(covers(held, "notacme.example")).toBe(false);
    expect(covers(held, "acme.example.evil.test")).toBe(false);
  });

  test("isn't under a part someone else holds", () => {
    expect(covers(held, "blog.acme.example")).toBe(false);
    expect(covers(held, "www.blog.acme.example")).toBe(false);
  });

  test("is warned about according to what the cluster does with it", () => {
    expect(hostnameWarning(held, "www.acme.example")).toBeUndefined();
    expect(hostnameWarning(held, "bank.example")).toContain("won't be served");
    expect(hostnameWarning(report("report", []), "bank.example")).toContain("served for now");
    expect(hostnameWarning(report("off", []), "bank.example")).toBeUndefined();
    // A Cirrus that doesn't say, and a row not filled in yet
    expect(hostnameWarning(undefined, "bank.example")).toBeUndefined();
    expect(hostnameWarning(held, "  ")).toBeUndefined();
  });
});

describe("a Domain's state", () => {
  const condition = (status: "True" | "False", reason: string, message = "") => [
    { type: "Verified", status, reason, message },
  ];

  test("waits for Cirrus, then for the record", () => {
    expect(domainState(domain(undefined)).label).toBe("Waiting for Cirrus");
    const pending = domainState(
      domain({ verified: false, conditions: condition("False", "Pending", "To prove acme.example…") }),
    );
    expect(pending).toMatchObject({ state: "pending", tone: "neutral", label: "Waiting for the record" });
    expect(pending.message).toContain("To prove");
  });

  test("is verified, and says when its record has gone", () => {
    expect(domainState(domain({ verified: true, conditions: condition("True", "Verified") })).state).toBe("verified");
    const missing = domainState(
      domain({ verified: true, conditions: condition("True", "RecordMissing", "stays until…") }),
    );
    expect(missing).toMatchObject({ state: "missing", tone: "warning" });
  });

  test("says when it lapsed or was never a domain", () => {
    expect(domainState(domain({ verified: false, conditions: condition("False", "Lapsed") }))).toMatchObject({
      label: "Lapsed",
      tone: "danger",
    });
    expect(domainState(domain({ verified: false, conditions: condition("False", "Invalid") })).state).toBe("invalid");
  });
});
