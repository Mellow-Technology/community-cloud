/**
 * @file
 * The cluster's DNS: CoreDNS in every zone, each answering its own.
 *
 * It takes several things in different files agreeing, and missing any
 * one fails quietly, with lookups still answered but from another
 * region: the replicas and their spread, the Service's
 * trafficDistribution, and Cilium's setting to follow it. Each is held
 * here. So is the order that keeps a running cluster's DNS up while
 * K3s's CoreDNS is disabled, and the shell that does it, run for real
 * against a stand-in kubectl.
 *
 * That Cilium keeps a lookup in its zone with both settings, and
 * doesn't with either alone, and that K3s deletes its CoreDNS when
 * it's disabled unless its marks are taken off first, were tried on a
 * three-node K3s 1.36 with Cilium 1.20, not here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, parseAllDocuments } from "yaml";

import { ClusterDnsCommands, NodeNamesCommands, ReleaseK3sCoreDnsCommands } from "../cli/commands/ClusterDns.ts";
import { K3sCommands } from "../cli/commands/K3s.ts";
import { ADD_NODE_PIPELINE } from "../runners/addNode.ts";
import { INSTALL_PIPELINE } from "../runners/install.ts";
import { UNINSTALL_PIPELINE } from "../runners/uninstall.ts";
import { K3S_OBJECTS, getClusterDnsValues, getDnsZones } from "../util/clusterDns.ts";
import { renderInstallerFile } from "../util/template.ts";
import { configFrom } from "./helpers.ts";

const SERVER = { name: "node-a", address: "node-a", type: "server", region: "sea", zone: "sea-th-1" };
const SAME_ZONE = { name: "node-b", address: "node-b", type: "agent", region: "sea", zone: "sea-th-1" };
const EUROPE = { name: "node-c", address: "node-c", type: "agent", region: "eur", zone: "eur-de-1" };
const AMERICA = { name: "node-d", address: "node-d", type: "agent", region: "nam", zone: "nam-us-1" };
const BUILDER = { name: "node-e", address: "node-e", type: "agent", region: "aus", zone: "aus-au-1", roles: ["build"] };

const THREE_ZONES = { k3s: { token: "t" }, nodes: [SERVER, SAME_ZONE, EUROPE, AMERICA] };
const NO_ZONES = { k3s: { token: "t" }, nodes: [{ name: "node-a", address: "node-a", type: "server" }] };

/**
 * The CoreDNS manifest as a configuration renders it, by kind.
 *
 * @param raw
 * @returns
 */
function manifest(raw: Record<string, unknown>): any {
  const rendered = renderInstallerFile(configFrom(raw), "embed://networking/coredns/CoreDNS.yaml");
  const byKind: Record<string, any> = {};

  for (const document of parseAllDocuments(rendered)) {
    const object = document.toJS();
    byKind[object.kind] = object;
  }

  return byKind;
}

/**
 * Run a command's shell with a stand-in kubectl first on the PATH.
 *
 * @param shell
 * @param kubectl the stand-in, as a shell script's body
 * @returns what it exited with and printed, and every kubectl call
 */
function runWith(shell: string, kubectl: string): { status: number | null; stdout: string; stderr: string; calls: string[] } {
  const bin = mkdtempSync(join(tmpdir(), "cluster-dns-"));

  try {
    const log = join(bin, "calls");
    const path = join(bin, "kubectl");
    writeFileSync(log, "");
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\n${kubectl}\n`);
    chmodSync(path, 0o755);

    const run = spawnSync("/bin/sh", ["-c", shell], {
      env: { PATH: `${bin}:/usr/bin:/bin`, cc_kubectl: path },
      encoding: "utf8",
    });

    return {
      status: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
      calls: readFileSync(log, "utf8").split("\n").filter((line) => line !== ""),
    };
  }
  finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

/**
 * A command's shell, as one script.
 *
 * @param spec
 * @param raw
 * @returns
 */
function shellOf(spec: any, raw: Record<string, unknown> = THREE_ZONES): string {
  const built = typeof spec.command === "function" ? spec.command(configFrom(raw), {}) : spec.command;
  return Array.isArray(built) ? built.join("\n") : built;
}

describe("how many CoreDNS pods, and where", () => {
  it("counts each zone once", () => {
    assert.deepEqual(getDnsZones(configFrom(THREE_ZONES)), ["eur-de-1", "nam-us-1", "sea-th-1"]);
  });

  it("leaves out a zone whose only node is kept for builds", () => {
    const config = configFrom({ k3s: { token: "t" }, nodes: [SERVER, BUILDER] });
    assert.deepEqual(getDnsZones(config), ["sea-th-1"]);
  });

  it("asks for a replica a zone, held to one each", () => {
    const values = getClusterDnsValues(configFrom(THREE_ZONES));

    assert.equal(values.dnsReplicas, 3);
    assert.equal(values.dnsZoneSpread, "DoNotSchedule");

    // Each zone is full, so a new pod waits for an old one to go
    assert.equal(values.dnsMaxSurge, 0);
    assert.equal(values.dnsMaxUnavailable, 1);
  });

  it("asks for one where the nodes have no zones, and doesn't require a label they lack", () => {
    const values = getClusterDnsValues(configFrom(NO_ZONES));

    assert.equal(values.dnsReplicas, 1);
    assert.equal(values.dnsZoneSpread, "ScheduleAnyway");

    // The only pod isn't taken away before its replacement is up
    assert.equal(values.dnsMaxSurge, 1);
    assert.equal(values.dnsMaxUnavailable, 0);
  });

  it("takes the address and domain K3s was told, in either spelling", () => {
    const told = (extraServerArgs: string[]) =>
      getClusterDnsValues(configFrom({ k3s: { token: "t", extraServerArgs }, nodes: [SERVER] }));

    assert.equal(told([]).clusterDnsAddress, "10.43.0.10");
    assert.equal(told([]).clusterDomain, "cluster.local");
    assert.equal(told(["--cluster-dns=10.96.0.10"]).clusterDnsAddress, "10.96.0.10");
    assert.equal(told(["--cluster-domain example.internal"]).clusterDomain, "example.internal");
  });

  it("lets the configuration's values say otherwise", () => {
    const objects = manifest({ ...THREE_ZONES, values: { dnsReplicas: 5, dnsTrafficDistribution: "PreferClose" } });

    assert.equal(objects.Deployment.spec.replicas, 5);
    assert.equal(objects.Service.spec.trafficDistribution, "PreferClose");
  });
});

describe("the CoreDNS manifest", () => {
  const objects = manifest(THREE_ZONES);
  const pod = objects.Deployment.spec.template.spec;

  it("keeps K3s's names, so it takes over what K3s made", () => {
    // What ClusterDns.ts releases from K3s is exactly what this
    // replaces. One that didn't match would be left behind, or made
    // beside the old one.
    const made = Object.values(objects).map((object: any) => `${object.kind.toLowerCase()} ${object.metadata.name}`);
    const released = K3S_OBJECTS.map((object) => object.slice(-2).join(" "));

    assert.deepEqual(made.toSorted(), released.toSorted());
    assert.deepEqual(objects.Deployment.spec.selector.matchLabels, { "k8s-app": "kube-dns" });
    assert.deepEqual(objects.Service.spec.selector, { "k8s-app": "kube-dns" });
  });

  it("is on the address the kubelet gives pods", () => {
    assert.equal(objects.Service.spec.clusterIP, "10.43.0.10");
    assert.equal(objects.Service.metadata.namespace, "kube-system");
  });

  it("has a replica for each zone, and holds them one to a zone", () => {
    assert.equal(objects.Deployment.spec.replicas, 3);

    const zone = pod.topologySpreadConstraints.find((rule: any) => rule.topologyKey === "topology.kubernetes.io/zone");
    assert.equal(zone.whenUnsatisfiable, "DoNotSchedule");
    assert.equal(zone.maxSkew, 1);
    assert.deepEqual(zone.labelSelector.matchLabels, { "k8s-app": "kube-dns" });
  });

  it("only prefers zones where the nodes have none", () => {
    const zone = manifest(NO_ZONES).Deployment.spec.template.spec.topologySpreadConstraints.find(
      (rule: any) => rule.topologyKey === "topology.kubernetes.io/zone",
    );

    assert.equal(zone.whenUnsatisfiable, "ScheduleAnyway");
  });

  it("sends a lookup to the asker's zone first, which takes Cilium following it too", () => {
    assert.equal(objects.Service.spec.trafficDistribution, "PreferSameZone");

    // The other half. With only one of the two, lookups go anywhere.
    const cilium = parse(renderInstallerFile(configFrom(THREE_ZONES), "embed://networking/cilium/Cilium.values.yaml"));
    assert.equal(cilium.loadBalancer.serviceTopology, true);
  });

  it("reads the nodes' names from where the installer writes them", () => {
    const corefile: string = objects.ConfigMap.data.Corefile;
    const volume = pod.volumes.find((each: any) => each.configMap.name === "coredns-nodes");
    const mount = pod.containers[0].volumeMounts.find((each: any) => each.name === volume.name);

    assert.ok(corefile.includes(`hosts ${mount.mountPath}/NodeHosts`), corefile);

    // CoreDNS has to start before the list is there
    assert.equal(volume.configMap.optional, true);

    const write = shellOf(NodeNamesCommands[0]);
    assert.ok(write.includes("create configmap coredns-nodes --from-file=NodeHosts=/dev/stdin"), write);
  });

  it("answers for the cluster's domain, and for nothing K3s's didn't", () => {
    const corefile: string = objects.ConfigMap.data.Corefile;

    assert.ok(corefile.includes("kubernetes cluster.local in-addr.arpa ip6.arpa"), corefile);
    assert.ok(corefile.includes("forward . /etc/resolv.conf"), corefile);
    assert.equal(pod.dnsPolicy, "Default");
  });
});

describe("taking over from K3s's CoreDNS", () => {
  const SERVER_CONTEXT = { node: SERVER, nodeName: SERVER.name };

  it("starts K3s without its CoreDNS", () => {
    const install: any = K3sCommands.find((spec) => spec.name === "install-k3s-server");
    const exec: string = install.env(configFrom(THREE_ZONES), SERVER_CONTEXT).INSTALL_K3S_EXEC;

    assert.ok(exec.includes("--disable=coredns"), exec);
  });

  it("releases K3s's CoreDNS before the install that restarts K3s", () => {
    const names = K3sCommands.map((spec) => spec.name);

    assert.ok(names.includes("release-k3s-coredns"));
    assert.ok(names.indexOf("release-k3s-coredns") < names.indexOf("install-k3s-server"), names.join(", "));
  });

  it("only on a server", () => {
    const release: any = ReleaseK3sCoreDnsCommands[0];

    assert.equal(release.skipWhen(configFrom(THREE_ZONES), SERVER_CONTEXT), false);
    assert.equal(release.skipWhen(configFrom(THREE_ZONES), { node: EUROPE, nodeName: EUROPE.name }), true);
  });

  it("takes K3s's marks off every object, labels and annotations both", () => {
    const run = runWith(
      shellOf(ReleaseK3sCoreDnsCommands[0]),
      [
        'case "$*" in',
        '  *go-template=*annotations*) printf "objectset.rio.cattle.io/id\\nobjectset.rio.cattle.io/applied\\nprometheus.io/port\\n" ;;',
        '  *go-template=*labels*) printf "k8s-app\\nobjectset.rio.cattle.io/hash\\n" ;;',
        "esac",
      ].join("\n"),
    );

    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes("released"), run.stdout);

    const annotated = run.calls.filter((call) => call.startsWith("annotate ") || call.includes(" annotate "));
    const labelled = run.calls.filter((call) => call.startsWith("label ") || call.includes(" label "));

    assert.equal(annotated.length, K3S_OBJECTS.length, run.calls.join("\n"));
    assert.equal(labelled.length, K3S_OBJECTS.length, run.calls.join("\n"));

    // K3s's and nothing else's
    assert.ok(
      annotated.every((call) => call.endsWith("objectset.rio.cattle.io/id- objectset.rio.cattle.io/applied-")),
      annotated.join("\n"),
    );
    assert.ok(labelled.every((call) => call.endsWith("objectset.rio.cattle.io/hash-")), labelled.join("\n"));
    assert.ok(annotated.some((call) => call.startsWith("annotate -n kube-system service kube-dns ")), annotated.join("\n"));
  });

  it("stops the install when a mark can't be taken off", () => {
    const run = runWith(
      shellOf(ReleaseK3sCoreDnsCommands[0]),
      [
        'case "$*" in',
        '  *go-template=*annotations*) printf "objectset.rio.cattle.io/id\\n" ;;',
        "  annotate*) exit 1 ;;",
        "esac",
      ].join("\n"),
    );

    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes("K3s would delete it"), run.stderr);
  });

  it("does nothing where K3s isn't managing a CoreDNS", () => {
    const fresh = runWith(shellOf(ReleaseK3sCoreDnsCommands[0]), 'case "$*" in *readyz*) exit 1 ;; esac');
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.ok(fresh.stdout.includes("isn't answering"), fresh.stdout);

    const moved = runWith(shellOf(ReleaseK3sCoreDnsCommands[0]), 'case "$*" in *addons.k3s.cattle.io*) exit 1 ;; esac');
    assert.equal(moved.status, 0, moved.stderr);
    assert.ok(moved.stdout.includes("isn't managing CoreDNS"), moved.stdout);
    assert.ok(!moved.calls.some((call) => call.includes("annotate") || call.includes("label ")), moved.calls.join("\n"));
  });

  it("refuses to apply over a CoreDNS K3s still manages", () => {
    const check = ClusterDnsCommands.find((spec) => spec.name === "check-coredns-is-released")!;
    const names = ClusterDnsCommands.map((spec) => spec.name);

    assert.ok(names.indexOf("check-coredns-is-released") < names.indexOf("apply-coredns"));

    const managed = runWith(shellOf(check), "exit 0");
    assert.equal(managed.status, 1);
    assert.ok(managed.stderr.includes("Run the k3s bundle on the server first"), managed.stderr);

    const released = runWith(shellOf(check), 'case "$*" in *addons.k3s.cattle.io*) exit 1 ;; esac');
    assert.equal(released.status, 0, released.stderr);
  });
});

describe("where it comes in a run", () => {
  it("is applied after the nodes have their zones and before Cilium is waited for", () => {
    const at = (bundle: string) => INSTALL_PIPELINE.indexOf(bundle);

    assert.ok(at("cluster-dns") > at("k3s"));
    assert.ok(at("cluster-dns") > at("nodeLabels"));

    // Hubble's relay finds its peers by name, so Cilium doesn't call
    // itself healthy on a cluster with no DNS
    assert.ok(at("cluster-dns") < at("cilium"));
  });

  it("lists the nodes' names again when one is added or removed", () => {
    assert.ok(ADD_NODE_PIPELINE.indexOf("node-names") > ADD_NODE_PIPELINE.indexOf("k3s"));
    assert.ok(UNINSTALL_PIPELINE.indexOf("node-names") > UNINSTALL_PIPELINE.indexOf("node-removed"));
  });
});

describe("listing the nodes' names", () => {
  it("writes a line for each address of each node, and fails with none", () => {
    const run = runWith(
      shellOf(NodeNamesCommands[0]),
      [
        'case "$*" in',
        '  "get nodes"*) printf "10.0.0.2 node-b\\n10.0.0.1 fd00::1 node-a\\n\\n" ;;',
        "  *create*configmap*) cat ;;",
        "esac",
      ].join("\n"),
    );

    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes("3 node names listed"), run.stdout);

    const none = runWith(shellOf(NodeNamesCommands[0]), "true");
    assert.equal(none.status, 1);
    assert.ok(none.stderr.includes("no nodes with an address"), none.stderr);
  });
});

describe("checking the cluster's DNS", () => {
  const verify = ClusterDnsCommands.find((spec) => spec.name === "verify-cluster-dns")!;

  /**
   * A stand-in cluster, described by what differs from a healthy one.
   *
   * @param state
   * @returns
   */
  function cluster(state: { managed?: boolean; ready?: boolean; replicas?: number; distribution?: string; pods?: string; names?: string }): string {
    const pods = state.pods ?? "node-a True\\nnode-c True\\nnode-d True\\n";
    const names = state.names ?? "10.0.0.1 node-a\\n10.0.0.2 node-b\\n10.0.0.3 node-c\\n10.0.0.4 node-d\\n";

    return [
      'case "$*" in',
      `  *addons.k3s.cattle.io*) exit ${state.managed === true ? 0 : 1} ;;`,
      `  *"get deployment coredns -o jsonpath={.spec.replicas}") printf '${state.replicas ?? 3}' ;;`,
      `  *"get deployment coredns -o jsonpath={.status.readyReplicas}") printf '${state.pods === undefined ? 3 : 2}' ;;`,
      `  *"get service kube-dns"*) printf '${state.distribution ?? "PreferSameZone"}' ;;`,
      `  "get nodes --no-headers") printf 'node-a ${state.ready === false ? "NotReady" : "Ready"} x\\n' ;;`,
      "  \"get nodes -o jsonpath\"*) printf 'node-a sea-th-1\\nnode-b sea-th-1\\nnode-c eur-de-1\\nnode-d nam-us-1\\n' ;;",
      `  *"get pods -l k8s-app=kube-dns"*) printf '${pods}' ;;`,
      `  *"get configmap coredns-nodes"*) printf '${names}' ;;`,
      "esac",
    ].join("\n");
  }

  it("passes with a ready pod in every zone", () => {
    const run = runWith(shellOf(verify), cluster({}));

    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes("3 ready, in 3 zone(s)"), run.stdout);
  });

  it("says when K3s is still managing it", () => {
    const run = runWith(shellOf(verify), cluster({ managed: true }));

    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes("K3s is still managing CoreDNS"), run.stderr);
  });

  it("names the zone with no CoreDNS", () => {
    const run = runWith(shellOf(verify), cluster({ pods: "node-a True\\nnode-b True\\nnode-c False\\nnode-d True\\n" }));

    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes("No CoreDNS is ready in eur-de-1"), run.stderr);
    assert.ok(!run.stderr.includes("nam-us-1"), run.stderr);
  });

  it("says when the Service or the replicas aren't what's configured", () => {
    const run = runWith(shellOf(verify), cluster({ replicas: 1, distribution: "" }));

    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes("set to 1 replicas"), run.stderr);
    assert.ok(run.stderr.includes("doesn't keep lookups in their zone"), run.stderr);
  });

  it("names a node CoreDNS has no name for", () => {
    const run = runWith(shellOf(verify), cluster({ names: "10.0.0.1 node-a\\n10.0.0.3 node-c\\n10.0.0.4 node-d\\n" }));

    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes("CoreDNS has no name for node-b"), run.stderr);
  });

  it("doesn't ask for running pods before any node is Ready", () => {
    const run = runWith(shellOf(verify), cluster({ ready: false, pods: "" }));

    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes("starts when the network does"), run.stdout);
  });
});
