/**
 * @file
 * Starting a stuck certificate again.
 *
 * The step that matters deletes things, so most of this is about what
 * it leaves alone: a certificate that's already issued, the requests
 * behind another certificate in the same namespace, and anything at
 * all when it hasn't been told which certificate is meant.
 *
 * The shell is run for real, against a stand-in kubectl that answers
 * from files and writes down what it was asked to delete. What a real
 * cert-manager does once a request is gone isn't something a stand-in
 * can say; that was tried by hand on a cluster.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CertificateReissueCommands } from "../cli/commands/CertificateReissue.ts";
import { CommandPurpose, isReadOnly, joinCommand } from "../cli/commands/Command.ts";
import type { TerminalCommandSpec } from "../cli/commands/Command.ts";
import {
  getBundle,
  getBundleCommands,
  getCheckableBundleNames,
} from "../cli/commands/bundles.ts";
import { REISSUE_CERTIFICATE_BUNDLE, readReissueArguments } from "../runners/reissueCertificate.ts";
import { loadFixtureConfig, makeTempDirectory } from "./helpers.ts";

const TARGET = { certificate: { name: "methods-tls", namespace: "cc-office" } };

/**
 * A command's shell, for a certificate.
 *
 * @param name the command
 * @param context
 * @returns
 */
function shellOf(name: string, context: object = TARGET): string {
  const command = CertificateReissueCommands.find((each) => each.name === name) as TerminalCommandSpec;
  assert.ok(command !== undefined, `there is no command called "${name}"`);

  return joinCommand(
    typeof command.command === "function" ? command.command(null as any, context, {}) : command.command,
  );
}

/**
 * What a stand-in cluster has in it.
 *
 * - ready: the certificate's Ready condition, or nothing
 * - requests: "name|certificate|ready" for each CertificateRequest
 * - challenges: "name|dnsName|state|reason" for each Challenge
 */
interface Cluster {
  ready?: string;
  requests?: string[];
  challenges?: string[];
}

/**
 * Run a command's shell against a stand-in kubectl.
 *
 * @param shell
 * @param cluster
 * @returns what it printed, how it ended, and what it deleted
 */
function runAgainst(shell: string, cluster: Cluster) {
  const directory = makeTempDirectory("certificate-reissue");
  const deleted = join(directory.path, "deleted");

  // Answers by what was asked for, which is enough to tell the four
  // questions these commands ask apart
  const kubectl = [
    "#!/bin/sh",
    'case "$*" in',
    `  "delete certificaterequests"*) echo "$3" >> ${deleted}; echo "deleted $3" ;;`,
    `  "get certificaterequests.cert-manager.io -n"*) printf '%s\\n' ${(cluster.requests ?? []).map((line) => `'${line}'`).join(" ") || "''"} ;;`,
    "  \"get certificaterequests.cert-manager.io \"*) echo 'Waiting on certificate issuance from order' ;;",
    `  "get challenges"*) printf '%s\\n' ${(cluster.challenges ?? []).map((line) => `'${line}'`).join(" ") || "''"} ;;`,
    `  "get certificate "*) printf '%s' '${cluster.ready ?? ""}' ;;`,
    "  \"wait \"*) exit 1 ;;",
    '  *) echo "unexpected: $*" >&2; exit 9 ;;',
    "esac",
  ].join("\n");

  try {
    writeFileSync(join(directory.path, "kubectl"), `${kubectl}\n`);
    chmodSync(join(directory.path, "kubectl"), 0o755);

    const result = spawnSync("/bin/sh", ["-c", shell], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory.path}:${process.env["PATH"]}` },
    });

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      deleted: existsSync(deleted) ? readFileSync(deleted, "utf8").trim().split("\n") : [],
    };
  } finally {
    directory.remove();
  }
}

// A certificate stuck the way the command is for: its request waiting
// on a challenge that was told the name doesn't exist. Beside it, an
// issued request of its own from last time, and another certificate's.
const STUCK: Cluster = {
  ready: "False",
  requests: ["methods-tls-1|methods-tls|True", "methods-tls-2|methods-tls|False", "other-tls-1|other-tls|False"],
  challenges: [
    "methods-tls-2-1234-5678|methods.example.test|pending|Waiting for HTTP-01 challenge propagation: no such host",
    "other-tls-1-1234-5678|other.example.test|pending|",
  ],
};

describe("starting a certificate again", () => {
  it("deletes its unfinished requests and nothing else", () => {
    const result = runAgainst(shellOf("delete-certificate-requests"), STUCK);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.deleted, ["methods-tls-2"]);
  });

  it("leaves a certificate that's already issued alone", () => {
    const result = runAgainst(shellOf("delete-certificate-requests"), { ...STUCK, ready: "True" });

    assert.equal(result.status, 0);
    assert.deepEqual(result.deleted, []);
    assert.match(result.stdout, /nothing to start again/);
  });

  it("deletes nothing when there's no request in progress", () => {
    const result = runAgainst(shellOf("delete-certificate-requests"), {
      ready: "False",
      requests: ["methods-tls-1|methods-tls|True"],
    });

    assert.equal(result.status, 0);
    assert.deepEqual(result.deleted, []);
  });

  it("says what the certificate was waiting on, and only that certificate", () => {
    const result = runAgainst(shellOf("show-certificate-progress"), STUCK);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /methods-tls-2: Waiting on certificate issuance/);
    assert.match(result.stdout, /methods\.example\.test: pending \(.*no such host\)/);
    assert.doesNotMatch(result.stdout, /other/);
    assert.deepEqual(result.deleted, []);
  });

  it("takes a new request as cert-manager having asked again", () => {
    const result = runAgainst(shellOf("wait-for-new-certificate-request"), STUCK);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /asked again: methods-tls-2/);
  });

  it("fails with what's still being waited on when the certificate doesn't arrive", () => {
    const result = runAgainst(shellOf("wait-for-certificate", { ...TARGET, issueTimeout: 1 }), STUCK);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /still isn't ready after 1s/);
    assert.match(result.stderr, /methods\.example\.test: pending/);
  });

  it("names the certificates that are there when the one asked for isn't", () => {
    const shell = shellOf("check-certificate");
    const directory = makeTempDirectory("certificate-missing");

    try {
      writeFileSync(
        join(directory.path, "kubectl"),
        '#!/bin/sh\ncase "$*" in "get certificate "*) exit 1 ;; *) printf "methods-tls other-tls " ;; esac\n',
      );
      chmodSync(join(directory.path, "kubectl"), 0o755);

      const result = spawnSync("/bin/sh", ["-c", shell], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${directory.path}:${process.env["PATH"]}` },
      });

      assert.equal(result.status, 1);
      assert.match(result.stderr, /The ones there are: methods-tls other-tls/);
    } finally {
      directory.remove();
    }
  });
});

describe("which certificate", () => {
  it("has to be said, by every command", () => {
    for (const command of CertificateReissueCommands) {
      assert.throws(() => shellOf(command.name, {}), /which certificate/, command.name);
    }
  });

  it("is refused before it reaches a shell when it couldn't be a name", () => {
    for (const bad of ["Methods-TLS", "methods.example.test/", "a; rm -rf /", "$(id)", "", "-n"]) {
      assert.throws(() => readReissueArguments(bad, { namespace: "cc-office" }), /can't be the name/, bad);
      assert.throws(() => shellOf("delete-certificate-requests", { certificate: { name: bad, namespace: "x" } }));
    }

    assert.throws(() => readReissueArguments("methods-tls", { namespace: "cc office" }), /can't be the name of a namespace/);
  });

  it("needs a namespace, and a wait that's a number of seconds", () => {
    assert.throws(() => readReissueArguments("methods-tls", {}), /--namespace/);
    assert.throws(() => readReissueArguments("methods-tls", { namespace: "cc-office", wait: "soon" }), /--wait/);
    assert.throws(() => readReissueArguments("methods-tls", { namespace: "cc-office", wait: "0" }), /--wait/);

    assert.deepEqual(readReissueArguments("methods-tls", { namespace: "cc-office", wait: "90" }), {
      name: "methods-tls",
      namespace: "cc-office",
      issueTimeout: 90,
    });
  });
});

describe("the reissue-certificate bundle", () => {
  it("is the commands above, and changes something in exactly one of them", async () => {
    const config = await loadFixtureConfig();
    const commands = getBundleCommands(getBundle(REISSUE_CERTIFICATE_BUNDLE)!, config);

    assert.deepEqual(
      commands.map((command) => command.name),
      CertificateReissueCommands.map((command) => command.name),
    );
    assert.deepEqual(
      commands.filter((command) => !isReadOnly(command.purpose ?? CommandPurpose.Apply)).map((command) => command.name),
      ["delete-certificate-requests"],
    );
  });

  it("isn't part of a check-up of everything, which has no certificate to ask about", () => {
    assert.ok(!getCheckableBundleNames().includes(REISSUE_CERTIFICATE_BUNDLE));
  });

  it("is valid shell", () => {
    for (const command of CertificateReissueCommands) {
      const result = spawnSync("/bin/sh", ["-n", "-c", shellOf(command.name)], { encoding: "utf8" });

      assert.equal(result.status, 0, `${command.name}: ${result.stderr}`);
    }
  });
});
