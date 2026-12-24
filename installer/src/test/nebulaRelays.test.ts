/**
 * @file
 * The mesh's relay machines, and the bundle that enrols them.
 *
 * A relay is the way round a dead link between two nodes, and it's a
 * machine apart from the cluster. What matters here is that it stays
 * apart: registered as a relay and nothing else, with no role and no
 * tag, that the bundle can't run on a node, and that a run of it works
 * on the relays and not the nodes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertRegisteredAsItsKind, NebulaMeshMachineCommands } from "../cli/commands/Nebula.ts";
import { getBundle, getCheckableBundleNames } from "../cli/commands/bundles.ts";
import { INSTALL_PIPELINE } from "../runners/install.ts";
import { getMachines } from "../runners/runPipeline.ts";
import { buildPlan } from "../pipeline/plan.ts";
import { paperFleet, resolveTarget } from "../pipeline/fleet.ts";
import { asLighthouseFleet, asRelayFleet, DEFAULT_RELAY_PORT, getLighthouses, getRelays } from "../util/relays.ts";
import { configFrom } from "./helpers.ts";

const NODES = [
  { name: "one", address: "one", type: "server" },
  { name: "two", address: "two", type: "agent", roles: ["worker"] },
];
const RELAYS = [
  { name: "relay-eu", address: "relay-eu.example", username: "root" },
  { name: "relay-us", address: "203.0.113.7", listenPort: 4300, staticAddresses: ["203.0.113.7:4300"] },
];

/**
 * A configuration on a mesh, with these relays.
 *
 * @param relays
 * @returns
 */
const withRelays = (relays: unknown) =>
  configFrom({
    k3s: { token: "t" },
    nodes: NODES,
    network: { nebula: { network: "home", apiKey: "k", roles: [{ name: "Cluster Access" }], relays } },
  });

const LIGHTHOUSES = [
  { name: "lighthouse-eu", address: "198.51.100.4", username: "root" },
  { name: "lighthouse-us", address: "lh-us.example", listenPort: 4300, staticAddresses: ["203.0.113.9:4300"] },
];

/**
 * A configuration on a mesh, with these lighthouses and those relays.
 *
 * @param lighthouses
 * @param relays
 * @returns
 */
const withLighthouses = (lighthouses: unknown, relays: unknown = RELAYS) =>
  configFrom({
    k3s: { token: "t" },
    nodes: NODES,
    network: { nebula: { network: "home", apiKey: "k", roles: [{ name: "Cluster Access" }], relays, lighthouses } },
  });

const step = (name: string) => NebulaMeshMachineCommands.find((command) => command.name === name) as any;

describe("the relays a configuration names", () => {
  it("is none when there's no list", () => {
    assert.deepEqual(getRelays(withRelays(undefined)), []);
  });

  it("needs a name and an address for each", () => {
    assert.throws(() => getRelays(withRelays([{ name: "relay-eu" }])), /needs a "name" and an "address"/);
    assert.throws(() => getRelays(withRelays({ name: "relay-eu" })), /has to be a list/);
  });

  it("refuses a relay that is also a node, whatever the case, or listed twice", () => {
    assert.throws(() => getRelays(withRelays([{ name: "One", address: "one" }])), /has to be a machine of its own/);
    assert.throws(() => getRelays(withRelays([RELAYS[0], RELAYS[0]])), /listed twice among the relays and lighthouses/);
  });

  it("refuses a port that isn't one", () => {
    assert.throws(() => getRelays(withRelays([{ ...RELAYS[0], listenPort: 70000 }])), /isn't a UDP port/);
    assert.throws(() => getRelays(withRelays([{ ...RELAYS[0], listenPort: "4242" }])), /isn't a UDP port/);
  });
});

describe("the relays standing in for the nodes", () => {
  const machines = asRelayFleet(withRelays(RELAYS)).getConfig();

  it("has the relays and none of the cluster's nodes", () => {
    assert.deepEqual(machines.nodes.map((node: any) => node.name), ["relay-eu", "relay-us"]);
  });

  it("marks each as a relay, on its port or the usual one", () => {
    assert.deepEqual(machines.nodes[0], {
      name: "relay-eu",
      address: "relay-eu.example",
      username: "root",
      meshMachine: "relay",
      nebula: { isRelay: true, listenPort: DEFAULT_RELAY_PORT },
    });
    assert.deepEqual(machines.nodes[1].nebula, {
      isRelay: true,
      listenPort: 4300,
      staticAddresses: ["203.0.113.7:4300"],
    });
  });

  it("keeps the rest of the configuration, which says which network", () => {
    assert.equal(machines.network.nebula.network, "home");
  });

  it("says so when there are none to run on", () => {
    assert.throws(() => asRelayFleet(withRelays([])), /names no relays/);
  });
});

describe("a run of the relay bundle", () => {
  const config = withRelays(RELAYS);

  it("works on the relays: all of them, or one by its name", () => {
    const machines = getMachines(config, "nebula-relay");
    assert.deepEqual(resolveTarget(machines, "all"), ["relay-eu", "relay-us"]);
    assert.deepEqual(resolveTarget(machines, "relay-us"), ["relay-us"]);
    assert.throws(() => resolveTarget(machines, "one"), /Couldn't find a node called "one"/);
  });

  it("leaves every other bundle on the cluster's nodes", () => {
    assert.equal(getMachines(config, "nebula"), config);
    assert.equal(getMachines(config, "base,nebula"), config);
  });

  it("can't share a pipeline with a bundle for nodes", () => {
    assert.throws(() => getMachines(config, "base,nebula-relay"), /can't share a pipeline/);
  });

  it("plans the mesh's steps on each relay, and nothing of the cluster's", () => {
    const machines = getMachines(config, "nebula-relay");
    const plan = buildPlan(machines, "nebula-relay", paperFleet(machines, ["relay-eu", "relay-us"]));
    const names = [...new Set(plan.steps.map((each: any) => each.command.name))];

    assert.deepEqual(names, [
      "check-nebula-enrollment",
      "find-nebula-network",
      "find-nebula-host",
      "create-nebula-host",
      "create-nebula-enrollment-code",
      "install-dnclient",
      "enroll-nebula-host",
      "verify-nebula-host",
      "verify-nebula-listen-port",
    ]);
  });

  it("is never part of an install, or of a check-up of everything", () => {
    assert.ok(!INSTALL_PIPELINE.includes("nebula-relay"));
    assert.ok(!getCheckableBundleNames().includes("nebula-relay"));
    assert.equal(getBundle("nebula-relay")?.machines, "relays");
  });
});

describe("registering a relay", () => {
  const config = asRelayFleet(withRelays(RELAYS));
  const [first, second] = config.getConfig().nodes;
  const found = { nebulaNetworkID: "network-1", nebulaNetworkCidrs: ["100.100.0.0/20", "fdef::/80"] };

  it("creates it as a relay on its port, with no role and no tag", () => {
    const body = step("create-nebula-host").body(config, { ...found, node: first });
    assert.deepEqual(body, {
      name: "relay-eu",
      networkID: "network-1",
      isRelay: true,
      listenPort: DEFAULT_RELAY_PORT,
      ipAddresses: ["100.100.0.0/20"],
    });
  });

  it("sends where to find it when the configuration says", () => {
    const body = step("create-nebula-host").body(config, { ...found, node: second });
    assert.deepEqual(body.staticAddresses, ["203.0.113.7:4300"]);
    assert.equal(body.listenPort, 4300);
  });

  it("stops on a host of that name that isn't a relay, since it can't be made one", () => {
    assert.throws(
      () => assertRegisteredAsItsKind({ name: "relay-eu", isRelay: false }, { node: first }),
      /isn't a relay, and a host can't be made one/,
    );
  });

  it("stops on a relay registered on another port", () => {
    assert.throws(
      () => assertRegisteredAsItsKind({ name: "relay-eu", isRelay: true, listenPort: 4999 }, { node: first }),
      /registered on UDP port 4999, and the configuration says 4242/,
    );
  });

  it("takes a relay that matches, and no host at all", () => {
    assertRegisteredAsItsKind({ name: "relay-eu", isRelay: true, listenPort: DEFAULT_RELAY_PORT }, { node: first });
    assertRegisteredAsItsKind(undefined, { node: first });
  });

  it("checks the host it finds, as part of looking for it", () => {
    const output = { parsed: { data: [{ id: "host-1", name: "Relay-EU", isRelay: false }] } };
    assert.throws(
      () => step("find-nebula-host").saveToContext(output, { ...found, node: first }, config),
      /isn't a relay/,
    );
  });
});

describe("keeping the bundle off the cluster's nodes", () => {
  it("skips every step on a machine that isn't a relay", () => {
    const config = withRelays(RELAYS);
    const running = NebulaMeshMachineCommands.filter((command) => command.skipWhen?.(config, { node: NODES[1] }, {}) !== true);
    assert.deepEqual(running.map((command) => command.name), []);
  });

  it("skips every step on a cluster without a mesh", () => {
    const config = configFrom({ k3s: { token: "t" }, nodes: NODES });
    const relay = { name: "relay-eu", address: "relay-eu.example", relay: true, nebula: { isRelay: true, listenPort: 4242 } };
    const running = NebulaMeshMachineCommands.filter((command) => command.skipWhen?.(config, { node: relay }, {}) !== true);
    assert.deepEqual(running.map((command) => command.name), []);
  });
});

describe("whether a relay is listening", () => {
  const config = asRelayFleet(withRelays(RELAYS));
  const [first] = config.getConfig().nodes;

  /**
   * Run the check with a stand-in for ss that lists these sockets.
   *
   * @param listening local addresses, as ss prints them
   * @returns
   */
  function run(listening: string[]) {
    const bin = mkdtempSync(join(tmpdir(), "nebula-relay-"));
    const program = (file: string, body: string) => {
      writeFileSync(join(bin, file), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, file), 0o755);
    };
    program("sudo", 'exec "$@"');
    program("ss", listening.map((address) => `echo "UNCONN 0 0 ${address} 0.0.0.0:*"`).join("\n") || "true");

    const shell = step("verify-nebula-listen-port").command(config, { node: first }).join("\n");
    const result = spawnSync("/bin/sh", ["-c", shell], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` },
    });
    return { status: result.status, out: result.stdout, err: result.stderr };
  }

  it("passes when something has the port, and says what's left to check", () => {
    const result = run(["127.0.0.53%lo:53", "*:4242"]);
    assert.equal(result.status, 0, result.err);
    assert.match(result.out, /listening on UDP 4242/);
    assert.match(result.out, /open to the internet/);
  });

  it("fails when nothing does, or only a port that ends the same", () => {
    assert.equal(run(["*:14242", "0.0.0.0:8472"]).status, 1);
    assert.match(run([]).err, /Nothing is listening on UDP port 4242/);
  });
});

describe("the lighthouses a configuration names", () => {
  it("is none when there's no list, and leaves the relays as they were", () => {
    assert.deepEqual(getLighthouses(withRelays(RELAYS)), []);
    assert.equal(getRelays(withLighthouses(LIGHTHOUSES)).length, 2);
    assert.equal(getLighthouses(withLighthouses(LIGHTHOUSES)).length, 2);
  });

  it("refuses one that is also a node or a relay: a name is one host", () => {
    assert.throws(() => getLighthouses(withLighthouses([{ name: "ONE", address: "a" }])), /is also a node/);
    assert.throws(
      () => getLighthouses(withLighthouses([{ name: "relay-eu", address: "a" }])),
      /"relay-eu" is under "network.nebula.lighthouses"/,
    );
    // And the relays are refused for it too, whichever list is read
    assert.throws(() => getRelays(withLighthouses([{ name: "relay-eu", address: "a" }])), /listed twice/);
  });

  it("refuses a list that isn't one, a missing address and a bad port", () => {
    assert.throws(() => getLighthouses(withLighthouses("lh")), /"network.nebula.lighthouses" has to be a list/);
    assert.throws(() => getLighthouses(withLighthouses([{ name: "lh" }])), /needs a "name" and an "address"/);
    assert.throws(() => getLighthouses(withLighthouses([{ name: "lh", address: "a", listenPort: 0 }])), /isn't a UDP port/);
    assert.throws(
      () => getLighthouses(withLighthouses([{ name: "lh", address: "a", staticAddresses: "a:1" }])),
      /isn't a list of addresses/,
    );
  });
});

describe("the lighthouses standing in for the nodes", () => {
  const machines = asLighthouseFleet(withLighthouses(LIGHTHOUSES)).getConfig();

  it("has the lighthouses, and neither the nodes nor the relays", () => {
    assert.deepEqual(machines.nodes.map((node: any) => node.name), ["lighthouse-eu", "lighthouse-us"]);
  });

  it("says where each is found: its own address on its port unless told", () => {
    assert.deepEqual(machines.nodes[0], {
      name: "lighthouse-eu",
      address: "198.51.100.4",
      username: "root",
      meshMachine: "lighthouse",
      nebula: { isLighthouse: true, listenPort: DEFAULT_RELAY_PORT, staticAddresses: [`198.51.100.4:${DEFAULT_RELAY_PORT}`] },
    });
    assert.deepEqual(machines.nodes[1].nebula, {
      isLighthouse: true,
      listenPort: 4300,
      staticAddresses: ["203.0.113.9:4300"],
    });
  });

  it("says so when there are none to run on", () => {
    assert.throws(() => asLighthouseFleet(withRelays(RELAYS)), /names no lighthouses/);
  });
});

describe("a run of the lighthouse bundle", () => {
  const config = withLighthouses(LIGHTHOUSES);

  it("works on the lighthouses, and the relay bundle still on the relays", () => {
    assert.deepEqual(resolveTarget(getMachines(config, "nebula-lighthouse"), "all"), ["lighthouse-eu", "lighthouse-us"]);
    assert.deepEqual(resolveTarget(getMachines(config, "nebula-relay"), "all"), ["relay-eu", "relay-us"]);
    assert.throws(() => resolveTarget(getMachines(config, "nebula-lighthouse"), "relay-eu"));
  });

  it("can't share a pipeline with the relays' bundle, or one for nodes", () => {
    const mixed = (bundles: string[]) =>
      configFrom({ ...config.getConfig(), pipelines: { mixed: bundles } });
    assert.throws(
      () => getMachines(mixed(["nebula-lighthouse", "nebula-relay"]), "mixed"),
      /runs on the mesh's lighthouses, and "nebula-relay" on its relays/,
    );
    assert.throws(
      () => getMachines(mixed(["nebula-lighthouse", "base"]), "mixed"),
      /"base" on the cluster's nodes/,
    );
  });

  it("is never part of an install, or of a check-up of everything", () => {
    assert.equal(INSTALL_PIPELINE.includes("nebula-lighthouse"), false);
    assert.equal(getCheckableBundleNames().includes("nebula-lighthouse"), false);
    assert.equal(getBundle("nebula-lighthouse")?.machines, "lighthouses");
  });
});

describe("registering a lighthouse", () => {
  const config = asLighthouseFleet(withLighthouses(LIGHTHOUSES));
  const [first] = config.getConfig().nodes;
  const found = { nebulaNetworkID: "network-1", nebulaNetworkCidrs: ["100.100.0.0/20", "fdef::/80"] };

  it("creates it as a lighthouse where it's found, with no role and no tag, and not as a relay", () => {
    const body = step("create-nebula-host").body(config, { ...found, node: first });
    assert.deepEqual(body, {
      name: "lighthouse-eu",
      networkID: "network-1",
      isLighthouse: true,
      listenPort: DEFAULT_RELAY_PORT,
      ipAddresses: ["100.100.0.0/20"],
      staticAddresses: [`198.51.100.4:${DEFAULT_RELAY_PORT}`],
    });
  });

  it("stops on a host of that name that isn't a lighthouse, a relay included", () => {
    assert.throws(
      () => assertRegisteredAsItsKind({ name: "lighthouse-eu", isRelay: true }, { node: first }),
      /isn't a lighthouse, and a host can't be made one/,
    );
    assertRegisteredAsItsKind({ name: "lighthouse-eu", isLighthouse: true, listenPort: DEFAULT_RELAY_PORT }, { node: first });
  });

  it("runs every step on a lighthouse, and none on a node", () => {
    const mesh = withLighthouses(LIGHTHOUSES);
    assert.ok(NebulaMeshMachineCommands.some((command: any) => command.skipWhen(mesh, { node: first }, {}) !== true));
    assert.ok(NebulaMeshMachineCommands.every((command: any) => command.skipWhen(mesh, { node: NODES[0] }, {}) === true));
  });
});
