/**
 * @file
 * Upgrading a node's operating system.
 *
 * What matters is mostly order, and what's refused: one node at a
 * time, servers last, databases into maintenance before the drain that
 * would otherwise wait on them, nothing put back before the node is
 * really on its new boot. The shell itself is run against a stand-in
 * for kubectl where its logic is worth checking, and all of it has been
 * run on real machines.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CommandSpec, TerminalCommandSpec, joinCommand } from "../cli/commands/Command.ts";
import {
  ContainerSignalsCommands,
  OsUpdatesCommands,
  OsUpgradeCheckCommands,
  OsUpgradeCommands,
  OsUpgradeFinishCommands,
  OsUpgradePrepareCommands,
  UPGRADE_ANNOTATION,
  describeOsState,
  parseOsState,
} from "../cli/commands/OsUpgrade.ts";
import { getBundle, getBundleCommands, getCheckableBundleNames } from "../cli/commands/bundles.ts";
import { buildPlan } from "../pipeline/plan.ts";
import { ADD_NODE_PIPELINE } from "../runners/addNode.ts";
import { INSTALL_PIPELINE } from "../runners/install.ts";
import { paperFleet } from "../pipeline/fleet.ts";
import {
  UPGRADE_CHECK_PIPELINE,
  UPGRADE_FINISH_PIPELINE,
  UPGRADE_PIPELINE,
  orderForUpgrade,
  waitForRestart,
} from "../runners/upgradeOs.ts";
import { configFrom, makeTempDirectory, withoutConsole } from "./helpers.ts";

const CONFIG = configFrom({
  k3s: { token: "t" },
  nodes: [
    { name: "one", address: "one", type: "server" },
    { name: "two", address: "two", type: "agent" },
    { name: "three", address: "three", type: "agent" },
  ],
});

const CONTEXT = {
  nodeName: "two",
  node: { name: "two", type: "agent" },
  osBootId: "new-boot",
  osUpgradeRecord: {
    databases: ["office/db"],
    unready: ["Deployment team/broken"],
    denials: ["ptrace cri-containerd.apparmor.d"],
    nvidia: true,
  },
};

function find(commands: CommandSpec[], name: string): any {
  const found = commands.find((command) => command.name === name);
  assert.ok(found !== undefined, `there is no command called "${name}"`);
  return found;
}

function shellOf(command: TerminalCommandSpec, context: object = CONTEXT): string {
  const text = typeof command.command === "function" ? command.command(CONFIG, context, {}) : command.command;
  return joinCommand(text);
}

/**
 * Run a command's shell with stand-ins for the programs it calls.
 */
function runWith(programs: Record<string, string>, shell: string) {
  const directory = makeTempDirectory("os-upgrade");

  try {
    for (const [name, body] of Object.entries(programs)) {
      writeFileSync(join(directory.path, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(directory.path, name), 0o755);
    }
    return spawnSync("/bin/sh", ["-c", shell], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory.path}:${process.env["PATH"]}` },
    });
  } finally {
    directory.remove();
  }
}

describe("the order an upgrade goes in", () => {
  it("leaves servers until last", () => {
    assert.deepEqual(orderForUpgrade(CONFIG, ["one", "two", "three"]), ["two", "three", "one"]);
  });

  it("puts databases into maintenance before draining, and drains before installing", () => {
    const plan = buildPlan(
      CONFIG,
      [...UPGRADE_CHECK_PIPELINE, ...UPGRADE_PIPELINE, ...UPGRADE_FINISH_PIPELINE].join(","),
      paperFleet(CONFIG, ["two"]),
    );
    const order = [
      "check-other-nodes",
      "download-updates",
      "take-out-of-service",
      "start-database-maintenance",
      "drain-node",
      "install-updates",
      "install-gpu-module",
      "restart-node",
      "wait-for-node",
      "put-back-in-service",
      "end-database-maintenance",
      "wait-for-workloads",
      "verify-databases",
      "finish-upgrade",
    ];
    const names = plan.steps.map((step) => step.command.name);

    assert.deepEqual(names.filter((name) => order.includes(name)), order);
    assert.equal(names.at(-1), "finish-upgrade", "the note comes off once every check has passed");
  });

  it("asks a check-up about updates, and not about an upgrade", () => {
    const checked = getCheckableBundleNames().filter((name) => name.startsWith("os-"));
    assert.deepEqual(checked, ["os-updates"]);
  });
});

describe("what a node says about its operating system", () => {
  const state = parseOsState(
    [
      "release Ubuntu 26.04.1 LTS",
      "kernel 7.0.0-22-generic",
      "boot 1234",
      "package linux-image-generic",
      "package openssl",
      "security 1",
      "held docker.io",
      "restart needed",
      "denied ptrace cri-containerd.apparmor.d",
    ].join("\n"),
  );

  it("is read", () => {
    assert.deepEqual(state, {
      release: "Ubuntu 26.04.1 LTS",
      kernel: "7.0.0-22-generic",
      bootId: "1234",
      packages: ["linux-image-generic", "openssl"],
      security: 1,
      held: ["docker.io"],
      restartNeeded: true,
      nvidia: false,
      driverless: "",
      denials: ["ptrace cri-containerd.apparmor.d"],
    });
  });

  it("is said in a line", () => {
    assert.equal(
      describeOsState(state),
      "Ubuntu 26.04.1 LTS, kernel 7.0.0-22-generic: 2 updates, 1 of them security; needs restarting for what's already installed; held back: docker.io",
    );
  });
});

describe("what installs itself", () => {
  it("leaves out the kernel and drivers, as unattended-upgrades matches names", () => {
    const { stdin } = find(OsUpdatesCommands, "configure-unattended-upgrades");
    const held = [...stdin.matchAll(/^ {2}"(.*)";$/gm)].map((match) => new RegExp(`^(?:${match[1]})`));
    const isHeld = (name: string) => held.some((pattern) => pattern.test(name));

    for (const name of ["linux-image-7.0.0-48-generic", "nvidia-driver-595", "libnvidia-compute-595", "containerd.io", "dnclient"]) {
      assert.ok(isHeld(name), name);
    }
    for (const name of ["openssl", "libc6", "openssh-server", "util-linux"]) {
      assert.ok(!isHeld(name), name);
    }
  });
});

describe("a kernel that stops containers signalling", () => {
  const verify = shellOf(find(ContainerSignalsCommands, "verify-container-signals"))
    // Stand-ins for what's read off the node itself
    .replace("$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_unconfined 2>/dev/null)", "1")
    .replace("/etc/apparmor.d/cri-containerd.apparmor.d", "/nonexistent");
  const on = (kernel: string, containerd: string) =>
    runWith(
      { uname: `echo ${kernel}`, sudo: `echo 'containerd github.com/k3s-io/containerd/v2 v${containerd}-k3s1 abc'` },
      verify,
    ).status;

  it("is told from one that doesn't, and a containerd that's fixed", () => {
    assert.equal(on("7.0.0-48-generic", "2.3.7"), 1);
    assert.equal(on("7.0.0-48-generic", "2.4.2"), 1);
    assert.equal(on("7.1.0-5-generic", "2.2.10"), 1);

    assert.equal(on("7.0.0-22-generic", "2.3.7"), 0);
    assert.equal(on("6.8.0-41-generic", "2.3.7"), 0);
    assert.equal(on("7.0.0-48-generic", "2.3.8"), 0);
    assert.equal(on("7.0.0-48-generic", "2.3.10"), 0);
    assert.equal(on("7.0.0-48-generic", "2.4.3"), 0);
  });

  it("says when a profile written by hand has outlived the fix, without failing", () => {
    const profile = makeTempDirectory("own-profile");

    try {
      const path = join(profile.path, "cri-containerd.apparmor.d");
      writeFileSync(path, "signal (send,receive) peer=cri-containerd.apparmor.d//&unconfined,\n");

      const withOwnProfile = shellOf(find(ContainerSignalsCommands, "verify-container-signals"))
        .replace("$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_unconfined 2>/dev/null)", "1")
        .replaceAll("/etc/apparmor.d/cri-containerd.apparmor.d", path);
      const said = (kernel: string, containerd: string) =>
        runWith(
          { uname: `echo ${kernel}`, sudo: `echo 'containerd github.com/k3s-io/containerd/v2 v${containerd}-k3s1 abc'` },
          withOwnProfile,
        );

      // A containerd with the fix: the file is only in the way
      for (const fixed of ["2.3.8", "2.3.10", "2.4.3"]) {
        const result = said("7.0.0-48-generic", fixed);
        assert.equal(result.status, 0, fixed);
        assert.match(result.stdout, /is still here from before/, fixed);
        assert.match(result.stdout, /sudo rm /, fixed);
      }

      // One without: the file is what's keeping Postgres running
      for (const unfixed of ["2.3.7", "2.4.2", "2.2.10"]) {
        const result = said("7.0.0-48-generic", unfixed);
        assert.equal(result.status, 0, unfixed);
        assert.match(result.stdout, /Nothing known to be wrong/, unfixed);
      }
    } finally {
      profile.remove();
    }
  });

  it("says nothing about a profile on a node that has none of its own", () => {
    const result = runWith(
      { uname: "echo 7.0.0-48-generic", sudo: "echo 'containerd github.com/k3s-io/containerd/v2 v2.3.8-k3s1 abc'" },
      verify,
    );

    assert.equal(result.status, 0);
    assert.match(result.stdout, /Nothing known to be wrong/);
  });

  it("is checked once K3s has been installed, so the upgrade that fixes it is reached", () => {
    // install and add-node run os-updates first. A node failing it
    // there would stop before the k3s bundle could put it right
    const names = (bundle: string) => getBundleCommands(getBundle(bundle)!, CONFIG).map((command) => command.name);

    assert.ok(!names("os-updates").includes("verify-container-signals"));
    assert.equal(names("k3s").at(-1), "verify-container-signals");
    for (const pipeline of [INSTALL_PIPELINE, ADD_NODE_PIPELINE]) {
      assert.ok(pipeline.indexOf("os-updates") < pipeline.indexOf("k3s"));
    }
  });

  it("says where the release comes from", () => {
    assert.match(verify, /k3s\.version/);
    assert.match(verify, /v1\.36\.8\+k3s1/);
  });
});

describe("whether a node can be spared", () => {
  const otherNodes = shellOf(find(OsUpgradeCheckCommands, "check-other-nodes"));

  it("goes ahead when the only one down is itself", () => {
    const result = runWith({ kubectl: "printf 'one||True\\ntwo|true|False\\nthree||True\\n'" }, otherNodes);
    assert.equal(result.status, 0, result.stderr);
  });

  it("stops when another is cordoned or down", () => {
    const result = runWith({ kubectl: "printf 'one|true|True\\ntwo||True\\nthree||Unknown\\n'" }, otherNodes);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /one\nthree/);
  });

  const unready = shellOf(find(OsUpgradeCheckCommands, "find-unready-workloads"));
  const workloads = (rows: string, databases = "") =>
    `case "$*" in *cnpg*) printf '${databases}' ;; *) printf '${rows}' ;; esac`;

  it("lists what has fewer pods than it asks for", () => {
    const result = runWith(
      {
        kubectl: workloads(
          "Deployment|team/fine|2|2||\\nDeployment|team/broken|1|||\\nDeployment|team/off|0|||\\nDaemonSet|kube-system/agent|||3|2\\n",
          "Cluster|office/db|1|1\\nCluster|team/db|1|\\n",
        ),
      },
      unready,
    );
    assert.deepEqual(result.stdout.trim().split("\n"), [
      "Cluster team/db",
      "DaemonSet kube-system/agent",
      "Deployment team/broken",
    ]);
  });

  it("stops when SeaweedFS is missing a master", () => {
    const result = runWith({ kubectl: workloads("StatefulSet|seaweedfs/seaweed-master|3|2||\\n") }, unready);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /seaweedfs\/seaweed-master/);
  });

  it("stops when the API can't be asked, and doesn't take that for all being well", () => {
    assert.equal(runWith({ kubectl: "exit 1" }, unready).status, 1);
  });
});

describe("a node somebody else cordoned", () => {
  const check = find(OsUpgradeCheckCommands, "check-upgrade-under-way");
  const kubectl = (cordoned: string, record: string) =>
    `case "$*" in *unschedulable*) printf '${cordoned}' ;; *) printf '%s' '${record}' ;; esac`;

  it("is left alone", () => {
    const result = runWith({ kubectl: kubectl("true", "") }, shellOf(check));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Somebody took it out of service/);
  });

  it("is carried on with when it was an upgrade", async () => {
    const record = { databases: ["office/db"], unready: ["Deployment a/b"], denials: [], nvidia: true };
    const result = runWith({ kubectl: kubectl("true", JSON.stringify(record)) }, shellOf(check));
    assert.equal(result.status, 0, result.stderr);

    const learned = await withoutConsole(() => check.saveToContext({ parsed: result.stdout }, CONTEXT));
    assert.deepEqual(learned, { osUpgradeResuming: true, osUpgradeRecord: record });
  });

  it("is told apart by a note written with the cordon", () => {
    const shell = shellOf(find(OsUpgradePrepareCommands, "take-out-of-service"));
    const patch = execFileSync("/bin/sh", ["-c", shell.replace(/^kubectl .* -p /, "printf %s ")], { encoding: "utf8" });
    const parsed = JSON.parse(patch);

    assert.equal(parsed.spec.unschedulable, true);
    assert.deepEqual(JSON.parse(parsed.metadata.annotations[UPGRADE_ANNOTATION]), CONTEXT.osUpgradeRecord);
  });
});

describe("the checks afterwards", () => {
  it("don't take a node's last word before it went down for it being back", () => {
    const shell = shellOf(find(OsUpgradeFinishCommands, "wait-for-node"))
      .replaceAll("sleep 5", "true")
      .replaceAll("sleep 1", "true");
    const kubectl = (boot: string) => `case "$*" in *bootID*) printf '${boot}|True' ;; esac`;

    assert.equal(runWith({ kubectl: kubectl("new-boot") }, shell).status, 0);
    assert.equal(runWith({ kubectl: kubectl("old-boot") }, shell).status, 1);
  });

  it("only wait for what worked before", () => {
    const shell = shellOf(find(OsUpgradeFinishCommands, "wait-for-workloads")).replaceAll("sleep 10", "true");
    const kubectl = (rows: string) => `case "$*" in *cnpg*) exit 1 ;; *) printf '${rows}' ;; esac`;

    assert.equal(runWith({ kubectl: kubectl("Deployment|team/broken|1|||\\n") }, shell).status, 0);

    const result = runWith({ kubectl: kubectl("Deployment|team/other|1|||\\n") }, shell);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Deployment team\/other/);
  });

  it("stop for a kind of denial that's new, and not for one that isn't", () => {
    const shell = shellOf(find(OsUpgradeFinishCommands, "verify-nothing-new-denied"));
    const line = (operation: string) =>
      `audit: apparmor="DENIED" operation="${operation}" class="signal" profile="cri-containerd.apparmor.d" pid=1`;
    const log = (operation: string) => ({ sudo: `echo '${line(operation)}'` });

    assert.equal(runWith(log("ptrace"), shell).status, 0);
    const result = runWith(log("signal"), shell);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /denied signal cri-containerd.apparmor.d/);
  });
});

describe("a new kernel and the NVIDIA driver", () => {
  const shell = shellOf(find(OsUpgradeCommands, "install-gpu-module"));

  // A node on 7.0.0-48 with 7.0.0-56 installed beside it. A kernel
  // has its module once a file named for it is in the stand-ins'
  // directory, which is what installing or building one leaves there.
  const here = '"$(dirname "$0")"';
  const node = (
    packages: { drivers?: string[]; images?: string[]; available?: string[]; dkms?: boolean; built?: boolean } = {},
  ) => {
    const listed = (names: string[] = []) => names.map((name) => `ii  ${name}\\n`).join("");
    const bringsModule = "linux-modules-nvidia-580-open-generic|linux-modules-nvidia-580-open-7.0.0-56-generic";

    return {
      "nvidia-smi": "exit 0",
      uname: "echo 7.0.0-48-generic",
      "linux-version": 'case "$1" in list) printf "7.0.0-48-generic\\n7.0.0-56-generic\\n" ;; sort) cat ;; esac',
      modinfo: packages.built === true ? "exit 0" : `[ -e ${here}/module-"$2" ]`,
      "dpkg-query": `case "$4" in "nvidia-driver-*") printf '${listed(packages.drivers)}' ;; "linux-image-*") printf '${listed(packages.images)}' ;; esac`,
      "apt-cache": `case "$2" in ${[...(packages.available ?? []), "nothing"].join("|")}) exit 0 ;; *) exit 1 ;; esac`,
      sudo: 'exec env "$@"',
      "apt-get": `for last; do :; done; case "$last" in ${bringsModule}) touch ${here}/module-7.0.0-56-generic ;; esac`,
      dkms:
        packages.dkms === true
          ? `case "$1" in status) echo "nvidia/580.196.07, 7.0.0-48-generic, x86_64: installed" ;; autoinstall) touch ${here}/module-"$3" ;; esac`
          : "exit 0",
    };
  };

  it("is installed between the updates and the restart", () => {
    const names = OsUpgradeCommands.map((command) => command.name);
    assert.deepEqual(names, ["install-updates", "install-gpu-module", "restart-node"]);
  });

  it("is left alone on a node with no NVIDIA driver", () => {
    const { "nvidia-smi": _, ...without } = node();
    const result = runWith(without, shell);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /No NVIDIA driver/);
  });

  it("is left alone when the kernel already has its module", () => {
    const result = runWith(node({ built: true }), shell);

    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /Installed|Built/);
    assert.match(result.stdout, /7\.0\.0-56-generic has its NVIDIA module/);
  });

  it("installs the package that follows the kernels, of the driver the node has", () => {
    const result = runWith(
      node({
        drivers: ["nvidia-driver-580-open"],
        images: ["linux-image-generic", "linux-image-7.0.0-48-generic"],
        available: ["linux-modules-nvidia-580-open-generic", "linux-modules-nvidia-580-open-7.0.0-56-generic"],
      }),
      shell,
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Installed linux-modules-nvidia-580-open-generic/);
    // The follower brought it, so the one for this kernel isn't asked for by name
    assert.doesNotMatch(result.stdout, /Installed linux-modules-nvidia-580-open-7\.0\.0-56-generic/);
  });

  it("installs the one for this kernel where nothing follows them", () => {
    const result = runWith(
      node({
        drivers: ["nvidia-driver-580-open"],
        images: ["linux-image-7.0.0-48-generic", "linux-image-7.0.0-56-generic"],
        available: ["linux-modules-nvidia-580-open-7.0.0-56-generic"],
      }),
      shell,
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Installed linux-modules-nvidia-580-open-7\.0\.0-56-generic/);
  });

  it("builds it where the driver is DKMS's", () => {
    const result = runWith(node({ drivers: ["nvidia-driver-580-open"], dkms: true }), shell);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Built the NVIDIA module for 7\.0\.0-56-generic/);
  });

  it("stops before the restart when there's no module to be had", () => {
    const result = runWith(node({ drivers: ["nvidia-driver-580-open"] }), shell);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /hasn't been restarted/);
    assert.match(result.stderr, /linux-modules-nvidia-580-open-7\.0\.0-56-generic/);
  });

  it("is a reason to upgrade a node with nothing else to install", () => {
    const state = parseOsState(["kernel 7.0.0-48-generic", "driverless 7.0.0-48-generic"].join("\n"));

    assert.equal(state.driverless, "7.0.0-48-generic");
    assert.match(describeOsState(state), /kernel 7\.0\.0-48-generic has no NVIDIA module/);
  });
});

describe("waiting for a restart", () => {
  const answering = (...boots: (string | Error)[]) => async () => {
    const boot = boots.length > 1 ? boots.shift()! : boots[0]!;
    if (boot instanceof Error) {
      throw boot;
    }
    return { exec: async () => ({ stdout: `${boot}\n` }), disconnect: async () => {} };
  };

  it("goes on past the old boot still answering, and it not answering", async () => {
    assert.equal(await waitForRestart(answering("old", new Error("refused"), "new"), "old", 1000, 1), "new");
  });

  it("tells a node that never went down from one that never came back", async () => {
    await assert.rejects(waitForRestart(answering("old"), "old", 20, 1), /told to restart and hasn't/);
    await assert.rejects(waitForRestart(answering(new Error("refused")), "old", 20, 1), /hasn't answered/);
  });
});
