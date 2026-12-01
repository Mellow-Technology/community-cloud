/**
 * @file
 * The local-ai bundle: the models in k8s/ai/Models/, applied as one, on
 * whichever card the node it's run against has.
 *
 * What matters is that the card decides the models, that everything for
 * that card goes in, in an order where each file finds what it needs,
 * and that a node that can't serve them is told why before anything is
 * applied. Its checks are run for real against a stand-in kubectl.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, parseAllDocuments } from "yaml";

import { getBundle, getBundleCommands, getCheckableBundleNames } from "../cli/commands/bundles.ts";
import { CommandPurpose, CommandScope, CommandTarget, getCommandScope } from "../cli/commands/Command.ts";
import {
  LOCAL_AI_CARDS,
  LOCAL_AI_LABEL,
  LOCAL_AI_NAMESPACE,
  LocalAiCommands,
  chooseLocalAiCard,
} from "../cli/commands/LocalAi.ts";
import { ADD_NODE_PIPELINE } from "../runners/addNode.ts";
import { INSTALL_PIPELINE } from "../runners/install.ts";
import { GpuVendor, type VideoDevice } from "../util/types.ts";
import { REPO_ROOT, configFrom } from "./helpers.ts";

const CONFIG = configFrom({ k3s: { token: "t" }, nodes: [{ name: "gpu-1", address: "gpu-1", type: "server" }] });
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/**
 * A card, as the gpu bundle's commands describe it.
 *
 * @param vendor
 * @param memoryBytes
 * @param more
 * @returns
 */
function card(vendor: GpuVendor, memoryBytes?: number, more: Partial<VideoDevice> = {}): VideoDevice {
  return { address: "0000:01:00.0", vendor, compute: true, memoryBytes, ...more };
}

const STRIX_HALO = card(GpuVendor.Amd, 96 * GIB, { sharedMemoryBytes: 15 * GIB });
const RTX_16GB = card(GpuVendor.Nvidia, 16311 * MIB);
const RTX_8GB = card(GpuVendor.Nvidia, 8188 * MIB);

/**
 * A command, by name.
 *
 * @param name
 * @returns
 */
function command(name: string): any {
  return LocalAiCommands.find((spec) => spec.name === name)!;
}

/**
 * A node's context once its card has been chosen.
 *
 * @param cardName
 * @returns
 */
function onNode(cardName: string = "amd"): any {
  return { node: { nodeName: "gpu-1" }, localAiCard: cardName };
}

/**
 * Run a command's shell with kubectl answering as a script says.
 *
 * @param name the command
 * @param answers lines of a shell case on kubectl's arguments
 * @param context
 * @returns
 */
function runAgainst(name: string, answers: string[], context: any = onNode()) {
  const bin = mkdtempSync(join(tmpdir(), "local-ai-"));

  try {
    const kubectl = join(bin, "kubectl");
    writeFileSync(kubectl, ["#!/bin/sh", 'echo "$*" >> "$(dirname "$0")/calls"', 'case "$*" in', ...answers, "esac"].join("\n"));
    chmodSync(kubectl, 0o755);

    const built = command(name).command;
    const shell = typeof built === "function" ? built(CONFIG, context) : built;
    const run = spawnSync("/bin/sh", ["-c", Array.isArray(shell) ? shell.join("\n") : shell], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    const calls = spawnSync("cat", [join(bin, "calls")], { encoding: "utf8" }).stdout ?? "";

    return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

/**
 * What's applied for a card, as documents.
 *
 * @param cardName
 * @returns
 */
function applied(cardName: string): any[] {
  return parseAllDocuments(command("apply-local-ai").stdin(CONFIG, onNode(cardName)))
    .map((document) => document.toJS())
    .filter((document) => document !== null);
}

describe("the local-ai bundle", () => {
  const steps = getBundleCommands(getBundle("local-ai")!, CONFIG);

  it("looks at the node's GPU before choosing", () => {
    const names = steps.map((spec) => spec.name);

    for (const name of ["detect-video-hardware", "nvidia-gpu-details", "amd-gpu-details"]) {
      assert.ok(names.indexOf(name) >= 0 && names.indexOf(name) < names.indexOf("choose-local-ai-card"), name);
    }
  });

  it("only looks at the GPU, changing nothing on the node", () => {
    const before = steps.slice(0, steps.findIndex((spec) => spec.name === "choose-local-ai-card"));

    for (const spec of before) {
      assert.equal(spec.purpose, CommandPurpose.Inspect, spec.name);
    }
  });

  it("isn't part of an install or of adding a node", () => {
    assert.ok(!INSTALL_PIPELINE.includes("local-ai"));
    assert.ok(!ADD_NODE_PIPELINE.includes("local-ai"));
  });

  it("is left out of a check-up of everything, as most clusters don't have it", () => {
    assert.ok(!getCheckableBundleNames().includes("local-ai"));
  });

  it("checks everything it needs before changing anything", () => {
    const purposes = LocalAiCommands.map((spec) => spec.purpose ?? CommandPurpose.Apply);
    const first = purposes.indexOf(CommandPurpose.Apply);

    assert.ok(purposes.slice(0, first).every((purpose) => purpose === CommandPurpose.Require));
    assert.deepEqual(
      LocalAiCommands.filter((spec) => (spec.purpose ?? CommandPurpose.Apply) === CommandPurpose.Apply).map(
        (spec) => spec.name,
      ),
      ["label-local-ai-node", "apply-local-ai"],
    );
  });

  it("acts on the node it's run against, not whichever the cluster step lands on", () => {
    for (const name of ["require-local-ai-gpu", "require-local-ai-volume-here", "label-local-ai-node", "apply-local-ai"]) {
      assert.equal(command(name).runOn, CommandTarget.ControlPlane, name);
      assert.equal(getCommandScope(command(name)), CommandScope.EachNode, name);
    }
  });
});

describe("choosing the models for a card", () => {
  it("puts the large models on a Ryzen AI Max", () => {
    assert.equal(chooseLocalAiCard([STRIX_HALO]).card?.name, "amd");
  });

  it("counts what an APU borrows through GTT", () => {
    const small = card(GpuVendor.Amd, 512 * MIB, { sharedMemoryBytes: 110 * GIB });

    assert.equal(chooseLocalAiCard([small]).card?.name, "amd");
  });

  it("refuses an AMD GPU too small for the AMD models", () => {
    const { card: chosen, reason } = chooseLocalAiCard([card(GpuVendor.Amd, 16 * GIB)]);

    assert.equal(chosen, undefined);
    assert.match(reason, /Ryzen AI Max/);
  });

  it("gives a 16 GB NVIDIA card the 16 GB models, and a larger one too", () => {
    assert.equal(chooseLocalAiCard([RTX_16GB]).card?.name, "nvidia-16gb");
    assert.equal(chooseLocalAiCard([card(GpuVendor.Nvidia, 24 * GIB)]).card?.name, "nvidia-16gb");
  });

  it("gives an 8 GB NVIDIA card, or a 12 GB one, the 8 GB models", () => {
    assert.equal(chooseLocalAiCard([RTX_8GB]).card?.name, "nvidia-8gb");
    assert.equal(chooseLocalAiCard([card(GpuVendor.Nvidia, 12 * GIB)]).card?.name, "nvidia-8gb");
  });

  it("goes by the smallest of several NVIDIA cards, as the pod can't say which it gets", () => {
    assert.equal(chooseLocalAiCard([RTX_16GB, { ...RTX_8GB, address: "0000:02:00.0" }]).card?.name, "nvidia-8gb");
  });

  it("refuses an NVIDIA card under 8 GB", () => {
    const { card: chosen, reason } = chooseLocalAiCard([card(GpuVendor.Nvidia, 6 * GIB)]);

    assert.equal(chosen, undefined);
    assert.match(reason, /8 GB/);
  });

  it("refuses an NVIDIA card whose driver didn't answer", () => {
    const { card: chosen, reason } = chooseLocalAiCard([card(GpuVendor.Nvidia)]);

    assert.equal(chosen, undefined);
    assert.match(reason, /nvidia-smi/);
  });

  it("prefers the APU on a node with both", () => {
    assert.equal(chooseLocalAiCard([RTX_8GB, STRIX_HALO]).card?.name, "amd");
  });

  it("says to run it against the card's node where there's no GPU", () => {
    const { card: chosen, reason } = chooseLocalAiCard([card(GpuVendor.Nvidia, 16 * GIB, { compute: false })]);

    assert.equal(chosen, undefined);
    assert.match(reason, /node with the card/);
  });

  it("stops the bundle when there's nothing to choose", () => {
    const run = spawnSync("/bin/sh", ["-c", command("choose-local-ai-card").command(CONFIG, { videoDevices: [] })], {
      encoding: "utf8",
    });

    assert.notEqual(run.status, 0);
    assert.equal(command("choose-local-ai-card").saveToContext("", { videoDevices: [] }).localAiCard, undefined);
  });

  it("remembers what it chose for the steps after it", () => {
    const saved = command("choose-local-ai-card").saveToContext("", { videoDevices: [RTX_8GB] });

    assert.equal(saved.localAiCard, "nvidia-8gb");
  });
});

describe("what it applies", () => {
  it("uses every file in k8s/ai/Models/ for one card or another", () => {
    const files = readdirSync(join(REPO_ROOT, "k8s", "ai", "Models")).filter((file) => file.endsWith(".yaml"));
    const used = new Set(
      Object.values(LOCAL_AI_CARDS).flatMap((each) => each.manifests.map((path) => path.split("/").pop())),
    );

    assert.deepEqual([...used].sort(), files.sort());
  });

  for (const cardName of Object.keys(LOCAL_AI_CARDS)) {
    describe(`for ${cardName}`, () => {
      const documents = applied(cardName);
      const kinds = documents.map((document) => document.kind);
      const deployment = documents.find((document) => document.kind === "Deployment");
      const config = documents.find((document) => document.kind === "ConfigMap");

      it("makes the namespace first, the volume and model list before llama-swap, and the Service after it", () => {
        assert.equal(kinds[0], "Namespace");
        assert.ok(kinds.indexOf("PersistentVolumeClaim") < kinds.indexOf("Deployment"));
        assert.ok(kinds.indexOf("ConfigMap") < kinds.indexOf("Deployment"));
        assert.ok(kinds.indexOf("Deployment") < kinds.indexOf("Service"));
        assert.ok(kinds.includes("ServiceOffering"));
      });

      it("puts everything in cc-ai", () => {
        for (const document of documents.filter((each) => each.kind !== "Namespace")) {
          assert.equal(document.metadata.namespace, LOCAL_AI_NAMESPACE, document.kind);
        }
      });

      it("asks for the card its models were chosen for, on the node that's labelled", () => {
        const pod = deployment.spec.template.spec;
        const container = pod.containers[0];

        assert.equal(container.resources.limits[LOCAL_AI_CARDS[cardName as "amd"].resource], "1");
        assert.equal(pod.nodeSelector[LOCAL_AI_LABEL], "true");
      });

      it("pins its image by tag and digest", () => {
        assert.match(deployment.spec.template.spec.containers[0].image, /:v\d+-[a-z0-9]+-b\d+@sha256:[0-9a-f]{64}$/);
      });

      it("has a model list llama-swap can read, whose models fit the pool and are all preloaded or known", () => {
        const swap = parse(config.data["config.yaml"]);
        const pool = swap.routing.router.settings.capacity.pools.gpu;

        for (const [id, model] of Object.entries<any>(swap.models)) {
          assert.ok(model.capacities.gpu <= pool, `${id} takes more than the pool`);
          assert.match(model.cmd, /\$\{(server|cpu)\}/, id);
        }
        for (const id of swap.hooks.on_startup.preload) {
          assert.ok(id in swap.models, `${id} is preloaded but not listed`);
        }
      });

      it("preloads models that fit the card together", () => {
        const swap = parse(config.data["config.yaml"]);
        const preloaded = swap.hooks.on_startup.preload.reduce(
          (total: number, id: string) => total + swap.models[id].capacities.gpu,
          0,
        );

        assert.ok(preloaded <= swap.routing.router.settings.capacity.pools.gpu);
      });
    });
  }

  it("runs NVIDIA's under its runtime, and AMD's without one", () => {
    const nvidia = applied("nvidia-8gb").find((document) => document.kind === "Deployment");
    const amd = applied("amd").find((document) => document.kind === "Deployment");

    assert.equal(nvidia.spec.template.spec.runtimeClassName, "nvidia");
    assert.equal(amd.spec.template.spec.runtimeClassName, undefined);
  });

  it("keeps the embedding and reranking models off a small card", () => {
    for (const cardName of ["nvidia-8gb", "nvidia-16gb"]) {
      const swap = parse(applied(cardName).find((document) => document.kind === "ConfigMap").data["config.yaml"]);

      for (const id of ["qwen3-embedding", "bge-reranker"]) {
        assert.equal(swap.models[id].capacities.gpu, 0, `${cardName} ${id}`);
        assert.match(swap.models[id].cmd, /\$\{cpu\}/);
      }
      assert.match(swap.macros.cpu, /-dev none/);
    }
  });
});

describe("its checks", () => {
  it("goes ahead where the node offers its card", () => {
    const run = runAgainst("require-local-ai-gpu", [`  *"get node gpu-1"*) printf '4' ;;`], onNode("nvidia-16gb"));

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /gpu-1 offers 4 nvidia\.com\/gpu/);
    assert.match(run.calls, /nvidia\\\.com\/gpu/);
  });

  it("says which vendor's bundle to run where it doesn't", () => {
    const amd = runAgainst("require-local-ai-gpu", [`  *"get node"*) printf '' ;;`], onNode("amd"));
    const nvidia = runAgainst("require-local-ai-gpu", [`  *"get node"*) printf '' ;;`], onNode("nvidia-8gb"));

    assert.notEqual(amd.status, 0);
    assert.match(amd.stderr, /amd bundle/);
    assert.notEqual(nvidia.status, 0);
    assert.match(nvidia.stderr, /nvidia bundle/);
  });

  it("says to install Cirrus where there's no ServiceOffering", () => {
    const run = runAgainst("require-service-offerings", ['  *"get crd"*) exit 1 ;;']);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /cirrus bundle/);
  });

  it("goes ahead where there's no volume yet, or it's on this node", () => {
    assert.equal(runAgainst("require-local-ai-volume-here", ['  *"get pvc"*) exit 1 ;;']).status, 0);
    assert.equal(runAgainst("require-local-ai-volume-here", [`  *"get pvc"*) printf 'gpu-1' ;;`]).status, 0);
  });

  it("explains how to move the models where the volume is on another node", () => {
    const run = runAgainst("require-local-ai-volume-here", [`  *"get pvc"*) printf 'gpu-2' ;;`]);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /on gpu-2/);
    assert.match(run.stderr, /delete pvc models/);
  });

  it("labels this node and takes the label off the one that had it", () => {
    const run = runAgainst("label-local-ai-node", [`  *"get nodes"*) printf 'gpu-2 gpu-1' ;;`]);

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.calls, new RegExp(`label node gpu-2 ${LOCAL_AI_LABEL}-`));
    assert.doesNotMatch(run.calls, new RegExp(`label node gpu-1 ${LOCAL_AI_LABEL}-`));
    assert.match(run.calls, new RegExp(`label node gpu-1 ${LOCAL_AI_LABEL}=true`));
  });

  it("names the models llama-swap lists", () => {
    const run = runAgainst("verify-local-ai-models", [
      `  *"get --raw"*) printf '%s' '{"data":[{"id":"qwen3-embedding","name":"Qwen3 Embedding"},{"id":"gemma-4"}]}' ;;`,
    ]);

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /llama-swap has: qwen3-embedding gemma-4/);
  });

  it("fails, pointing at the logs, when llama-swap doesn't answer", () => {
    const run = runAgainst("verify-local-ai-models", ['  *"get --raw"*) exit 1 ;;']);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /logs deployment\/models/);
  });

  it("doesn't wait on the rollout when told not to", () => {
    assert.match(command("wait-for-local-ai").command(CONFIG, { noWaiting: true }), /--timeout=1s/);
  });
});
