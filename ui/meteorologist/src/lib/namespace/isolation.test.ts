import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ServiceOffering } from "../offerings/types";
import { summarise } from "./callerSummary";
import {
  NOT_TAKEN_YET,
  PLATFORM_LABEL,
  TRUSTED_LABEL,
  USUALLY_TRUSTED,
  isolationOf,
  sharedWith,
  trustedNamespaces,
  type IsolationReport,
} from "./isolation";
import { ISOLATION_LABEL } from "./settings";

const namespace = (label?: string, name = "shop", labels: Record<string, string> = {}) => ({
  metadata: { name, labels: { ...labels, ...(label === undefined ? {} : { [ISOLATION_LABEL]: label }) } },
});

// What Cirrus says of one that's open for its label, or the lack of it
const UNLABELLED: IsolationReport = {
  state: "open",
  reason: `The namespace isn't labelled ${ISOLATION_LABEL}="on", so any pod in the cluster can reach it.`,
};
const LEFT_OPEN: IsolationReport = {
  state: "open",
  reason: `The namespace is labelled ${ISOLATION_LABEL}="off", so any pod in the cluster can reach it.`,
};

describe("whether a namespace is closed", () => {
  test("is what was asked for, once Cirrus says it's done", () => {
    expect(isolationOf(namespace("on"), { state: "closed" })).toMatchObject({ state: "closed", closed: true });
    expect(isolationOf(namespace("off"), LEFT_OPEN)).toMatchObject({ state: "open", tone: "neutral", closed: false });
  });

  test("is a warning when nobody has said", () => {
    expect(isolationOf(namespace(), UNLABELLED)).toMatchObject({ state: "open", tone: "warning", switchable: true });
    // Any other value is as good as none, to Cirrus too
    expect(isolationOf(namespace("true"), UNLABELLED)).toMatchObject({ state: "open", tone: "warning" });
  });

  test("is on its way while the report is older than the label", () => {
    expect(isolationOf(namespace("on"), UNLABELLED)).toMatchObject({ state: "closing", settling: true, closed: true });
    expect(isolationOf(namespace("on"), LEFT_OPEN)).toMatchObject({ state: "closing" });
    expect(isolationOf(namespace("off"), { state: "closed" })).toMatchObject({ state: "opening", closed: false });
  });

  test("isn't a failure while Cilium is still taking the policy", () => {
    const report: IsolationReport = { state: "failed", reason: `Its policy is written, and ${NOT_TAKEN_YET}.` };
    const shown = isolationOf(namespace("on"), report);
    expect(shown).toMatchObject({ state: "closing", tone: "warning" });
    // Its policy is written, so it isn't said to be open still
    expect(shown.message).not.toContain("can still reach it");
  });

  test("is a failure, with the reason, when it was meant to be and isn't", () => {
    const failed = isolationOf(namespace("on"), { state: "failed", reason: "Cilium refused it: bad selector" });
    expect(failed).toMatchObject({ state: "failed", tone: "danger", label: "Not closed", closed: true });
    expect(failed.message).toContain("Cilium refused it: bad selector");
    expect(isolationOf(namespace("off"), { state: "failed", reason: "no" })).toMatchObject({
      label: "Couldn't be opened",
      closed: false,
    });
  });

  test("offers no switch where the label changes nothing, and says why", () => {
    const reason = "Namespaces aren't closed to each other on this cluster (CIRRUS_NAMESPACE_POLICIES is false).";
    for (const label of ["on", "off", undefined]) {
      expect(isolationOf(namespace(label), { state: "open", reason })).toMatchObject({
        state: "open",
        message: reason,
        closed: false,
        switchable: false,
        settling: false,
      });
    }
  });

  test("is closed with no label on a cluster that closes them all", () => {
    expect(isolationOf(namespace(), { state: "closed" })).toMatchObject({ state: "closed", closed: true });
  });

  test("isn't known without a report", () => {
    expect(isolationOf(namespace("on"), undefined)).toMatchObject({ state: "unknown", closed: true });
    expect(isolationOf(namespace(), undefined)).toMatchObject({ state: "unknown", closed: false });
  });

  test("isn't a question for the cluster's own", () => {
    expect(isolationOf(namespace(undefined, "kube-system"), undefined)).toMatchObject({ state: "platform" });
    expect(isolationOf(namespace("on", "shop", { [PLATFORM_LABEL]: "true" }), LEFT_OPEN)).toMatchObject({
      state: "platform",
      switchable: false,
    });
    // One someone did close is shown for what it is
    expect(isolationOf(namespace("on", "nvidia-device-plugin"), { state: "closed" })).toMatchObject({
      state: "closed",
    });
  });
});

describe("who is still let in", () => {
  test("is who's trusted, and who an offering is shared with", () => {
    expect(
      trustedNamespaces([
        namespace(undefined, "velero", { [TRUSTED_LABEL]: "true" }),
        namespace(undefined, "shop", { [TRUSTED_LABEL]: "false" }),
        namespace(),
      ]),
    ).toEqual(["velero"]);
    const offering = (title: string, shareWith?: string[]): ServiceOffering => ({
      metadata: { name: title, namespace: "shop" },
      spec: { title, service: { name: title }, shareWith },
    });
    expect(
      sharedWith([offering("Orders", ["web", " admin "]), offering("Stock", ["web", "shop"]), offering("Own")]),
    ).toEqual([
      { namespace: "admin", offerings: ["Orders"] },
      { namespace: "web", offerings: ["Orders", "Stock"] },
    ]);
  });

  test("comes out of the flows, worst first, without the nodes and the Gateway", () => {
    const letIn = { allowed: new Set(["community-cloud"]), shared: new Set(["web"]) };
    expect(
      summarise(
        [
          { source: { namespace: "community-cloud" } },
          { source: { namespace: "web", workloads: [{ name: "front" }] } },
          { source: { namespace: "blog", workloads: [{ name: "worker" }] } },
          { source: { namespace: "blog", workloads: [{ name: "api" }] } },
          { source: { namespace: "blog", workloads: [{ name: "api" }] } },
          { source: { labels: ["reserved:host"] } },
          { source: { labels: ["reserved:ingress"] } },
          { source: { labels: ["reserved:kube-apiserver", "reserved:world"] } },
          {},
        ],
        letIn,
      ),
    ).toEqual([
      { namespace: "blog", workloads: ["api", "worker"], standing: "refused" },
      { namespace: "web", workloads: ["front"], standing: "shared" },
      { namespace: "community-cloud", workloads: [], standing: "allowed" },
    ]);
    expect(summarise([{ source: { labels: ["reserved:world-ipv4"] } }], letIn)).toEqual([
      { workloads: [], standing: "refused" },
    ]);
  });
});

test("the labels, states and words are Cirrus's", () => {
  const read = (file: string) =>
    readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src", file), "utf8");
  const isolation = read("isolation.rs");
  expect(isolation).toContain(`pub const ISOLATION_LABEL: &str = "${ISOLATION_LABEL}";`);
  expect(isolation).toContain('pub const ISOLATION_OFF: &str = "off";');
  expect(isolation).toContain(`pub const PLATFORM_LABEL: &str = "${PLATFORM_LABEL}";`);
  expect(isolation).toContain(`pub const TRUSTED_LABEL: &str = "${TRUSTED_LABEL}";`);
  expect(isolation).toContain(NOT_TAKEN_YET);
  // The reasons that are about the label name it, which is how they're
  // told from the ones a label can't change
  expect(isolation).toContain("The namespace is labelled {ISOLATION_LABEL}=");
  expect(isolation).toContain("The namespace isn't labelled {ISOLATION_LABEL}=");
  const [prometheus, ...operators] = USUALLY_TRUSTED;
  const settings = read("settings.rs");
  expect(settings).toContain(`[${operators.map((each) => `"${each}"`).join(", ")}];`);
  expect(settings).toContain(`std::iter::once("${prometheus}")`);
});
