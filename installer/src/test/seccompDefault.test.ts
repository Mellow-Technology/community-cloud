/**
 * @file
 * Every kubelet gives pods the runtime's seccomp profile by default,
 * through a drop-in K3s's kubelet reads, and the doctor checks it does.
 *
 * The check is shell asking kubectl for the kubelet's configuration, so
 * it's run here for real against a kubectl that answers with whatever
 * the test says the kubelet reported.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { K3sCommands, KUBELET_CONFIG } from "../cli/commands/K3s.ts";
import { configFrom } from "./helpers.ts";

const AGENT = { name: "agent-1", address: "agent-1.test", username: "someone", type: "agent" };
const SERVER = { name: "server-1", address: "server-1.test", username: "someone", type: "server" };
const CONFIG = { k3s: { token: "t" }, nodes: [SERVER, AGENT] };

/**
 * A command by name.
 *
 * @param name
 * @returns
 */
function command(name: string): any {
  const found = K3sCommands.find((spec) => spec.name === name);
  assert.ok(found, `no command called ${name}`);
  return found;
}

/**
 * Run the check against a kubelet that reports this configuration.
 *
 * @param configz what the kubelet answers, or undefined for no answer
 * @returns
 */
function runAgainst(configz: string | undefined): { status: number | null; stdout: string; stderr: string } {
  const bin = mkdtempSync(join(tmpdir(), "seccomp-default-"));

  try {
    const answer = join(bin, "configz.json");
    const kubectl = join(bin, "kubectl");

    if (configz === undefined) {
      writeFileSync(kubectl, "#!/bin/sh\necho 'Error from server (NotFound)' >&2\nexit 1\n");
    } else {
      writeFileSync(answer, configz);
      writeFileSync(kubectl, `#!/bin/sh\ncat '${answer}'\n`);
    }
    chmodSync(kubectl, 0o755);

    const verify = command("verify-seccomp-default");
    const shell = verify.command(configFrom(CONFIG), { node: AGENT, nodeName: AGENT.name, noWaiting: true }).join("\n");
    const run = spawnSync("/bin/sh", ["-c", shell], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });

    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("the kubelet's default seccomp profile", () => {
  it("is set in a kubelet drop-in, not as a flag the drop-ins would override", () => {
    assert.match(KUBELET_CONFIG, /^kind: KubeletConfiguration$/m);
    assert.match(KUBELET_CONFIG, /^seccompDefault: true$/m);

    for (const node of [SERVER, AGENT]) {
      const spec = command(node.type === "server" ? "install-k3s-server" : "install-k3s-agent");
      const exec: string = spec.env(configFrom(CONFIG), { node }).INSTALL_K3S_EXEC;

      assert.doesNotMatch(exec, /seccomp/, exec);
    }
  });

  it("is written on every node before K3s is installed", () => {
    const names = K3sCommands.map((spec) => spec.name);
    const write = command("write-kubelet-config");

    assert.equal(write.scope, undefined);
    assert.equal(write.stdin(), KUBELET_CONFIG);
    assert.ok(names.indexOf("write-kubelet-config") < names.indexOf("install-k3s-server"));
    assert.ok(names.indexOf("write-kubelet-config") < names.indexOf("install-k3s-agent"));
  });

  it("restarts K3s only when the file changed and K3s is running", () => {
    const shell = command("write-kubelet-config").command(configFrom(CONFIG), { node: AGENT }).join("\n");

    assert.match(shell, /kubelet\.conf\.d\/50-community-cloud\.conf/);
    assert.match(shell, /cmp -s/);
    assert.match(shell, /systemctl is-active --quiet k3s-agent; then sudo systemctl restart k3s-agent/);
  });

  it("is checked by the doctor on every node", () => {
    const verify = command("verify-seccomp-default");

    assert.equal(verify.purpose, "verify");
    assert.equal(verify.runOn, "control-plane");
    assert.equal(verify.scope, "each-node");
  });

  it("passes a node whose kubelet has it on", () => {
    const run = runAgainst('{"kubeletconfig":{"enableServer":true,"seccompDefault":true,"memorySwap":{}}}');

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /seccompDefault true/);
  });

  it("fails one with it off, and says how to fix it", () => {
    const run = runAgainst('{"kubeletconfig":{"seccompDefault":false}}');

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /agent-1's kubelet has seccompDefault false/);
    assert.match(run.stderr, /k3s bundle/);
    assert.match(run.stderr, /drain/);
  });

  it("counts a kubelet that leaves it out as off", () => {
    const run = runAgainst('{"kubeletconfig":{"enableServer":true}}');

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /seccompDefault unset/);
  });

  it("fails when the kubelet can't be asked", () => {
    const run = runAgainst(undefined);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Couldn't read agent-1's kubelet configuration/);
  });
});
