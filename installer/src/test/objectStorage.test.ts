/**
 * @file
 * The shape of the cluster's SeaweedFS, from "storage.objectStorage".
 *
 * More copies only help if they're on different machines, so these
 * check the copies become SeaweedFS's replication setting, the volume
 * servers are kept a node apart, and a shape the nodes can't hold is
 * refused before an install waits on it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAllDocuments } from "yaml";

import {
  buildObjectStorageValues,
  findHomeProblems,
  findObjectStorageWarnings,
  getObjectStorageHome,
  getObjectStorageShape,
  replicationFor,
} from "../util/objectStorage.ts";
import { renderInstallerFile } from "../util/template.ts";
import { checkConfiguration, findConfigurationWarnings } from "../runners/preflight.ts";
import { configFrom } from "./helpers.ts";

const MANIFEST = "embed://storage/SeaweedFS/SeaweedFS.yaml";

/**
 * The Seaweed resource a configuration renders.
 *
 * @param raw
 * @returns
 */
function seaweedFor(raw: any): any {
  return parseAllDocuments(renderInstallerFile(configFrom(raw), MANIFEST))
    .map((document) => document.toJS())
    .find((document) => document?.kind === "Seaweed");
}

/**
 * A node with the given roles.
 *
 * @param name
 * @param roles
 * @returns
 */
function node(name: string, roles: string[]) {
  return { name, address: `${name}.test`, username: "someone", type: name === "one" ? "server" : "agent", roles };
}

const STORAGE_NODES = ["one", "two", "three"].map((name) => node(name, ["worker", "storage-local"]));

describe("the shape of SeaweedFS", () => {
  it("is one of everything, and one copy, unless asked otherwise", () => {
    const seaweed = seaweedFor({ values: { domain: { storage: "s3.example.test" } } });
    assert.equal(seaweed.spec.master.replicas, 1);
    assert.equal(seaweed.spec.volume.replicas, 1);
    assert.equal(seaweed.spec.master.defaultReplication, "000");
  });

  it("keeps the copies asked for, on other servers", () => {
    const seaweed = seaweedFor({
      storage: { objectStorage: { masters: 3, volumeServers: 3, copies: 2 } },
      values: { domain: { storage: "s3.example.test" } },
    });
    assert.equal(seaweed.spec.master.replicas, 3);
    assert.equal(seaweed.spec.volume.replicas, 3);
    assert.equal(seaweed.spec.master.defaultReplication, "001");
    assert.equal(replicationFor(3), "002");
  });

  it("keeps volume servers a node apart, always", () => {
    const [term] = seaweedFor({ values: { domain: { storage: "s3.example.test" } } }).spec.volume.affinity.podAntiAffinity
      .requiredDuringSchedulingIgnoredDuringExecution;
    assert.equal(term.topologyKey, "kubernetes.io/hostname");
    assert.equal(term.labelSelector.matchLabels["app.kubernetes.io/component"], "volume");
  });

  it("refuses more copies than servers, and an even number of masters", () => {
    assert.throws(() => getObjectStorageShape({ storage: { objectStorage: { volumeServers: 1, copies: 2 } } }), /copies/);
    assert.throws(() => getObjectStorageShape({ storage: { objectStorage: { masters: 2 } } }), /odd/);
    assert.throws(() => getObjectStorageShape({ storage: { objectStorage: { volumeServers: 0 } } }), /above zero/);
  });

  it("is refused by preflight when the storage nodes can't hold it", () => {
    const problems = (objectStorage: any) =>
      checkConfiguration(configFrom({ k3s: { token: "t" }, nodes: STORAGE_NODES, storage: { objectStorage } })).map(
        (problem) => problem.what,
      );

    assert.deepEqual(problems({ masters: 3, volumeServers: 3, copies: 2 }).filter((what) => what.includes("objectStorage")), []);
    assert.ok(problems({ volumeServers: 4 }).some((what) => what.includes("3 storage-local node(s)")));
    assert.ok(problems({ masters: 2 }).some((what) => what.includes("odd")));
  });
});

/**
 * A storage node in a region.
 *
 * @param name
 * @param region
 * @returns
 */
function at(name: string, region: string) {
  return { ...node(name, ["worker", "storage-local"]), region, zone: `${region}-1` };
}

// Three storage nodes in Bangkok and one in Germany, as Prime has
const SITES = [at("one", "sea"), at("two", "sea"), at("three", "sea"), at("four", "eur")];
const DOMAIN = { domain: { storage: "s3.example.test" } };

describe("SeaweedFS at a home site", () => {
  it("leaves a cluster without a home as it always was", () => {
    const seaweed = seaweedFor({ nodes: SITES, storage: { objectStorage: { masters: 3, volumeServers: 3, copies: 2 } }, values: DOMAIN });
    assert.equal(seaweed.spec.volumeTopology, undefined);
    assert.equal(seaweed.spec.volume.replicas, 3);
    assert.equal(seaweed.spec.master.nodeSelector, undefined);
    assert.ok(seaweed.spec.master.affinity.podAntiAffinity.preferredDuringSchedulingIgnoredDuringExecution);
    assert.equal(seaweed.spec.filer.extraArgs, undefined);
    assert.equal(seaweed.spec.s3.nodeSelector, undefined);
  });

  it("runs the volume servers as an SSD group at home, told where they are", () => {
    const seaweed = seaweedFor({
      nodes: SITES,
      storage: { objectStorage: { home: "sea", masters: 3, volumeServers: 3, copies: 2 }, allocations: { objectStorageGb: 80 } },
      values: DOMAIN,
    });
    assert.equal(seaweed.spec.volume.replicas, 0, "the flat StatefulSet serves nothing new");
    assert.deepEqual(Object.keys(seaweed.spec.volumeTopology), ["ssd"]);
    const ssd = seaweed.spec.volumeTopology.ssd;
    assert.equal(ssd.replicas, 3);
    assert.equal(ssd.dataCenter, "sea");
    assert.equal(ssd.rack, "sea");
    assert.equal(ssd.storageClassName, "cc-local-ssd-fast");
    assert.deepEqual(ssd.nodeSelector, { "topology.kubernetes.io/region": "sea" });
    assert.deepEqual(ssd.extraArgs, ["-disk=ssd"]);
    assert.equal(ssd.requests.storage, "80Gi");
    const [term] = ssd.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution;
    assert.deepEqual(term.labelSelector.matchLabels, { "app.kubernetes.io/component": "volume", "seaweedfs/topology": "ssd" });
    assert.equal(seaweed.spec.master.defaultReplication, "001");
  });

  it("keeps the masters, the filer and S3 at home, the masters a node apart", () => {
    const seaweed = seaweedFor({ nodes: SITES, storage: { objectStorage: { home: "sea", masters: 3, volumeServers: 3, copies: 2 } }, values: DOMAIN });
    const home = { "topology.kubernetes.io/region": "sea", "node-role.kubernetes.io/storage-local": "storage-local" };
    assert.deepEqual(seaweed.spec.master.nodeSelector, home);
    assert.equal(
      seaweed.spec.master.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0].topologyKey,
      "kubernetes.io/hostname",
    );
    assert.deepEqual(seaweed.spec.filer.nodeSelector, home);
    assert.deepEqual(seaweed.spec.filer.extraArgs, ["-disk=ssd", "-dataCenter=sea", "-rack=sea"], "no HDD tier, so SSD is the default");
    assert.deepEqual(seaweed.spec.s3.nodeSelector, home);
    assert.equal(
      seaweed.spec.s3.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].podAffinityTerm.labelSelector
        .matchLabels["app.kubernetes.io/component"],
      "filer",
    );
  });

  it("adds an HDD group on spinning disks, in SeaweedFS's default disk type", () => {
    const seaweed = seaweedFor({
      nodes: SITES,
      storage: { objectStorage: { home: "sea", volumeServers: 3, copies: 2, hdd: { volumeServers: 1, sizeGb: 500 } } },
      values: DOMAIN,
    });
    const hdd = seaweed.spec.volumeTopology.hdd;
    assert.equal(hdd.replicas, 1);
    assert.equal(hdd.storageClassName, "cc-local-hdd");
    assert.equal(hdd.extraArgs, undefined, "untagged, so it's SeaweedFS's \"hdd\"");
    assert.equal(hdd.requests.storage, "500Gi");
    assert.equal(hdd.dataCenter, "sea");
  });

  it("makes HDD the default where there's an HDD tier, and says what a hot bucket asks for", () => {
    const raw = { nodes: SITES, storage: { objectStorage: { home: "sea", volumeServers: 3, copies: 2, hdd: { volumeServers: 1, copies: 1 } } }, values: DOMAIN };
    const values: any = buildObjectStorageValues(raw);
    assert.equal(values["objectStorageHome"].defaultDisk, "hdd");
    assert.equal(values["objectStorageHome"].hddReplication, "000");
    assert.equal(values["objectStorageHome"].ssdReplication, "001");

    const seaweed = seaweedFor(raw);
    assert.deepEqual(seaweed.spec.filer.extraArgs, ["-dataCenter=sea", "-rack=sea"], "SeaweedFS's own default: the HDD group");
    assert.equal(seaweed.spec.master.defaultReplication, "000", "the HDD tier's copies");

    const ssdOnly: any = buildObjectStorageValues({ nodes: SITES, storage: { objectStorage: { home: "sea", volumeServers: 3, copies: 2 } } });
    assert.equal(ssdOnly["objectStorageHome"].defaultDisk, "ssd");
    assert.equal(buildObjectStorageValues({})["objectStorageHome"], false);
  });

  it("finds the home of a cluster in one region by itself, for an HDD tier", () => {
    const oneSite = [at("one", "sea"), at("two", "sea")];
    assert.equal(getObjectStorageHome({ nodes: oneSite, storage: { objectStorage: { hdd: {} } } }), "sea");
    assert.equal(getObjectStorageHome({ nodes: oneSite, storage: { objectStorage: {} } }), undefined, "no tier, no home: the old layout");
    assert.throws(() => getObjectStorageHome({ nodes: SITES, storage: { objectStorage: { hdd: {} } } }), /set "storage.objectStorage.home"/);
  });

  it("refuses an HDD tier that can't keep its copies, and a blank home", () => {
    assert.throws(() => getObjectStorageShape({ storage: { objectStorage: { hdd: { volumeServers: 1, copies: 2 } } } }), /hdd.copies/);
    assert.throws(() => getObjectStorageShape({ storage: { objectStorage: { hdd: { volumeServers: 0 } } } }), /above zero/);
    assert.throws(() => getObjectStorageShape({ storage: { objectStorage: { home: " " } } }), /home/);
  });

  it("is refused by preflight when home can't hold it", () => {
    const shape = (objectStorage: any) => ({ nodes: SITES, storage: { objectStorage } });
    assert.deepEqual(findHomeProblems(shape({ home: "sea", masters: 3, volumeServers: 3, copies: 2 })), []);
    assert.match(findHomeProblems(shape({ home: "nam" }))[0] ?? "", /no storage-local node is in it.*sea, eur/);
    assert.match(findHomeProblems(shape({ home: "eur", masters: 3 }))[0] ?? "", /masters" is 3, and "eur" has 1/);
    assert.match(findHomeProblems(shape({ home: "sea", hdd: { volumeServers: 4 } }))[0] ?? "", /hdd.volumeServers/);

    const problems = checkConfiguration(configFrom({ k3s: { token: "t" }, ...shape({ home: "eur", volumeServers: 2 }) })).map((p) => p.what);
    assert.ok(problems.some((what) => what.includes(`"eur" has 1`)));
  });

  it("warns of copies that stop writes when one server is down, and storage spread without a home", () => {
    const warnings = (objectStorage: any, nodes: any[] = SITES) => findObjectStorageWarnings({ nodes, storage: { objectStorage } });
    assert.ok(warnings({ volumeServers: 2, copies: 2, home: "sea" }).some((w) => w.includes("writes stop")));
    assert.deepEqual(warnings({ volumeServers: 3, copies: 2, home: "sea" }), []);
    assert.deepEqual(warnings({ volumeServers: 1, copies: 1 }, [at("one", "sea")]), [], "one node, one copy: fine");
    assert.ok(warnings({ volumeServers: 3, copies: 2 }).some((w) => w.includes("isn't set")));
    assert.ok(warnings({ home: "sea", hdd: { volumeServers: 2, copies: 2 } }).some((w) => w.includes("hdd.copies")));

    const fromPreflight = findConfigurationWarnings(configFrom({ nodes: SITES, storage: { objectStorage: { volumeServers: 3, copies: 2 } } }));
    assert.ok(fromPreflight.some((w) => w.includes("home")));
  });

  it("renders as it did for a single node with nothing said", () => {
    const seaweed = seaweedFor({ nodes: [node("one", ["worker", "storage-local"])], values: DOMAIN });
    assert.equal(seaweed.spec.volume.replicas, 1);
    assert.equal(seaweed.spec.volumeTopology, undefined);
    assert.equal(seaweed.spec.master.defaultReplication, "000");
  });
});
