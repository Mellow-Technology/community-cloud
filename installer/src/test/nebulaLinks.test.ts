/**
 * @file
 * What the nebula bundle checks on the node itself.
 *
 * The API says a host is registered and tagged. It can't say whether
 * the node reaches the cluster's other nodes, or which addresses
 * dnclient has been using, and those are what go wrong: a path between
 * two providers that drops, or a tunnel that ends up carrying itself.
 * The two checks are run here as the shell they are, against stand-ins
 * for ping and the journal, since their answers are all they read.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CommandPurpose } from "../cli/commands/Command.ts";
import { findClusterPeers, NebulaCommands } from "../cli/commands/Nebula.ts";
import { configFrom } from "./helpers.ts";

const CONFIG = configFrom({
  k3s: { token: "t" },
  nodes: [{ name: "node-a", host: "node-a.example" }],
  network: { nebula: { network: "home", apiKey: "k", roles: [{ name: "Cluster Access" }] } },
});

const TAG = "community-cloud:cluster";

const HOSTS = [
  { name: "node-a", tags: [TAG], ipAddresses: ["fdef::1", "100.100.0.1"] },
  { name: "Node-B", tags: [TAG], ipAddresses: ["100.100.0.2", "fdef::2"] },
  { name: "node-c", tags: [TAG, "site:home"], ipAddresses: ["100.100.0.3"] },
  { name: "laptop", tags: ["kind:laptop"], ipAddresses: ["100.100.0.9"] },
  { name: "node-d", tags: [TAG], ipAddresses: ["100.100.0.4"], isBlocked: true },
  { name: "node-e", tags: [TAG], ipAddresses: ["fdef::5"] },
];

const PEERS = [
  { name: "Node-B", address: "100.100.0.2" },
  { name: "node-c", address: "100.100.0.3" },
];

const named = (name: string): any => NebulaCommands.find((each) => each.name === name);

/**
 * Run one of the checks with stand-ins on the path: a ping that
 * answers only for the addresses given, and a journal that prints the
 * lines given.
 *
 * @param name
 * @param context
 * @param answering
 * @param journal
 * @returns
 */
function run(name: string, context: object, answering: string[], journal: string[]) {
  const bin = mkdtempSync(join(tmpdir(), "nebula-links-"));
  const program = (file: string, body: string) => {
    writeFileSync(join(bin, file), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, file), 0o755);
  };
  writeFileSync(join(bin, "journal.txt"), journal.join("\n") + "\n");
  program("sudo", 'exec "$@"');
  program("journalctl", `cat ${join(bin, "journal.txt")}`);
  program("ping", `for last; do :; done; case " ${answering.join(" ")} " in *" $last "*) exit 0;; esac; exit 1`);

  const command = named(name).command(CONFIG, context);
  const shell = Array.isArray(command) ? command.join("\n") : command;
  const result = spawnSync("/bin/sh", ["-c", shell], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

describe("which hosts are the cluster's other nodes", () => {
  it("takes the tagged ones with an IPv4 address, and never this node whatever its case", () => {
    assert.deepEqual(findClusterPeers(HOSTS, TAG, "NODE-A"), PEERS);
  });

  it("leaves out a blocked host, and one without the tag", () => {
    const names = findClusterPeers(HOSTS, TAG, "node-a").map((peer) => peer.name);
    assert.ok(!names.includes("node-d"));
    assert.ok(!names.includes("laptop"));
  });

  it("is nothing when the API returned no list", () => {
    assert.deepEqual(findClusterPeers(undefined, TAG, "node-a"), []);
  });
});

describe("whether a node reaches the others over the mesh", () => {
  const context = { dnclientEnrolled: true, nebulaClusterPeers: PEERS };

  it("is a check, so doctor runs it and it changes nothing", () => {
    assert.equal(named("verify-nebula-links").purpose, CommandPurpose.Verify);
    assert.equal(named("verify-nebula-underlay").purpose, CommandPurpose.Verify);
  });

  it("passes when every peer answers", () => {
    const result = run("verify-nebula-links", context, ["100.100.0.2", "100.100.0.3"], []);
    assert.equal(result.status, 0, result.err);
    assert.match(result.out, /reaches Node-B at 100\.100\.0\.2/);
    assert.match(result.out, /reaches node-c at 100\.100\.0\.3/);
  });

  it("names the peer that doesn't, with what dnclient has been doing about it", () => {
    const result = run("verify-nebula-links", context, ["100.100.0.2"], [
      'msg="Tunnel status" vpnAddrs="[100.100.0.3 fdef::3]" certName=node-c tunnelCheck="map[method:active state:dead]"',
      'msg="Handshake message received" vpnAddrs="[100.100.0.3 fdef::3]" from="203.0.113.9:4242 (relayed)"',
      'msg="Tunnel status" vpnAddrs=[100.100.0.3] certName=node-c tunnelCheck="map[method:active state:dead]"',
      // Another peer's, and one whose address only starts the same
      'msg="Tunnel status" vpnAddrs="[100.100.0.2 fdef::2]" tunnelCheck="map[method:active state:dead]"',
      'msg="Tunnel status" vpnAddrs="[100.100.0.31 fdef::31]" tunnelCheck="map[method:active state:dead]"',
    ]);
    assert.equal(result.status, 1);
    assert.match(result.out, /reaches Node-B/);
    assert.match(result.err, /Can't reach node-c at 100\.100\.0\.3 over the mesh/);
    assert.match(result.err, /gave up on its tunnel to it 2 times, and 1 handshakes came through a relay/);
    assert.match(result.err, /before restarting dnclient/);
  });

  it("still checks the rest after one fails", () => {
    const result = run("verify-nebula-links", context, ["100.100.0.3"], []);
    assert.equal(result.status, 1);
    assert.match(result.err, /Can't reach Node-B/);
    assert.match(result.out, /reaches node-c/);
  });

  it("is skipped on a node only now joining, whose peers may not be enrolled yet", () => {
    const skip = named("verify-nebula-links").skipWhen;
    assert.equal(skip(CONFIG, { dnclientEnrolled: false, nebulaClusterPeers: PEERS }, {}), true);
    assert.equal(skip(CONFIG, { dnclientEnrolled: true, nebulaClusterPeers: [] }, {}), true);
    assert.equal(skip(CONFIG, context, {}), false);
  });
});

describe("whether Nebula has been using the cluster's own addresses", () => {
  const context = { dnclientEnrolled: true };

  it("passes on handshakes with real addresses, direct and relayed", () => {
    const result = run("verify-nebula-underlay", context, [], [
      'msg="Handshake message received" vpnAddrs="[100.100.0.3 fdef::3]" from=198.51.100.7:51774',
      'msg="Handshake message sent" vpnAddrs=[100.100.0.3] udpAddrs="[203.0.113.9:4204 192.168.1.210:38582]"',
      'msg="Handshake message received" from="203.0.113.20:4242 (relayed)"',
    ]);
    assert.equal(result.status, 0, result.err);
    assert.match(result.out, /no pod or Service address/);
  });

  it("fails on a handshake with a pod address or a Service address, naming them", () => {
    const result = run("verify-nebula-underlay", context, [], [
      'msg="Handshake message received" vpnAddrs="[100.100.0.3 fdef::3]" from=10.42.4.81:51774',
      'msg="Handshake message sent" udpAddrs="[203.0.113.9:4204 10.43.0.10:4242]"',
    ]);
    assert.equal(result.status, 1);
    assert.match(result.err, /10\.42\.4\.81/);
    assert.match(result.err, /10\.43\.0\.10/);
    assert.doesNotMatch(result.err, /203\.0\.113\.9/);
    assert.match(result.err, /allow lists aren't in effect/);
  });

  it("doesn't mistake a neighbouring range, or a line that isn't a handshake", () => {
    const result = run("verify-nebula-underlay", context, [], [
      'msg="Handshake message received" from=10.44.0.1:4242',
      'msg="Handshake message received" from=10.41.255.255:4242',
      'msg="Something else" addr=10.42.0.1:4242',
    ]);
    assert.equal(result.status, 0, result.err);
  });
});
