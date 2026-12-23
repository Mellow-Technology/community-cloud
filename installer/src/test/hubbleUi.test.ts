/**
 * @file
 * Hubble UI, installed stopped and started on demand.
 *
 * Two things here fail quietly. Values that stop saying "no replicas"
 * put several hundred megabytes back on every cluster at its next
 * Cilium upgrade, with nothing to notice it by. And values that turn
 * Hubble UI off altogether, which looks like the tidier way to save
 * the memory, leave the command below with nothing to start.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

import { CommandPurpose, isReadOnly, joinCommand } from "../cli/commands/Command.ts";
import type { TerminalCommandSpec } from "../cli/commands/Command.ts";
import { HUBBLE_UI, HubbleUiCommands, buildHubbleUiPortForward } from "../cli/commands/HubbleUi.ts";
import { getBundle, getBundleCommands, getCheckableBundleNames } from "../cli/commands/bundles.ts";
import { HUBBLE_UI_BUNDLE } from "../runners/hubbleUi.ts";
import { renderInstallerFile } from "../util/template.ts";
import { loadFixtureConfig } from "./helpers.ts";

/**
 * A command, by name.
 *
 * @param name
 * @returns
 */
function find(name: string): TerminalCommandSpec {
  const command = HubbleUiCommands.find((each) => each.name === name) as TerminalCommandSpec;
  assert.ok(command !== undefined, `there is no command called "${name}"`);

  return command;
}

/**
 * A command's shell, for a run that starts it or stops it.
 *
 * @param name
 * @param context
 * @returns
 */
function shellOf(name: string, context: object = {}): string {
  const { command } = find(name);

  return joinCommand(typeof command === "function" ? command(null as any, context, {}) : command);
}

describe("Cilium's values", () => {
  it("install Hubble UI, with no replicas, and leave the relay running", async () => {
    const config = await loadFixtureConfig();
    const { hubble } = parse(
      renderInstallerFile(config, "embed://networking/cilium/Cilium.values.yaml", { templateNamespace: "kube-system" }),
    );

    // Installed, so there's a Deployment to scale
    assert.equal(hubble.ui.enabled, true);
    assert.equal(hubble.ui.replicas, 0);

    // What Meteorologist's network map talks to
    assert.equal(hubble.relay.enabled, true);
    assert.equal(hubble.relay.replicas, undefined);
  });
});

describe("the hubble-ui commands", () => {
  it("scale it to one unless told to stop, and then to none", () => {
    assert.match(shellOf("scale-hubble-ui"), /scale deployment hubble-ui -n kube-system --replicas=1 /);
    assert.match(shellOf("scale-hubble-ui", { hubbleUi: "start" }), /--replicas=1 /);
    assert.match(shellOf("scale-hubble-ui", { hubbleUi: "stop" }), /--replicas=0 /);
  });

  it("wait for it only when starting", () => {
    const { skipWhen } = find("wait-for-hubble-ui");

    assert.equal(skipWhen!(null, { hubbleUi: "stop" }), true);
    assert.equal(skipWhen!(null, { hubbleUi: "start" }), false);
    assert.equal(skipWhen!(null, {}), false);
  });

  it("change something in exactly one step", async () => {
    const config = await loadFixtureConfig();
    const commands = getBundleCommands(getBundle(HUBBLE_UI_BUNDLE)!, config);

    assert.deepEqual(
      commands.filter((command) => !isReadOnly(command.purpose ?? CommandPurpose.Apply)).map((command) => command.name),
      ["scale-hubble-ui"],
    );
  });

  it("are valid shell", () => {
    for (const command of HubbleUiCommands) {
      for (const context of [{}, { hubbleUi: "stop" }]) {
        const result = spawnSync("/bin/sh", ["-n", "-c", shellOf(command.name, context)], { encoding: "utf8" });

        assert.equal(result.status, 0, `${command.name}: ${result.stderr}`);
      }
    }
  });

  it("aren't part of a check-up of everything, since a cluster without Hubble UI is a fine one", () => {
    assert.ok(!getCheckableBundleNames().includes(HUBBLE_UI_BUNDLE));
  });

  it("reach it through its Service, which is on port 80", () => {
    assert.equal(buildHubbleUiPortForward(12000), `kubectl port-forward -n kube-system service/${HUBBLE_UI} 12000:80`);
  });
});
