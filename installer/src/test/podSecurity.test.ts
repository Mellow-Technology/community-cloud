/**
 * @file
 * The API server holds namespaces to Pod Security's baseline, leaving
 * only the plumbing namespaces alone, and the doctor checks it does.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { K3sCommands } from "../cli/commands/K3s.ts";
import { EXEMPT_NAMESPACES, buildPodSecurityConfig, getExemptNamespaces } from "../cli/commands/PodSecurity.ts";
import { configFrom } from "./helpers.ts";

const SERVER = { name: "server-1", address: "server-1.test", username: "someone", type: "server" };
const AGENT = { name: "agent-1", address: "agent-1.test", username: "someone", type: "agent" };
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
 * What K3s is started with on a node.
 *
 * @param node
 * @returns
 */
function installExec(node: any): string {
  const spec = command(node.type === "server" ? "install-k3s-server" : "install-k3s-agent");
  return spec.env(configFrom(CONFIG), { node }).INSTALL_K3S_EXEC;
}

/**
 * Run the doctor's check against an API server that answers a dry run
 * this way.
 *
 * @param answer what kubectl prints
 * @param status what it exits with
 * @returns
 */
function verifyAgainst(answer: string, status: number) {
  const bin = mkdtempSync(join(tmpdir(), "pod-security-"));

  try {
    const kubectl = join(bin, "kubectl");
    writeFileSync(kubectl, `#!/bin/sh\necho '${answer}' >&2\nexit ${status}\n`);
    chmodSync(kubectl, 0o755);

    const shell = command("verify-pod-security").command.join("\n");
    return spawnSync("/bin/sh", ["-c", shell], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe("Pod Security", () => {
  it("defaults every namespace to baseline, warning about restricted", () => {
    const admission = parse(buildPodSecurityConfig(configFrom(CONFIG)));
    const settings = admission.plugins[0].configuration;

    assert.equal(admission.kind, "AdmissionConfiguration");
    assert.equal(admission.plugins[0].name, "PodSecurity");
    assert.equal(settings.defaults.enforce, "baseline");
    assert.equal(settings.defaults.warn, "restricted");
    assert.equal(settings.defaults.audit, "restricted");
    assert.deepEqual(settings.exemptions.namespaces, [...EXEMPT_NAMESPACES].sort());
    assert.deepEqual(settings.exemptions.usernames, []);
  });

  it("never exempts the namespaces people work in", () => {
    for (const namespace of ["default", "cc-office", "seaweedfs"]) {
      assert.ok(!EXEMPT_NAMESPACES.includes(namespace), namespace);
    }
  });

  it("adds a configuration's exemptions to the standing ones", () => {
    const config = configFrom({ k3s: { token: "t", podSecurityExemptions: ["lab", "kube-system"] }, nodes: [SERVER] });
    const exempt = getExemptNamespaces(config);

    assert.ok(exempt.includes("lab"));
    assert.equal(exempt.filter((namespace) => namespace === "kube-system").length, 1);
  });

  it("is read by the API server, so a server is started with it and an agent isn't", () => {
    assert.match(installExec(SERVER), /--kube-apiserver-arg=admission-control-config-file=\/etc\/rancher\/k3s\/pod-security\.yaml/);
    assert.doesNotMatch(installExec(AGENT), /admission-control-config-file/);
  });

  it("is written on servers before K3s is installed, restarting it when changed", () => {
    const names = K3sCommands.map((spec) => spec.name);
    const write = command("write-pod-security-config");

    assert.ok(names.indexOf("write-pod-security-config") < names.indexOf("install-k3s-server"));
    assert.equal(write.skipWhen(configFrom(CONFIG), { node: SERVER }), false);
    assert.equal(write.skipWhen(configFrom(CONFIG), { node: AGENT }), true);
    assert.match(write.command.join("\n"), /systemctl is-active --quiet k3s; then sudo systemctl restart k3s/);
  });

  it("passes when the API server refuses a privileged pod", () => {
    const run = verifyAgainst(
      'Error from server (Forbidden): pods "cc-pod-security-check" is forbidden: violates PodSecurity "baseline:latest": privileged',
      1,
    );

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /refused/);
  });

  it("fails when the API server lets one through", () => {
    const run = verifyAgainst("pod/cc-pod-security-check created (server dry run)", 0);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /let a privileged pod into "default"/);
  });
});
