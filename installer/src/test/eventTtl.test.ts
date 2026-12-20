/**
 * @file
 * Every server's API server keeps Events for a day, not the hour it
 * keeps them by default.
 *
 * Cirrus records what happens to an application as Events, and
 * Meteorologist shows them as its history. Both lean on this setting,
 * which is the API server's alone: an agent runs none.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { EVENT_TTL, K3sCommands } from "../cli/commands/K3s.ts";
import { configFrom } from "./helpers.ts";

const SERVER = { name: "server-1", address: "server-1.test", username: "someone", type: "server" };
const AGENT = { name: "agent-1", address: "agent-1.test", username: "someone", type: "agent" };
const CONFIG = { k3s: { token: "t" }, nodes: [SERVER, AGENT] };

/**
 * What K3s is started with on a node.
 *
 * @param node
 * @returns
 */
function installExec(node: any): string {
  const name = node.type === "server" ? "install-k3s-server" : "install-k3s-agent";
  const spec: any = K3sCommands.find((each) => each.name === name);
  assert.ok(spec, `no command called ${name}`);
  return spec.env(configFrom(CONFIG), { node }).INSTALL_K3S_EXEC;
}

describe("how long Events are kept", () => {
  it("is a day, set on servers and not on agents", () => {
    assert.equal(EVENT_TTL, "24h");
    assert.match(installExec(SERVER), /--kube-apiserver-arg=event-ttl=24h( |$)/);
    assert.doesNotMatch(installExec(AGENT), /event-ttl/);
  });

  it("comes before a configuration's own, so that one is what the API server is given last", () => {
    const config = { ...CONFIG, k3s: { token: "t", extraServerArgs: ["--kube-apiserver-arg=event-ttl=72h"] } };
    const spec: any = K3sCommands.find((each) => each.name === "install-k3s-server");
    const exec: string = spec.env(configFrom(config), { node: SERVER }).INSTALL_K3S_EXEC;

    assert.ok(exec.indexOf("event-ttl=24h") < exec.indexOf("event-ttl=72h"));
  });
});
