/**
 * @file
 * Every server encrypts Secrets before they reach its datastore, a
 * server that has been running without is brought to it in the order
 * K3s wants, and the doctor checks it's on.
 *
 * The steps are shell deciding what to do from what a server says
 * about itself, so they're run here for real against stand-ins for
 * sudo, systemctl and k3s. What K3s really answers at each stage was
 * taken from a K3s v1.36.5 walked through the same steps.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { K3sCommands } from "../cli/commands/K3s.ts";
import { SECRETS_ENCRYPTION_CONFIG, SECRETS_ENCRYPTION_PROVIDER } from "../cli/commands/SecretsEncryption.ts";
import { configFrom } from "./helpers.ts";

const SERVER = { name: "server-1", address: "server-1.test", username: "someone", type: "server" };
const AGENT = { name: "agent-1", address: "agent-1.test", username: "someone", type: "agent" };
const CONFIG = { k3s: { token: "t" }, nodes: [SERVER, AGENT] };

// What "k3s secrets-encrypt status" says at each stage
const NEVER_ON = "Encryption Status: Disabled, no configuration file found\n";
const READY_FOR_A_KEY =
  "Encryption Status: Disabled\nCurrent Rotation Stage: start\nServer Encryption Hashes: All hashes match\n";
const ON_FROM_NEW =
  "Encryption Status: Enabled\nCurrent Rotation Stage: start\nServer Encryption Hashes: All hashes match\n";
const ON_AND_REWRITTEN =
  "Encryption Status: Enabled\nCurrent Rotation Stage: reencrypt_finished\nServer Encryption Hashes: All hashes match\n";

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
 * @param context
 * @returns
 */
function installExec(node: any, context: any = {}): string {
  const spec = command(node.type === "server" ? "install-k3s-server" : "install-k3s-agent");
  return spec.env(configFrom(CONFIG), { node, ...context }).INSTALL_K3S_EXEC;
}

/**
 * A stand-in server.
 *
 * - ran: whether K3s has run as a server here before
 * - flag: whether its unit starts it with secrets encryption
 * - told: whether "enable" has already written the settings file
 * - active: whether K3s is running
 * - status: what "k3s secrets-encrypt status" prints, or nothing for
 *   it failing
 * - enable, rotate: whether those are accepted
 */
interface Server {
  ran?: boolean;
  flag?: boolean;
  told?: boolean;
  active?: boolean;
  status?: string;
  enable?: boolean;
  rotate?: boolean;
}

/**
 * Run one of the steps on a stand-in server.
 *
 * The real paths are swapped for ones under a temporary directory.
 * The stand-in k3s keeps a list of what it was asked, and "enable"
 * and "rotate-keys" move it on the way the real ones do.
 *
 * @param name the step
 * @param server what's on it
 * @returns what the step printed and how it ended, and what k3s and
 *   systemctl were asked to do
 */
function runOn(name: string, server: Server) {
  const root = mkdtempSync(join(tmpdir(), "secrets-encryption-"));

  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const asked = join(root, "asked");
    const status = join(root, "status");
    const settings = join(root, "encryption-config.json");
    const token = join(root, "token");
    const unit = join(root, "k3s.service");

    if (server.ran !== false) writeFileSync(token, "t");
    if (server.told) writeFileSync(settings, "{}");
    if (server.status !== undefined) writeFileSync(status, server.status);
    writeFileSync(unit, server.flag ? "ExecStart=k3s server '--secrets-encryption'\n" : "ExecStart=k3s server\n");

    const scripts: Record<string, string> = {
      sudo: 'exec "$@"',
      // Nothing here should wait for real
      sleep: "exit 0",
      systemctl: `echo "systemctl $*" >> ${asked}; [ "$1" != is-active ] || exit ${server.active === false ? 3 : 0}`,
      k3s: [
        '[ "$1" != --version ] || { echo "k3s version v1.33.1+k3s1 (abc)"; exit 0; }',
        `echo "$2" >> ${asked}`,
        'case "$2" in',
        `  status) [ -e ${status} ] || { echo "secret-encrypt error ID 1" >&2; exit 1; }; cat ${status} ;;`,
        `  enable) ${server.enable === false ? 'echo "unknown command enable" >&2; exit 1' : `echo "{}" > ${settings}; rm -f ${status}; echo "secrets-encryption enabled"`} ;;`,
        `  rotate-keys) ${server.rotate === false ? 'echo "secret-encrypt error ID 2" >&2; exit 1' : `printf '%s' '${ON_AND_REWRITTEN.replaceAll("\n", "\\n")}' > ${status}; echo "keys rotated, reencryption finished"`} ;;`,
        "esac",
      ].join("\n"),
    };
    for (const [file, body] of Object.entries(scripts)) {
      writeFileSync(join(bin, file), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, file), 0o755);
    }

    const spec = command(name);
    const lines: string[] =
      typeof spec.command === "function" ? spec.command(configFrom(CONFIG), { node: SERVER, waitSeconds: 2 }) : spec.command;
    const shell = lines
      .join("\n")
      .replaceAll("/etc/systemd/system/k3s.service", unit)
      .replaceAll(SECRETS_ENCRYPTION_CONFIG, settings)
      .replaceAll("/var/lib/rancher/k3s/server/token", token);

    const run = spawnSync("/bin/sh", ["-c", shell], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });

    return {
      code: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
      asked: existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : [],
      saved: spec.saveToContext ? spec.saveToContext({ parsed: run.stdout }) : undefined,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("secrets encryption", () => {
  it("starts every server with it, and with a provider that isn't AES-CBC", () => {
    const exec = installExec(SERVER);

    assert.match(exec, /(^| )--secrets-encryption( |$)/);
    assert.match(exec, new RegExp(`--secrets-encryption-provider=${SECRETS_ENCRYPTION_PROVIDER}( |$)`));
    assert.equal(SECRETS_ENCRYPTION_PROVIDER, "secretbox");
  });

  it("leaves agents alone, which have no API server", () => {
    assert.doesNotMatch(installExec(AGENT), /secrets-encryption/);
    for (const name of ["prepare-secrets-encryption", "finish-secrets-encryption", "verify-secrets-encryption"]) {
      assert.equal(command(name).skipWhen(configFrom(CONFIG), { node: AGENT }), true, name);
      assert.equal(command(name).skipWhen(configFrom(CONFIG), { node: SERVER }), false, name);
    }
  });

  it("does things in the order K3s wants: told first, restarted with the flag, then the key", () => {
    const names = K3sCommands.map((spec) => spec.name);
    const at = (name: string) => names.indexOf(name);

    assert.ok(at("prepare-secrets-encryption") < at("install-k3s-server"));
    assert.ok(at("install-k3s-server") < at("wait-for-k3s"));
    assert.ok(at("verify-k3s") < at("finish-secrets-encryption"));
    assert.ok(at("finish-secrets-encryption") < at("verify-secrets-encryption"));
  });

  it("only the check is something the doctor runs", () => {
    assert.equal(command("verify-secrets-encryption").purpose, "verify");
    assert.notEqual(command("prepare-secrets-encryption").purpose, "verify");
    assert.notEqual(command("finish-secrets-encryption").purpose, "verify");
  });
});

describe("getting a server ready for secrets encryption", () => {
  it("has nothing to do on a machine K3s hasn't run on", () => {
    const run = runOn("prepare-secrets-encryption", { ran: false });

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.asked, []);
    assert.deepEqual(run.saved, { secretsEncryption: "on" });
  });

  it("has nothing to do on a server already started with it", () => {
    const run = runOn("prepare-secrets-encryption", { flag: true, status: ON_FROM_NEW });

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.asked, []);
    assert.deepEqual(run.saved, { secretsEncryption: "on" });
  });

  it("tells a server that has been running without it", () => {
    const run = runOn("prepare-secrets-encryption", { status: NEVER_ON });

    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.asked.includes("enable"));
    assert.deepEqual(run.saved, { secretsEncryption: "on" });
  });

  it("doesn't tell it twice: once told, K3s only answers with an error until it's restarted", () => {
    const run = runOn("prepare-secrets-encryption", { told: true });

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.asked, []);
    assert.deepEqual(run.saved, { secretsEncryption: "on" });
  });

  it("leaves encryption off, and says so, on a K3s too old to be told", () => {
    const run = runOn("prepare-secrets-encryption", { status: NEVER_ON, enable: false });

    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stderr, /March 2026/);
    assert.match(run.stderr, /Run the k3s bundle again/);
    assert.deepEqual(run.saved, { secretsEncryption: "off" });
  });

  it("then installs that server without the flag, which K3s wouldn't start unencrypted Secrets with", () => {
    assert.doesNotMatch(installExec(SERVER, { secretsEncryption: "off" }), /secrets-encryption/);
    assert.equal(command("finish-secrets-encryption").skipWhen(configFrom(CONFIG), { node: SERVER, secretsEncryption: "off" }), true);
    // The check still runs, and fails until a later run turns it on
    assert.equal(command("verify-secrets-encryption").skipWhen(configFrom(CONFIG), { node: SERVER, secretsEncryption: "off" }), false);
  });

  it("stops, changing nothing, when K3s can't be asked", () => {
    const unanswered = runOn("prepare-secrets-encryption", {});
    assert.equal(unanswered.code, 1);
    assert.ok(!unanswered.asked.includes("enable"));

    const stopped = runOn("prepare-secrets-encryption", { active: false });
    assert.equal(stopped.code, 1);
    assert.match(stopped.stderr, /isn't running/);
    assert.ok(!stopped.asked.includes("enable"));
  });
});

describe("encrypting the Secrets a server already held", () => {
  it("makes the key, rewrites them and restarts K3s", () => {
    const run = runOn("finish-secrets-encryption", { flag: true, status: READY_FOR_A_KEY });

    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.asked.indexOf("rotate-keys") < run.asked.indexOf("systemctl restart k3s"));
    assert.match(run.stdout, /the ones already there included/);
  });

  it("does nothing on a server that's encrypted already", () => {
    for (const status of [ON_FROM_NEW, ON_AND_REWRITTEN]) {
      const run = runOn("finish-secrets-encryption", { flag: true, status });

      assert.equal(run.code, 0, run.stderr);
      assert.ok(!run.asked.includes("rotate-keys"));
      assert.ok(!run.asked.includes("systemctl restart k3s"));
    }
  });

  it("says nothing is lost when K3s won't make the key, and doesn't restart it", () => {
    const run = runOn("finish-secrets-encryption", { flag: true, status: READY_FOR_A_KEY, rotate: false });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /Nothing is lost/);
    assert.ok(!run.asked.includes("systemctl restart k3s"));
  });

  it("stops at anything it doesn't recognise, without touching the key", () => {
    const run = runOn("finish-secrets-encryption", {
      flag: true,
      status: "Encryption Status: Disabled\nCurrent Rotation Stage: reencrypt_active\n",
    });

    assert.equal(run.code, 1);
    assert.ok(!run.asked.includes("rotate-keys"));
  });
});

describe("the doctor's check for secrets encryption", () => {
  it("passes a server that started with it, and one brought to it", () => {
    for (const status of [ON_FROM_NEW, ON_AND_REWRITTEN]) {
      const run = runOn("verify-secrets-encryption", { flag: true, status });
      assert.equal(run.code, 0, run.stderr);
    }
  });

  it("fails a server that doesn't encrypt, and says what to run", () => {
    for (const status of [NEVER_ON, READY_FOR_A_KEY]) {
      const run = runOn("verify-secrets-encryption", { status });

      assert.equal(run.code, 1);
      assert.match(run.stderr, /readable in the datastore/);
      assert.match(run.stderr, /Run the k3s bundle/);
    }
  });

  it("fails a rewrite that never finished", () => {
    const run = runOn("verify-secrets-encryption", {
      flag: true,
      status: "Encryption Status: Enabled\nCurrent Rotation Stage: reencrypt_active\nServer Encryption Hashes: All hashes match\n",
    });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /reencrypt_active/);
  });

  it("fails servers that don't agree on the key", () => {
    const run = runOn("verify-secrets-encryption", {
      flag: true,
      status: "Encryption Status: Enabled\nCurrent Rotation Stage: start\nServer Encryption Hashes: hash does not match between a and b\n",
    });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /don't agree/);
  });

  it("fails when K3s can't be asked", () => {
    assert.equal(runOn("verify-secrets-encryption", { flag: true }).code, 1);
  });
});
