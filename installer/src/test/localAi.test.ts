/**
 * @file
 * The local-ai bundle: the models in k8s/ai/Models/, applied as one, for
 * the node it's run against, with the router in front of every node's.
 *
 * What matters is that the card decides the models, that everything for
 * that card goes in, in an order where each file finds what it needs,
 * that each node's llama-swap is its own and the router knows them all,
 * that the one from before each node had its own is moved over without
 * losing its weights, and that a node that can't serve them is told why
 * before anything is applied. Its checks are run for real against a
 * stand-in kubectl.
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
  LOCAL_AI_MODELS_ANNOTATION,
  LOCAL_AI_NAMESPACE,
  LOCAL_AI_NODE_LABEL,
  LocalAiCommands,
  chooseLocalAiCard,
  localAiInstance,
  localAiModelIds,
  localAiRouterNode,
  routeLocalAiModels,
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
function applied(cardName: string, more: any = {}): any[] {
  return parseAllDocuments(command("apply-local-ai").stdin(CONFIG, { ...onNode(cardName), ...more }))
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
      ["retire-legacy-local-ai", "replace-waiting-local-ai-volume", "label-local-ai-node", "apply-local-ai"],
    );
  });

  it("acts on the node it's run against, not whichever the cluster step lands on", () => {
    for (const name of [
      "require-local-ai-gpu",
      "survey-local-ai",
      "require-local-ai-room",
      "retire-legacy-local-ai",
      "replace-waiting-local-ai-volume",
      "label-local-ai-node",
      "apply-local-ai",
      "wait-for-local-ai",
      "verify-local-ai-models",
    ]) {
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

      it("asks for the card its models were chosen for, on the node it's run against", () => {
        const pod = deployment.spec.template.spec;
        const container = pod.containers[0];

        assert.equal(container.resources.limits[LOCAL_AI_CARDS[cardName as "amd"].resource], "1");
        assert.deepEqual(pod.nodeSelector, { "kubernetes.io/hostname": "gpu-1" });
      });

      it("gives the node a llama-swap, model list, volume and Service of its own", () => {
        const service = documents.find((each) => each.kind === "Service");
        const volume = documents.find((each) => each.kind === "PersistentVolumeClaim");
        const pod = deployment.spec.template.spec;

        assert.equal(deployment.metadata.name, "models-gpu-1");
        assert.equal(config.metadata.name, "models-gpu-1");
        assert.equal(volume.metadata.name, "models-gpu-1");
        assert.equal(pod.volumes.find((each: any) => each.name === "config").configMap.name, "models-gpu-1");
        assert.equal(pod.volumes.find((each: any) => each.name === "models").persistentVolumeClaim.claimName, "models-gpu-1");
        assert.equal(service.metadata.name, "models-gpu-1");
        assert.deepEqual(service.spec.selector, deployment.spec.selector.matchLabels);
        assert.deepEqual(deployment.spec.template.metadata.labels, deployment.spec.selector.matchLabels);
        assert.equal(service.metadata.labels[LOCAL_AI_NODE_LABEL], "gpu-1");
        assert.equal(
          service.metadata.annotations[LOCAL_AI_MODELS_ANNOTATION],
          localAiModelIds(CONFIG, LOCAL_AI_CARDS[cardName as "amd"]).join(","),
        );
      });

      it("puts the router in front of it, and the models Service in front of the router", () => {
        const router = documents.find((each) => each.kind === "Deployment" && each.metadata.name === "models");
        const routerConfig = parse(
          documents.find((each) => each.kind === "ConfigMap" && each.metadata.name === "models").data["config.yaml"],
        );
        const front = documents.find((each) => each.kind === "Service" && each.metadata.name === "models");

        assert.deepEqual(front.spec.selector, router.spec.selector.matchLabels);
        assert.notDeepEqual(front.spec.selector, deployment.spec.selector.matchLabels);
        assert.deepEqual(routerConfig.models, {});
        assert.deepEqual(Object.keys(routerConfig.peers), ["gpu-1"]);
        assert.equal(routerConfig.peers["gpu-1"].proxy, "http://models-gpu-1.cc-ai.svc.cluster.local");
        assert.deepEqual(routerConfig.peers["gpu-1"].models, localAiModelIds(CONFIG, LOCAL_AI_CARDS[cardName as "amd"]));
        assert.match(router.spec.template.spec.containers[0].image, /:v\d+-cpu-b\d+-non-root@sha256:[0-9a-f]{64}$/);
        assert.equal(router.spec.template.spec.containers[0].resources.limits["nvidia.com/gpu"], undefined);
      });

      it("pins its image by tag and digest", () => {
        assert.match(deployment.spec.template.spec.containers[0].image, /:v\d+-[a-z0-9]+-b\d+(-gufo[\d.]+)?@sha256:[0-9a-f]{64}$/);
      });

      it("has a model list llama-swap can read, whose models fit the pool and are all preloaded or known", () => {
        const swap = parse(config.data["config.yaml"]);
        const pool = swap.routing.router.settings.capacity.pools.gpu;

        for (const [id, model] of Object.entries<any>(swap.models)) {
          assert.ok(model.capacities.gpu <= pool, `${id} takes more than the pool`);
          assert.match(model.cmd, /\$\{(server|cpu|gufo)\}/, id);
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

  it("finds nothing to move, and gives the node a volume of its own, on a cluster new to it", () => {
    const run = runAgainst("survey-local-ai", ['  *"get deployment"*) exit 1 ;;', '  *"get pvc"*) exit 1 ;;', '  *"get service"*) ;;']);
    const saved = command("survey-local-ai").saveToContext({ stdout: run.stdout }, onNode());

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(saved, {
      localAiPeers: [],
      localAiCreated: undefined,
      localAiLegacy: false,
      localAiVolume: "models-gpu-1",
    });
  });

  it("moves the old llama-swap over on its own node, keeping its volume", () => {
    const run = runAgainst("survey-local-ai", [
      `  *"get deployment"*) printf 'models' ;;`,
      `  *"get pvc"*) printf 'gpu-1' ;;`,
      '  *"get service"*) ;;',
    ]);
    const saved = command("survey-local-ai").saveToContext({ stdout: run.stdout }, onNode());

    assert.equal(run.status, 0, run.stderr);
    assert.equal(saved.localAiLegacy, true);
    assert.equal(saved.localAiVolume, "models");
    assert.equal(command("retire-legacy-local-ai").skipWhen(CONFIG, { ...onNode(), ...saved }), false);
    assert.equal(command("retire-legacy-local-ai").skipWhen(CONFIG, onNode()), true);

    const volume = applied("amd", saved).find((each) => each.kind === "PersistentVolumeClaim");
    const pod = applied("amd", saved).find((each) => each.kind === "Deployment").spec.template.spec;
    assert.equal(volume.metadata.name, "models");
    assert.equal(pod.volumes.find((each: any) => each.name === "models").persistentVolumeClaim.claimName, "models");
  });

  it("stops before anything changes when the old llama-swap is on another node, saying which to run it against", () => {
    const run = runAgainst("survey-local-ai", [
      `  *"get deployment"*) printf 'models' ;;`,
      `  *"get pvc"*) printf 'gpu-2' ;;`,
      '  *"get service"*) ;;',
    ]);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /from gpu-2\. Run local-ai against gpu-2 first/);
  });

  it("isn't fooled by the router, which is called models too", () => {
    const run = runAgainst("survey-local-ai", [
      `  *"get deployment"*) printf 'models-router' ;;`,
      `  *"get pvc"*) printf 'gpu-2' ;;`,
      '  *"get service"*) ;;',
    ]);
    const saved = command("survey-local-ai").saveToContext({ stdout: run.stdout }, onNode());

    assert.equal(run.status, 0, run.stderr);
    assert.equal(saved.localAiLegacy, false);
    assert.equal(saved.localAiVolume, "models-gpu-1");
  });

  it("finds the other nodes' llama-swaps, and tells the router about every one", () => {
    const run = runAgainst("survey-local-ai", [
      '  *"get deployment"*) exit 1 ;;',
      '  *"get pvc"*) exit 1 ;;',
      `  *"get service"*) printf 'peer|gpu-2|models-gpu-2|gemma,gemma-old|2026-12-02T00:00:00Z\\npeer|gpu-1|models-gpu-1|stale|2026-12-03T00:00:00Z\\n' ;;`,
    ]);
    const saved = command("survey-local-ai").saveToContext({ stdout: run.stdout }, onNode());

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.calls, new RegExp(`get service -l ${LOCAL_AI_NODE_LABEL.replace(/\./g, "\\.")}`));
    assert.deepEqual(saved.localAiPeers, [
      { node: "gpu-2", service: "models-gpu-2", models: ["gemma", "gemma-old"], created: "2026-12-02T00:00:00Z" },
    ]);
    assert.equal(saved.localAiCreated, "2026-12-03T00:00:00Z");

    const documents = applied("nvidia-16gb", saved);
    const routerConfig = parse(
      documents.find((each) => each.kind === "ConfigMap" && each.metadata.name === "models").data["config.yaml"],
    );
    assert.deepEqual(Object.keys(routerConfig.peers), ["gpu-1", "gpu-2"]);
    assert.deepEqual(routerConfig.peers["gpu-2"], {
      proxy: "http://models-gpu-2.cc-ai.svc.cluster.local",
      models: ["gemma", "gemma-old"],
      // As long as a node waits for a model to start: an answer that
      // isn't streamed sends no headers until it's done
      timeouts: { responseHeader: 3600 },
    });
    const nodeList = parse(documents.find((each) => each.kind === "ConfigMap").data["config.yaml"]);
    assert.equal(routerConfig.peers["gpu-1"].timeouts.responseHeader, nodeList.healthCheckTimeout);
    assert.ok(!routerConfig.peers["gpu-1"].models.includes("stale"));
    // Nothing for the other node is applied, only the router's list
    assert.ok(!documents.some((each) => each.metadata?.name === "models-gpu-2"));
  });

  it("routes a model on several nodes to the one that's had a llama-swap longest, by its own name", () => {
    const routed = routeLocalAiModels([
      { node: "gpu-new", service: "models-gpu-new", models: ["chat-b", "embed", "rerank"] },
      { node: "gpu-b", service: "models-gpu-b", models: ["chat-c", "embed"], created: "2026-12-03T00:00:00Z" },
      { node: "gpu-a", service: "models-gpu-a", models: ["chat-a", "embed", "rerank"], created: "2026-12-01T00:00:00Z" },
    ]);

    assert.deepEqual(
      routed.map((peer) => [peer.node, peer.models]),
      [
        ["gpu-a", ["chat-a", "embed", "rerank"]],
        ["gpu-b", ["chat-c"]],
        ["gpu-new", ["chat-b"]],
      ],
    );
  });

  it("runs the router on the node whose llama-swap was made first, which a later node doesn't change", () => {
    const first = { node: "gpu-b", service: "models-gpu-b", models: ["embed"], created: "2026-12-01T00:00:00Z" };
    const later = { node: "gpu-a", service: "models-gpu-a", models: ["chat"], created: "2026-12-02T00:00:00Z" };
    const fresh = { node: "gpu-0", service: "models-gpu-0", models: ["other"] };

    assert.equal(localAiRouterNode([later, first, fresh]), "gpu-b");
    assert.equal(localAiRouterNode([fresh]), "gpu-0");

    const router = (documents: any[]) =>
      documents.find((each) => each.kind === "Deployment" && each.metadata.name === "models").spec.template.spec;
    assert.deepEqual(router(applied("amd")).nodeSelector, { "kubernetes.io/hostname": "gpu-1" });
    assert.deepEqual(router(applied("nvidia-16gb", { localAiPeers: [first] })).nodeSelector, {
      "kubernetes.io/hostname": "gpu-b",
    });
    // Run against a node that's been there longest itself
    assert.deepEqual(
      router(applied("nvidia-16gb", { localAiPeers: [later], localAiCreated: "2026-11-30T00:00:00Z" })).nodeSelector,
      { "kubernetes.io/hostname": "gpu-1" },
    );
  });

  it("leaves a node out of the router when every model it has is another's already", () => {
    const routed = routeLocalAiModels([
      { node: "gpu-a", service: "models-gpu-a", models: ["embed"], created: "2026-12-01T00:00:00Z" },
      { node: "gpu-b", service: "models-gpu-b", models: ["embed"], created: "2026-12-02T00:00:00Z" },
    ]);

    assert.deepEqual(routed.map((peer) => peer.node), ["gpu-a"]);
  });

  it("keeps the embedding and reranking models on the first node in the router's list, not on both", () => {
    const amdIds = localAiModelIds(CONFIG, LOCAL_AI_CARDS.amd);
    const documents = applied("nvidia-16gb", {
      localAiPeers: [{ node: "gpu-0", service: "models-gpu-0", models: amdIds, created: "2026-12-01T00:00:00Z" }],
    });
    const routerConfig = parse(
      documents.find((each) => each.kind === "ConfigMap" && each.metadata.name === "models").data["config.yaml"],
    );
    const service = documents.find((each) => each.kind === "Service" && each.metadata.name === "models-gpu-1");

    assert.ok(routerConfig.peers["gpu-0"].models.includes("qwen3-embedding"));
    assert.ok(!routerConfig.peers["gpu-1"].models.includes("qwen3-embedding"));
    assert.ok(!routerConfig.peers["gpu-1"].models.includes("bge-reranker"));
    // Its own record keeps everything, for when the first node goes
    assert.match(service.metadata.annotations[LOCAL_AI_MODELS_ANNOTATION], /qwen3-embedding/);
  });

  it("sizes each card's volume for its model list", () => {
    const size = (cardName: string) =>
      applied(cardName).find((each) => each.kind === "PersistentVolumeClaim").spec.resources.requests.storage;

    assert.equal(size("amd"), "250Gi");
    assert.equal(size("nvidia-16gb"), "50Gi");
    assert.equal(size("nvidia-8gb"), "25Gi");
  });

  it("goes ahead where the node has room for its volume", () => {
    const run = runAgainst(
      "require-local-ai-room",
      [
        '  *"get pvc"*) exit 1 ;;',
        `  *"get storageclass"*) printf 'ssd' ;;`,
        `  *"get node gpu-1"*) printf '241067622400' ;;`,
      ],
      onNode("nvidia-16gb"),
    );

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /gpu-1 has 224 GiB free for cc-local-ssd-fast, and its models' volume needs 50 GiB/);
    assert.match(run.calls, /capacity\\\.topolvm\\\.io\/ssd/);
  });

  it("stops before anything changes where the node hasn't room", () => {
    const run = runAgainst(
      "require-local-ai-room",
      [
        '  *"get pvc"*) exit 1 ;;',
        `  *"get storageclass"*) printf 'ssd' ;;`,
        `  *"get node gpu-1"*) printf '241067622400' ;;`,
      ],
      onNode("amd"),
    );

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /224 GiB free .* needs 250 GiB/);
  });

  it("doesn't count room for a volume that's made already", () => {
    const run = runAgainst("require-local-ai-room", [
      `  *"jsonpath={.status.phase}"*) printf 'Bound' ;;`,
      `  *"get pvc"*) printf '250Gi' ;;`,
    ]);

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /made already, with 250Gi/);
    assert.doesNotMatch(run.calls, /get node/);
  });

  it("replaces a volume still waiting at a size the card doesn't ask for", () => {
    const answers = [
      `  *"jsonpath={.status.phase}"*) printf 'Pending' ;;`,
      `  *"get pvc"*) printf '250Gi' ;;`,
      `  *"get storageclass"*) printf 'ssd' ;;`,
      `  *"get node gpu-1"*) printf '241067622400' ;;`,
    ];
    const run = runAgainst("require-local-ai-room", answers, onNode("nvidia-16gb"));
    const saved = command("require-local-ai-room").saveToContext({ stdout: run.stdout });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(saved.localAiWaitingVolume, "models-gpu-1");
    assert.equal(command("replace-waiting-local-ai-volume").skipWhen(CONFIG, saved), false);
    assert.equal(command("replace-waiting-local-ai-volume").skipWhen(CONFIG, {}), true);

    const replaced = runAgainst("replace-waiting-local-ai-volume", [], { ...onNode("nvidia-16gb"), ...saved });
    assert.match(replaced.calls, /delete deployment models-gpu-1/);
    assert.match(replaced.calls, /delete pvc models-gpu-1/);

    const same = runAgainst("require-local-ai-room", answers, onNode("amd"));
    assert.notEqual(same.status, 0, "250 GiB doesn't fit either");
  });

  it("names each node's llama-swap after it, short enough to be a Service's name", () => {
    assert.equal(localAiInstance("gpu-1"), "models-gpu-1");

    const long = `gpu-${"a".repeat(60)}`;
    assert.ok(localAiInstance(long).length <= 63);
    assert.match(localAiInstance(long), /^models-gpu-a+-[0-9a-f]{8}$/);
    assert.equal(localAiInstance(long), localAiInstance(long));
    assert.notEqual(localAiInstance(long), localAiInstance(`${long}b`));
  });

  it("tells the router a model's aliases, as it leaves them out of what it asks a node for", () => {
    assert.ok(localAiModelIds(CONFIG, LOCAL_AI_CARDS.amd).includes("qwen3.6"));
  });

  it("labels this node, and leaves the others' labels alone", () => {
    const run = runAgainst("label-local-ai-node", []);

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.calls, new RegExp(`label node gpu-1 ${LOCAL_AI_LABEL}=true`));
    assert.doesNotMatch(run.calls, new RegExp(`${LOCAL_AI_LABEL}-`));
  });

  it("names this node's models, and what the router has of them", () => {
    const run = runAgainst("verify-local-ai-models", [
      `  *"models-gpu-1:http"*) printf '%s' '{"data":[{"id":"qwen3-embedding","name":"Qwen3 Embedding"},{"id":"gemma-4"}]}' ;;`,
      `  *"models:http"*) printf '%s' '{"data":[{"id":"gpu-2/other"},{"id":"gpu-1/qwen3-embedding"},{"id":"gpu-1/gemma-4"}]}' ;;`,
    ]);

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /gpu-1's llama-swap has: qwen3-embedding gemma-4/);
    assert.match(run.stdout, /The router has: gpu-1\/qwen3-embedding gpu-1\/gemma-4/);
  });

  it("fails, pointing at the node's logs, when its llama-swap doesn't answer", () => {
    const run = runAgainst("verify-local-ai-models", ['  *"get --raw"*) exit 1 ;;']);

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /logs deployment\/models-gpu-1/);
  });

  it("fails, pointing at the router's logs, when the router doesn't list the node's models", () => {
    const run = runAgainst(
      "verify-local-ai-models",
      [
        `  *"models-gpu-1:http"*) printf '%s' '{"data":[{"id":"gemma-4"}]}' ;;`,
        `  *"models:http"*) printf '%s' '{"data":[{"id":"gpu-2/other"}]}' ;;`,
      ],
      { ...onNode(), noWaiting: true },
    );

    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /router doesn't list them/);
    assert.match(run.stderr, /logs deployment\/models$/m);
  });

  it("doesn't wait on the rollout when told not to", () => {
    const lines = command("wait-for-local-ai").command(CONFIG, { ...onNode(), noWaiting: true });

    assert.match(lines[0], /deployment\/models-gpu-1 --timeout=1s/);
    assert.match(lines[1], /deployment\/models --timeout=1s/);
  });
});
