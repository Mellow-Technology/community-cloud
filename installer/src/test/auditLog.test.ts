/**
 * @file
 * Every server's API server keeps an audit log, under a policy that
 * never records the contents of anything, and the doctor checks the
 * log is being written.
 *
 * The check is shell looking at files on the server, so it's run here
 * for real against stand-ins for sudo and the files it reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { K3sCommands } from "../cli/commands/K3s.ts";
import {
  AUDIT_LOG_DIRECTORY,
  AUDIT_LOG_PATH,
  AUDIT_POLICY_PATH,
  buildAuditPolicy,
} from "../cli/commands/AuditLog.ts";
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
 * Run the doctor's check on a stand-in server.
 *
 * The real paths are swapped for ones under a temporary directory, and
 * sudo for a script that runs what it's given.
 *
 * @param server what's on it: whether K3s's unit names the policy, and
 *   the log's contents and age in minutes, or nothing for no log
 * @returns
 */
function verifyOn(server: { unit: boolean; log?: { text: string; minutesOld: number } }) {
  const root = mkdtempSync(join(tmpdir(), "audit-log-"));

  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const sudo = join(bin, "sudo");
    writeFileSync(sudo, '#!/bin/sh\nexec "$@"\n');
    chmodSync(sudo, 0o755);

    const unit = join(root, "k3s.service");
    writeFileSync(unit, server.unit ? `ExecStart=k3s server '--kube-apiserver-arg=audit-policy-file=${AUDIT_POLICY_PATH}'\n` : "ExecStart=k3s server\n");

    const logs = join(root, "logs");
    mkdirSync(logs);
    const log = join(logs, "audit.log");
    if (server.log !== undefined) {
      writeFileSync(log, server.log.text);
      const when = new Date(Date.now() - server.log.minutesOld * 60_000);
      utimesSync(log, when, when);
    }

    const shell = command("verify-audit-log")
      .command.join("\n")
      .replaceAll("/etc/systemd/system/k3s.service", unit)
      .replaceAll(AUDIT_LOG_PATH, log)
      .replaceAll(AUDIT_LOG_DIRECTORY, logs);

    return spawnSync("/bin/sh", ["-c", shell], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the audit log", () => {
  it("records who did what, and never what was sent or returned", () => {
    const policy = parse(buildAuditPolicy(configFrom(CONFIG)));

    assert.equal(policy.apiVersion, "audit.k8s.io/v1");
    assert.equal(policy.kind, "Policy");

    // A Secret's value is in the request or the response, so nothing
    // may be logged at a level that keeps either
    for (const rule of policy.rules) {
      assert.ok(["None", "Metadata"].includes(rule.level), `a rule logs at ${rule.level}`);
    }

    // Whatever no earlier rule left out is kept
    const last = policy.rules.at(-1);
    assert.deepEqual(last, { level: "Metadata" });
  });

  it("only leaves out reading, and the cluster's heartbeats", () => {
    const policy = parse(buildAuditPolicy(configFrom(CONFIG)));
    const quiet = policy.rules.filter((rule: any) => rule.level === "None");

    for (const rule of quiet) {
      const byWho = rule.users !== undefined || rule.userGroups !== undefined;
      if (byWho) {
        // Nobody's changes are left out, only what they read
        assert.deepEqual(rule.verbs, ["get", "list", "watch"], JSON.stringify(rule));
      } else {
        // And what's left out for everyone is nothing anyone keeps
        // things in
        const resources = (rule.resources ?? []).flatMap((each: any) => each.resources);
        for (const resource of resources) {
          assert.ok(["leases", "events"].includes(resource), resource);
        }
      }
    }

    // People aren't among the ones whose reading is left out
    const groups = quiet.flatMap((rule: any) => rule.userGroups ?? []);
    assert.deepEqual(groups.sort(), ["system:nodes", "system:serviceaccounts"]);
    assert.ok(!groups.includes("system:authenticated"));
  });

  it("is kept by the API server, so a server is started with it and an agent isn't", () => {
    const server = installExec(SERVER);

    assert.match(server, /--kube-apiserver-arg=audit-policy-file=\/etc\/rancher\/k3s\/audit-policy\.yaml/);
    assert.match(server, /--kube-apiserver-arg=audit-log-path=\/var\/lib\/rancher\/k3s\/server\/logs\/audit\.log/);
    assert.match(server, /--kube-apiserver-arg=audit-log-maxage=30/);
    assert.match(server, /--kube-apiserver-arg=audit-log-maxbackup=10/);
    assert.match(server, /--kube-apiserver-arg=audit-log-maxsize=100/);
    assert.doesNotMatch(installExec(AGENT), /audit-/);
  });

  it("has its policy written before K3s is started with it, since the API server won't start without", () => {
    const names = K3sCommands.map((spec) => spec.name);
    const write = command("write-audit-policy");
    const shell = write.command.join("\n");

    assert.ok(names.indexOf("write-audit-policy") < names.indexOf("install-k3s-server"));
    assert.equal(write.skipWhen(configFrom(CONFIG), { node: SERVER }), false);
    assert.equal(write.skipWhen(configFrom(CONFIG), { node: AGENT }), true);
    assert.match(shell, /install -d -o root -g root -m 0700 \/var\/lib\/rancher\/k3s\/server\/logs/);
    assert.match(shell, /install -o root -g root -m 0600 "\$staged" \/etc\/rancher\/k3s\/audit-policy\.yaml/);
  });

  it("only restarts K3s for a changed policy when K3s is already using one", () => {
    const shell = command("write-audit-policy").command.join("\n");

    assert.match(shell, /elif \[ "\$used" = yes \] && systemctl is-active --quiet k3s; then sudo systemctl restart k3s/);
  });

  it("passes on a server whose log is being written", () => {
    const run = verifyOn({ unit: true, log: { text: "{}\n", minutesOld: 1 } });

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /the audit log is being kept/);
  });

  it("fails on a server K3s wasn't restarted on with the policy", () => {
    const run = verifyOn({ unit: false, log: { text: "{}\n", minutesOld: 1 } });

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /isn't started with an audit policy/);
  });

  it("fails when there's no log, or an empty one", () => {
    for (const log of [undefined, { text: "", minutesOld: 1 }]) {
      const run = verifyOn({ unit: true, log });

      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /is empty or missing/);
    }
  });

  it("fails when the log has gone quiet", () => {
    const run = verifyOn({ unit: true, log: { text: "{}\n", minutesOld: 90 } });

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /hasn't been written to in 15 minutes/);
  });
});
