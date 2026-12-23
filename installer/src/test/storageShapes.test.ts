/**
 * @file
 * The lvmd configurations a cluster's storage shapes produce.
 *
 * The property that matters is the one the TopoLVM chart insists on
 * and never checks: the nodeSelectors have to be non-overlapping, or
 * two lvmd DaemonSets land on one node and fight over a single socket.
 * Everything else here is about not offering a node a volume group it
 * hasn't got, which is the thing that crashes it, and about not taking
 * lvmd away from a node nothing has labelled yet, which takes its
 * volumes with it.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

import CloudConfig from "../util/CloudConfig.ts";
import { renderInstallerFile } from "../util/template.ts";
import {
  CLASSES_LABEL,
  buildShape,
  isUsableShape,
  readShape,
} from "../util/storage.ts";
import { REPO_ROOT, loadFixtureConfig } from "./helpers.ts";

const VALUES_FILE = "embed://storage/TopoLVM/TopoLVM.values.yaml";
const VALUES_SOURCE = join(REPO_ROOT, "k8s", "storage", "TopoLVM", "TopoLVM.values.yaml");

let config: CloudConfig;

before(async () => {
  config = await loadFixtureConfig();
});

/**
 * Every lvmd configuration the chart would be given, for a cluster
 * whose nodes have these shapes.
 *
 * @param shapes node name to shape
 * @returns the base configuration first, then the additional ones
 */
function render(shapes: Record<string, string>): any[] {
  const values = parse(renderInstallerFile(config, VALUES_FILE, { storageShapes: shapes }));
  const { lvmd } = values;

  return [
    { nodeSelector: lvmd.nodeSelector, affinity: lvmd.affinity, deviceClasses: lvmd.deviceClasses },
    ...(lvmd.additionalConfigs ?? []),
  ];
}

// What marks a storage node, which every configuration selects on
const STORAGE_LABELS = { "node-role.kubernetes.io/storage-local": "storage-local" };

/**
 * Whether a configuration's lvmd would be scheduled onto a node with
 * these labels, as the scheduler decides it: every nodeSelector label
 * present, and, where there's an affinity, at least one of its terms
 * matching in full.
 *
 * @param entry a configuration from render()
 * @param labels the node's labels
 * @returns
 */
function lands(entry: any, labels: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(entry.nodeSelector ?? {})) {
    if (labels[key] !== value) {
      return false;
    }
  }

  const terms =
    entry.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms;

  if (terms === undefined) {
    return true;
  }

  return terms.some((term: any) =>
    term.matchExpressions.every((expression: any) => {
      const value = labels[expression.key];

      switch (expression.operator) {
        case "In":
          return value !== undefined && expression.values.includes(value);
        case "DoesNotExist":
          return value === undefined;
        default:
          throw new Error(`an operator this test doesn't know: ${expression.operator}`);
      }
    }),
  );
}

/**
 * A storage node's labels, with its shape when it has been given one.
 *
 * @param shape
 * @returns
 */
function nodeLabels(shape?: string): Record<string, string> {
  return shape === undefined ? { ...STORAGE_LABELS } : { ...STORAGE_LABELS, [CLASSES_LABEL]: shape };
}

/**
 * The classes a configuration offers, sorted.
 *
 * @param entry
 * @returns
 */
function offered(entry: any): string[] {
  return entry.deviceClasses.map((one: any) => String(one.name)).sort();
}

/**
 * The device classes the values file declares.
 */
function catalogue(): string[] {
  return render({})[0]!.deviceClasses.map((entry: any) => String(entry.name));
}

describe("a cluster nothing has looked at yet", () => {
  it("gets one lvmd offering every class", () => {
    const configurations = render({});

    assert.equal(configurations.length, 1);
    assert.equal(configurations[0]!.deviceClasses.length, catalogue().length);
  });

  it("selects every storage node", () => {
    // Which is the behaviour from before any of this existed, and what
    // a first install does
    assert.equal(render({})[0]!.nodeSelector[CLASSES_LABEL], undefined);
    assert.deepEqual(render({})[0]!.affinity, {});
    assert.ok(lands(render({})[0], nodeLabels()));
  });
});

describe("a cluster of identical machines", () => {
  it("needs no extra configurations", () => {
    const complete = buildShape(catalogue());
    const configurations = render({ a: complete, b: complete, c: complete });

    assert.equal(configurations.length, 1);
  });
});

describe("a cluster of unlike machines", () => {
  const shapes: Record<string, string> = {
    a: "hdd.ssd.ssd-cache.ssd-sata",
    b: "hdd.ssd",
    c: "hdd.ssd",
    d: "ssd-sata",
    e: "hdd",
  };

  it("gets one lvmd per distinct shape, not per node", () => {
    assert.equal(render(shapes).length, new Set(Object.values(shapes)).size);
  });

  it("gives no two configurations the same selection", () => {
    const selectors = render(shapes).map((entry) =>
      JSON.stringify([entry.nodeSelector, entry.affinity]),
    );

    assert.equal(
      new Set(selectors).size,
      selectors.length,
      "the chart requires non-overlapping selectors and does not check",
    );
  });

  it("serves every node with exactly one configuration, offering only what the node has", () => {
    for (const [node, shape] of Object.entries(shapes)) {
      const matching = render(shapes).filter((entry) => lands(entry, nodeLabels(shape)));

      assert.equal(matching.length, 1, `node ${node} matched ${matching.length}`);
      assert.deepEqual(offered(matching[0]), readShape(shape).sort(), `node ${node}`);
    }
  });

  it("puts no lvmd on a node that isn't a storage node", () => {
    for (const entry of render(shapes)) {
      assert.equal(lands(entry, {}), false);
      assert.equal(lands(entry, { [CLASSES_LABEL]: "hdd.ssd" }), false);
    }
  });

  it("gives each configuration at most one default class", () => {
    for (const entry of render(shapes)) {
      const defaults = entry.deviceClasses.filter((one: any) => one.default === true);

      // None is fine: every StorageClass in k8s/ names the device class
      // it wants, so nothing relies on there being a default
      assert.ok(defaults.length <= 1, `${entry.nodeSelector[CLASSES_LABEL]}`);
    }
  });

  it("names no volume group outside the catalogue", () => {
    const groups = new Set(
      render({})[0]!.deviceClasses.map((entry: any) => String(entry["volume-group"])),
    );

    for (const entry of render(shapes)) {
      for (const one of entry.deviceClasses) {
        assert.ok(groups.has(String(one["volume-group"])), String(one["volume-group"]));
      }
    }
  });
});

describe("a cluster where only some nodes have been labelled", () => {
  // What adding one unlike machine to a cluster installed before the
  // labels existed looks like: the new node is labelled by the bundles
  // run against it, and the rest are still waiting for theirs
  const shapes: Record<string, string> = { new: "hdd.ssd" };

  it("keeps a node with no label on the lvmd that offers every class", () => {
    const matching = render(shapes).filter((entry) => lands(entry, nodeLabels()));

    assert.equal(matching.length, 1, "exactly one lvmd, or the node loses its volumes or fights over a socket");
    assert.deepEqual(offered(matching[0]), catalogue().sort());
  });

  it("still gives the labelled node only what it has", () => {
    const matching = render(shapes).filter((entry) => lands(entry, nodeLabels("hdd.ssd")));

    assert.equal(matching.length, 1);
    assert.deepEqual(offered(matching[0]), ["hdd", "ssd"]);
  });

  it("does the same when the labelled node is one with every class", () => {
    const complete = buildShape(catalogue());
    const configurations = render({ new: complete });

    assert.equal(configurations.length, 1);
    assert.ok(lands(configurations[0], nodeLabels()));
    assert.ok(lands(configurations[0], nodeLabels(complete)));
  });
});

describe("a shape as a label value", () => {
  it("fits in the sixty-three characters Kubernetes allows", () => {
    assert.ok(isUsableShape(buildShape(catalogue())));
  });

  it("round trips", () => {
    const complete = buildShape(catalogue());
    assert.equal(buildShape(readShape(complete)), complete);
  });

  it("doesn't depend on the order the classes were found in", () => {
    assert.equal(buildShape(["hdd", "ssd"]), buildShape(["ssd", "hdd"]));
  });
});

describe("the values file", () => {
  it("points at the upstream code this works around", () => {
    const source = readFileSync(VALUES_SOURCE, "utf8");

    assert.ok(source.includes("cmd/lvmd/app/root.go"), "the check that is fatal");
    assert.ok(source.includes("vgservice.go"), "the runtime that already tolerates it");
  });
});

describe("storage classes", () => {
  // Every device class that can hold volumes has a class asking for it
  // by name, which is what a WebApplication's volume types map onto.
  it("has one for each device class but the unimplemented cache", () => {
    const dir = join(REPO_ROOT, "k8s", "storage", "StorageClass");
    const named = readdirSync(dir).map((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      return text.match(/topolvm\.io\/device-class:\s*(\S+)/)?.[1];
    });
    assert.deepEqual(named.toSorted(), ["hdd", "ssd", "ssd-sata"]);
  });
});
