/**
 * @file
 * Language models on the cluster's own GPUs: llama-swap in front of
 * llama.cpp on each node with a card, and one more llama-swap in front
 * of those, in cc-ai, offered to cc-office as the "models"
 * ServiceOffering. What runs is k8s/ai/Models/; this applies it.
 *
 * Run against a node with a card, and that node gets a llama-swap of
 * its own, "models-<node>", with the model list for its card. What the
 * card is decides the list, from what the gpu bundle's commands find on
 * the node:
 *
 * - an AMD Ryzen AI Max, or another AMD GPU with 64 GB or more to use:
 *   llama.cpp for Vulkan, and Models.config.yaml's large models
 * - an NVIDIA card with 16 GB or more: llama.cpp for CUDA, and
 *   Models.config.nvidia-16gb.yaml
 * - an NVIDIA card with 8 GB, or anything from 7.5 GB to under 15:
 *   llama.cpp for CUDA, and Models.config.nvidia-8gb.yaml
 *
 * Anything else is refused, with why, before anything is applied. On a
 * node with more than one NVIDIA card, the pod is given one of them and
 * can't say which, so the smallest decides.
 *
 * Every node's llama-swap is left as it is by a run against another.
 * Applications reach them all through the router, Models.router.yaml: a
 * llama-swap with no models, which sends each request on to the node
 * with the model asked for. Its list of nodes is written from every
 * node's Service each time this runs, so running it against a node adds
 * that node, and brings the router up to date with its models.
 *
 * Before there could be more than one, there was one llama-swap,
 * "models", on whichever node this was last run against, with its
 * weights on the volume "models". Running this against that node moves
 * it over: the old Deployment goes, and the node's own llama-swap keeps
 * the volume, and the weights on it. Run against any other node first,
 * it stops and says to run it against that one, rather than leave the
 * old llama-swap there with nothing sending it requests.
 *
 * A node's volume is node-local, so its llama-swap stays on that node.
 * The files go in together, in the order they need each other: the
 * namespace, the node's volume, its model list, its llama-swap and its
 * Service, then the router and the Service and ServiceOffering in front
 * of it. Applying them again is how a change to any of them reaches the
 * cluster. A change to a node's model list alone is picked up without a
 * restart, as llama-swap watches it; anything else in a Deployment
 * restarts that pod, and the models loaded in it.
 *
 * Not part of an install, and no package: run it by name. It wants the
 * card offered to pods, which is the amd or the nvidia bundle's doing,
 * and Cirrus, whose ServiceOffering is how applications find the
 * models. Both are asked about first, so a cluster missing either is
 * told which bundle to run.
 *
 * A llama-swap is ready once it answers, not once a model is: a model
 * is fetched and loaded the first time it's asked for, or at startup
 * for the ones it preloads, and a first fetch can take many minutes. So
 * the check at the end asks the router which of this node's models it
 * has, which shows the model list reached the node and the node reached
 * the router.
 *
 * Requires:
 * - the node with the card as the one it's run against
 * - the card offered to pods (the amd or the nvidia bundle)
 * - Cirrus's ServiceOffering resource (the cirrus bundle)
 */
import { createHash } from "node:crypto";
import { parse, parseAllDocuments } from "yaml";

import { CommandOutput, CommandPurpose, CommandScope, CommandSpec, CommandTarget, OutputType } from "./Command.ts";
import { getClusterNodeName } from "./K3s.ts";
import { readRecordsOfKind } from "./output.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { getWaitSeconds, quoteForShell } from "../../util/shell.ts";
import { renderInstallerFile } from "../../util/template.ts";
import { GpuVendor, type VideoDevice } from "../../util/types.ts";

export const LOCAL_AI_NAMESPACE = "cc-ai";

// The router, and the Service and ServiceOffering in front of it
export const LOCAL_AI_ROUTER = "models";

// The one llama-swap and volume there were before each node had its
// own. The volume is kept by the node it's on.
const LEGACY_DEPLOYMENT = "models";
const LEGACY_VOLUME = "models";
// What the old Deployment's pods are labelled, and the router's aren't
const LEGACY_APP = "models";

// On every node serving models, to see which they are
export const LOCAL_AI_LABEL = "ai.community-cloud.technology/local-ai";

// On a node's llama-swap, its Service and its volume: which node
export const LOCAL_AI_NODE_LABEL = "ai.community-cloud.technology/models-node";
// On a node's Service: its model IDs and aliases, for the router
export const LOCAL_AI_MODELS_ANNOTATION = "ai.community-cloud.technology/models";

// A Service's name is a DNS label
const MAX_NAME = 63;

// What a node's volume is made on (Models.volume.yaml): TopoLVM, which
// says on each node how much room each of its device classes has
const VOLUME_CLASS = "cc-local-ssd-fast";

// What the "models" ServiceOffering is, which only Cirrus defines
const SERVICE_OFFERING_CRD = "serviceofferings.community-cloud.technology";

// Long enough to pull the image, several GB, onto a node that hasn't
// had it, and for llama-swap to start; not long enough to wait for a
// model, which it doesn't need
const ROLLOUT_TIMEOUT_SECONDS = 900;

const GIB = 1024 ** 3;

// What an AMD GPU needs for Models.config.yaml, which was written for
// a Ryzen AI Max with 96 GB set aside: its largest model is 70 GB
const AMD_MINIMUM_BYTES = 64 * GIB;

// Where the NVIDIA model lists begin. A 16 GB card reports a little
// under 16 GiB, and an 8 GB one a little under 8.
const NVIDIA_16GB_BYTES = 15 * GIB;
const NVIDIA_8GB_BYTES = 7.5 * GIB;

/**
 * What can serve the models, and what goes on it.
 */
export interface LocalAiCard {
  name: "amd" | "nvidia-16gb" | "nvidia-8gb";
  // What the pod asks for, and the bundle that makes a node offer it
  resource: string;
  bundle: string;
  // In the order they're applied: each needs the ones before it
  manifests: string[];
  // The volume for its weights, in GiB: room for the model list twice
  // over, as a model replaced is left on it until someone clears it
  volumeGb: number;
}

/**
 * The files every card's models are applied with, around its own
 * Deployment and model list.
 *
 * @param config the model list
 * @param deployment
 * @returns
 */
function manifests(config: string, deployment: string): string[] {
  return [
    "embed://ai/Models/Models.namespace.yaml",
    "embed://ai/Models/Models.volume.yaml",
    `embed://ai/Models/${config}`,
    `embed://ai/Models/${deployment}`,
    "embed://ai/Models/Models.node.yaml",
    "embed://ai/Models/Models.router.yaml",
    "embed://ai/Models/Models.service.yaml",
  ];
}

export const LOCAL_AI_CARDS: Record<LocalAiCard["name"], LocalAiCard> = {
  amd: {
    name: "amd",
    resource: "amd.com/gpu",
    bundle: "amd",
    manifests: manifests("Models.config.yaml", "Models.yaml"),
    // About 130 GB of weights, gpt-oss 120B's 65 GB the most of them
    volumeGb: 250,
  },
  "nvidia-16gb": {
    name: "nvidia-16gb",
    resource: "nvidia.com/gpu",
    bundle: "nvidia",
    manifests: manifests("Models.config.nvidia-16gb.yaml", "Models.nvidia.yaml"),
    // About 26 GB: two 12 GB chat models and the small two
    volumeGb: 50,
  },
  "nvidia-8gb": {
    name: "nvidia-8gb",
    resource: "nvidia.com/gpu",
    bundle: "nvidia",
    manifests: manifests("Models.config.nvidia-8gb.yaml", "Models.nvidia.yaml"),
    // About 7 GB: a 9B chat model and the small two
    volumeGb: 25,
  },
};

/**
 * A size as people read it.
 *
 * @param bytes
 * @returns
 */
function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

/**
 * Which of the cards above a node's video hardware is, or why it's
 * none of them.
 *
 * AMD first: a node with both is more likely an APU with a small
 * NVIDIA card beside it than the other way round.
 *
 * @param devices what the gpu bundle's commands found on the node
 * @returns
 */
export function chooseLocalAiCard(devices: VideoDevice[]): { card?: LocalAiCard; reason: string } {
  const computing = devices.filter((device) => device.compute);
  const amd = computing.filter((device) => device.vendor === GpuVendor.Amd);
  const nvidia = computing.filter((device) => device.vendor === GpuVendor.Nvidia);
  const reasons: string[] = [];

  const amdBytes = Math.max(0, ...amd.map((device) => (device.memoryBytes ?? 0) + (device.sharedMemoryBytes ?? 0)));
  if (amd.length > 0) {
    if (amdBytes >= AMD_MINIMUM_BYTES) {
      return { card: LOCAL_AI_CARDS.amd, reason: `An AMD GPU with ${gib(amdBytes)} to use` };
    }
    reasons.push(
      `its AMD GPU has ${amdBytes > 0 ? gib(amdBytes) : "no memory amdgpu reported"} to use, and the AMD models are written for a Ryzen AI Max with ${gib(AMD_MINIMUM_BYTES)} or more`,
    );
  }

  if (nvidia.length > 0) {
    const sizes = nvidia.map((device) => device.memoryBytes);
    if (sizes.some((size) => size === undefined)) {
      reasons.push("nvidia-smi didn't say how much memory its NVIDIA card has, so its driver isn't working");
    } else {
      const smallest = Math.min(...(sizes as number[]));
      if (smallest >= NVIDIA_16GB_BYTES) {
        return { card: LOCAL_AI_CARDS["nvidia-16gb"], reason: `An NVIDIA card with ${gib(smallest)}` };
      }
      if (smallest >= NVIDIA_8GB_BYTES) {
        return { card: LOCAL_AI_CARDS["nvidia-8gb"], reason: `An NVIDIA card with ${gib(smallest)}` };
      }
      reasons.push(`its NVIDIA card has ${gib(smallest)}, and the smallest model list wants 8 GB`);
    }
  }

  return {
    reason:
      reasons.length > 0
        ? `There's nothing on this node to serve the models: ${reasons.join("; ")}.`
        : "This node has no AMD or NVIDIA GPU that can compute. Run this against the node with the card.",
  };
}

/**
 * The card chosen for this node, which the steps after the choice
 * can rely on: the choice stops the bundle when there's none.
 *
 * @param context
 * @returns
 */
function chosen(context: any): LocalAiCard {
  const card = LOCAL_AI_CARDS[context.localAiCard as LocalAiCard["name"]];
  if (card === undefined) {
    throw new Error("No card was chosen for the models. Run the whole local-ai bundle rather than one of its steps.");
  }
  return card;
}

/**
 * What a node's llama-swap, its Service and its model list are called:
 * "models-<node>", shortened with a hash where that's too long to be a
 * Service's name.
 *
 * @param node its name in the cluster
 * @returns
 */
export function localAiInstance(node: string): string {
  const name = `models-${node}`;
  if (name.length <= MAX_NAME) return name;

  const hash = createHash("sha256").update(node).digest("hex").slice(0, 8);
  const room = MAX_NAME - "models-".length - hash.length - 1;
  return `models-${node.slice(0, room).replace(/-+$/, "")}-${hash}`;
}

/**
 * The model IDs and aliases in a card's model list, which is what the
 * router is told the node has.
 *
 * @param config
 * @param card
 * @returns
 */
export function localAiModelIds(config: CloudConfig, card: LocalAiCard): string[] {
  const list = card.manifests.find((path) => path.includes("Models.config"))!;
  // The list doesn't depend on which node it's for, so any name will
  // do to render it
  const rendered = renderInstallerFile(config, list, { templateValues: { localAi: { instance: "models" } } });
  const map = parse(parseAllDocuments(rendered)[0]!.toJS().data["config.yaml"]);

  return Object.entries<any>(map.models ?? {}).flatMap(([id, model]) => [id, ...(model?.aliases ?? [])]);
}

/**
 * Another node's llama-swap, as the router is told about it.
 */
export interface LocalAiPeer {
  node: string;
  service: string;
  models: string[];
  // When its Service was made, which decides who keeps a model's plain
  // name when two nodes have it
  created?: string;
}

/**
 * Every node's llama-swap, the one made first first. One being made in
 * this run, with no Service yet, comes last.
 *
 * @param peers
 * @returns
 */
function byAge(peers: LocalAiPeer[]): LocalAiPeer[] {
  const order = (peer: LocalAiPeer) => peer.created ?? "\uffff";
  return [...peers].sort((a, b) => order(a).localeCompare(order(b)) || a.node.localeCompare(b.node));
}

/**
 * Where the router runs: the node whose llama-swap was made first.
 *
 * Its requests cross the network to every node, and a node it can't
 * reach serves nothing through it, so it's kept on a node known to be
 * there and serving, rather than wherever the scheduler puts it. The
 * first node is also where the shared models are routed. Running the
 * bundle against a later node doesn't move it.
 *
 * @param peers every node's llama-swap, this one's included
 * @returns
 */
export function localAiRouterNode(peers: LocalAiPeer[]): string {
  return byAge(peers)[0]!.node;
}

/**
 * Which model IDs the router sends to each node.
 *
 * llama-swap only routes a model's own ID when exactly one node has it;
 * otherwise only "<node>/<model>" works. So a model on several nodes,
 * as the embedding and reranking models are on every card's list, is
 * routed to the node that's had a llama-swap longest, and left off the
 * others': its plain ID goes on working as nodes are added, and the
 * others' copies of it go unused. A node made in this run comes last.
 *
 * @param peers every node's llama-swap
 * @returns each node's, in the order they were made, with what's routed to it
 */
export function routeLocalAiModels(peers: LocalAiPeer[]): LocalAiPeer[] {
  const seen = new Set<string>();

  return byAge(peers)
    .map((peer) => {
      const routed = peer.models.filter((id) => !seen.has(id));
      routed.forEach((id) => seen.add(id));
      return { ...peer, models: routed };
    })
    .filter((peer) => peer.models.length > 0);
}

/**
 * The values this node's files are rendered with: its names, and every
 * node's llama-swap for the router, this one's included.
 *
 * @param config
 * @param context
 * @returns
 */
export function localAiTemplateValues(config: CloudConfig, context: any): Record<string, any> {
  const card = chosen(context);
  const node = getClusterNodeName(context);
  const instance = localAiInstance(node);
  const models = localAiModelIds(config, card);
  const others: LocalAiPeer[] = (context.localAiPeers ?? []).filter((peer: LocalAiPeer) => peer.node !== node);
  const all = [...others, { node, service: instance, models, created: context.localAiCreated }];
  const peers = routeLocalAiModels(all)
    .sort((a, b) => a.node.localeCompare(b.node))
    .map((peer) => ({
      node: peer.node,
      url: `http://${peer.service}.${LOCAL_AI_NAMESPACE}.svc.cluster.local`,
      // A YAML flow sequence, which JSON is
      models: JSON.stringify(peer.models),
    }));

  return {
    localAi: {
      node,
      instance,
      volume: context.localAiVolume ?? instance,
      volumeSize: `${card.volumeGb}Gi`,
      routerNode: localAiRouterNode(all),
      models: models.join(","),
      peers,
    },
  };
}

/**
 * Read what the survey printed: the other nodes' llama-swaps, whether
 * the one from before is still there, and which volume this node has.
 *
 * @param output
 * @param context
 * @returns
 */
function readSurvey(output: CommandOutput, context: any): Record<string, any> {
  const node = getClusterNodeName(context);
  const all: LocalAiPeer[] = readRecordsOfKind(output, "peer")
    .filter(([peer, service]) => peer && service)
    .map(([peer, service, models, created]) => ({
      node: peer!,
      service: service!,
      models: (models ?? "").split(",").filter((id) => id !== ""),
      created: created || undefined,
    }));

  return {
    localAiPeers: all.filter((peer) => peer.node !== node),
    // This node's, if it's had one before, so it keeps its place
    localAiCreated: all.find((peer) => peer.node === node)?.created,
    localAiLegacy: readRecordsOfKind(output, "legacy").length > 0,
    localAiVolume: readRecordsOfKind(output, "volume")[0]?.[0] ?? localAiInstance(node),
  };
}

export const LocalAiCommands: CommandSpec[] = [
  /**
   * Decide what goes on the card, from what the gpu bundle's commands
   * found on this node.
   */
  {
    name: "choose-local-ai-card",
    purpose: CommandPurpose.Require,
    description: "Choose the models for this node's GPU",
    command: (_config: CloudConfig, context: any) => {
      const { card, reason } = chooseLocalAiCard(context.videoDevices ?? []);
      return card !== undefined
        ? `echo ${quoteForShell(`${reason}: the ${card.name} models`)}`
        : `echo ${quoteForShell(reason)} >&2; exit 1`;
    },
    output: OutputType.Raw,
    saveToContext: (_output: any, context: any) => ({
      localAiCard: chooseLocalAiCard(context.videoDevices ?? []).card?.name,
    }),
  },

  /**
   * Check the node offers the card to pods, which takes the vendor's
   * own bundle.
   */
  {
    name: "require-local-ai-gpu",
    purpose: CommandPurpose.Require,
    description: "Check this node offers its GPU to pods",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const card = chosen(context);
      const node = getClusterNodeName(context);
      const key = card.resource.replace(/\./g, "\\.");
      return [
        `gpus=$(kubectl get node ${quoteForShell(node)} -o jsonpath='{.status.allocatable.${key}}' 2>/dev/null)`,
        `[ "\${gpus:-0}" -gt 0 ] 2>/dev/null || { echo ${quoteForShell(`${node} offers no ${card.resource}, so the models would never be scheduled. Run the ${card.bundle} bundle against it.`)} >&2; exit 1; }`,
        `echo "${node} offers $gpus ${card.resource}"`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Check Cirrus is there to make sense of the ServiceOffering.
   *
   * Without it the apply fails part way, with everything made but the
   * way applications find it.
   */
  {
    name: "require-service-offerings",
    purpose: CommandPurpose.Require,
    description: "Check Cirrus's ServiceOffering resource is installed",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `kubectl get crd ${SERVICE_OFFERING_CRD} >/dev/null 2>&1 || { echo "The cluster has no ServiceOffering resource, which is how applications find the models. Install Cirrus first, with the cirrus bundle." >&2; exit 1; }`,
      `echo "Cirrus's ServiceOffering resource is installed"`,
    ],
    output: OutputType.Raw,
  },

  /**
   * Find every other node's llama-swap, for the router, and what's
   * left from before each node had its own.
   *
   * The old llama-swap is moved over by running this against the node
   * it's on, which keeps its volume. Run against another node, that
   * would leave it serving nothing, as the Service in front of it goes
   * to the router: so that stops here, saying which node to run it
   * against first.
   */
  {
    name: "survey-local-ai",
    purpose: CommandPurpose.Require,
    description: "Find the other nodes' models, and any from before each node had its own",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const node = quoteForShell(getClusterNodeName(context));
      const label = LOCAL_AI_NODE_LABEL.replace(/\./g, "\\.");
      const annotation = LOCAL_AI_MODELS_ANNOTATION.replace(/\./g, "\\.");
      return [
        `node=${node}`,
        `legacy=$(kubectl -n ${LOCAL_AI_NAMESPACE} get deployment ${LEGACY_DEPLOYMENT} -o jsonpath='{.spec.selector.matchLabels.app}' 2>/dev/null)`,
        `on=$(kubectl -n ${LOCAL_AI_NAMESPACE} get pvc ${LEGACY_VOLUME} -o jsonpath='{.metadata.annotations.volume\\.kubernetes\\.io/selected-node}' 2>/dev/null)`,
        `if [ "$legacy" = ${LEGACY_APP} ]; then`,
        `  if [ -n "$on" ] && [ "$on" != "$node" ]; then`,
        `    echo "The models are still served the way they were before each node had its own, from $on. Run local-ai against $on first, which moves them over and keeps the weights already fetched, then against $node." >&2`,
        "    exit 1",
        "  fi",
        `  echo "legacy|${LEGACY_DEPLOYMENT}"`,
        "fi",
        `[ "$on" = "$node" ] && echo "volume|${LEGACY_VOLUME}"`,
        `kubectl -n ${LOCAL_AI_NAMESPACE} get service -l ${LOCAL_AI_NODE_LABEL} -o jsonpath='{range .items[*]}peer|{.metadata.labels.${label}}|{.metadata.name}|{.metadata.annotations.${annotation}}|{.metadata.creationTimestamp}{"\\n"}{end}'`,
      ];
    },
    output: OutputType.Raw,
    saveToContext: (output: CommandOutput, context: any) => readSurvey(output, context),
  },

  /**
   * Check there's room on this node's disks for its volume.
   *
   * A claim bigger than the room left doesn't fail, it waits, and the
   * pod with it: found here rather than by the rollout timing out. A
   * volume already made has its room. One made before but still
   * waiting, with a size this card doesn't ask for, never had anything
   * on it, and is replaced by the step after.
   */
  {
    name: "require-local-ai-room",
    purpose: CommandPurpose.Require,
    description: "Check this node's disks have room for its models' volume",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const node = getClusterNodeName(context);
      const volume = context.localAiVolume ?? localAiInstance(node);
      const size = chosen(context).volumeGb;
      return [
        `volume=${quoteForShell(volume)}`,
        `phase=$(kubectl -n ${LOCAL_AI_NAMESPACE} get pvc "$volume" -o jsonpath='{.status.phase}' 2>/dev/null)`,
        `asked=$(kubectl -n ${LOCAL_AI_NAMESPACE} get pvc "$volume" -o jsonpath='{.spec.resources.requests.storage}' 2>/dev/null)`,
        `if [ "$phase" = Bound ]; then echo "The models' volume, $volume, is made already, with $asked"; exit 0; fi`,
        `class=$(kubectl get storageclass ${VOLUME_CLASS} -o jsonpath='{.parameters.topolvm\\.io/device-class}' 2>/dev/null)`,
        `free=$([ -n "$class" ] && kubectl get node ${quoteForShell(node)} -o jsonpath="{.metadata.annotations.capacity\\.topolvm\\.io/$class}" 2>/dev/null)`,
        `if [ -z "$free" ]; then`,
        `  echo "Couldn't tell how much room ${node}'s disks have for ${VOLUME_CLASS}, so going ahead"`,
        `elif [ "$free" -lt ${size * 1024 ** 3} ]; then`,
        `  echo "${node} has $((free / 1073741824)) GiB free for ${VOLUME_CLASS}, and its models' volume needs ${size} GiB. Free some, or give the node another disk." >&2`,
        "  exit 1",
        "else",
        `  echo "${node} has $((free / 1073741824)) GiB free for ${VOLUME_CLASS}, and its models' volume needs ${size} GiB"`,
        "fi",
        `[ -n "$phase" ] && [ "$asked" != ${size}Gi ] && echo "waiting|$volume|$asked"`,
        "true",
      ];
    },
    output: OutputType.Raw,
    saveToContext: (output: CommandOutput) => ({
      localAiWaitingVolume: readRecordsOfKind(output, "waiting")[0]?.[0],
    }),
  },

  /**
   * Take away the one llama-swap from before each node had its own, so
   * this node's can have the card and the volume.
   */
  {
    name: "retire-legacy-local-ai",
    description: "Remove the llama-swap from before each node had its own, keeping its volume",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    skipWhen: (_config: CloudConfig, context: any) => context.localAiLegacy !== true,
    command: [
      `kubectl -n ${LOCAL_AI_NAMESPACE} delete deployment ${LEGACY_DEPLOYMENT} --ignore-not-found`,
      // Its pod has to let go of the card and the volume first
      `kubectl -n ${LOCAL_AI_NAMESPACE} wait --for=delete pod -l app=${LEGACY_APP} --timeout=300s 2>/dev/null || true`,
      `echo "Removed the old llama-swap; its volume, ${LEGACY_VOLUME}, stays with its node"`,
    ],
    output: OutputType.Raw,
  },

  /**
   * Replace this node's volume where it was made the wrong size and
   * never found room: it has nothing on it, and its size can't be
   * changed while it waits. Its llama-swap goes with it, as it holds
   * on to it.
   */
  {
    name: "replace-waiting-local-ai-volume",
    description: "Replace this node's models' volume, which was never made, at the size its card needs",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    skipWhen: (_config: CloudConfig, context: any) => context.localAiWaitingVolume === undefined,
    command: (_config: CloudConfig, context: any) => [
      `kubectl -n ${LOCAL_AI_NAMESPACE} delete deployment ${localAiInstance(getClusterNodeName(context))} --ignore-not-found`,
      `kubectl -n ${LOCAL_AI_NAMESPACE} delete pvc ${quoteForShell(context.localAiWaitingVolume)} --ignore-not-found --timeout=120s`,
    ],
    output: OutputType.Raw,
  },

  /**
   * Label this node as one serving models. Nothing selects on it: it's
   * for seeing which nodes do.
   */
  {
    name: "label-local-ai-node",
    description: "Label this node as one serving models",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) =>
      `kubectl label node ${quoteForShell(getClusterNodeName(context))} ${LOCAL_AI_LABEL}=true --overwrite`,
    output: OutputType.Raw,
  },

  /**
   * Apply this node's files and the router's, as one, over standard
   * input.
   */
  {
    name: "apply-local-ai",
    description: `Apply this node's models and llama-swap, and the router in front of every node's, in ${LOCAL_AI_NAMESPACE}`,
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: "kubectl apply -f -",
    stdin: (config: CloudConfig, context: any) => {
      const templateValues = localAiTemplateValues(config, context);
      return chosen(context)
        .manifests.map((path) => renderInstallerFile(config, path, { templateValues }))
        .join("\n---\n");
    },
    output: OutputType.Raw,
  },

  /**
   * Wait for this node's llama-swap and the router to be up, which
   * unchanged Deployments already are.
   */
  {
    name: "wait-for-local-ai",
    purpose: CommandPurpose.Settle,
    description: "Wait for this node's llama-swap and the router to be running",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const timeout = Math.max(1, getWaitSeconds(context, ROLLOUT_TIMEOUT_SECONDS));
      const instance = localAiInstance(getClusterNodeName(context));
      return [
        `kubectl -n ${LOCAL_AI_NAMESPACE} rollout status deployment/${instance} --timeout=${timeout}s`,
        `kubectl -n ${LOCAL_AI_NAMESPACE} rollout status deployment/${LOCAL_AI_ROUTER} --timeout=${timeout}s`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Ask the router which of this node's models it has, through the API
   * server, so nothing has to be reachable from where this runs.
   *
   * The router reads its list of nodes from a ConfigMap, which takes the
   * kubelet up to a minute or so to update in its pod, so this asks
   * again for a while before calling it missing.
   */
  {
    name: "verify-local-ai-models",
    purpose: CommandPurpose.Verify,
    description: "Check the router lists this node's models",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const node = getClusterNodeName(context);
      const instance = localAiInstance(node);
      const proxy = (service: string) =>
        `kubectl get --raw /api/v1/namespaces/${LOCAL_AI_NAMESPACE}/services/${service}:http/proxy/v1/models 2>/dev/null | grep -o '"id":"[^"]*"' | cut -d'"' -f4`;
      return [
        `own=$(${proxy(instance)} | paste -sd ' ' -)`,
        `[ -n "$own" ] || { echo "${node}'s llama-swap isn't answering, or lists no models. Look at its logs: kubectl -n ${LOCAL_AI_NAMESPACE} logs deployment/${instance}" >&2; exit 1; }`,
        `tries=${Math.max(1, Math.min(40, Math.floor(getWaitSeconds(context, 120) / 3)))}`,
        "routed=",
        'while [ "$tries" -gt 0 ]; do',
        `  routed=$(${proxy(LOCAL_AI_ROUTER)} | grep ${quoteForShell(`^${node}/`)} | paste -sd ' ' -)`,
        '  [ -n "$routed" ] && break',
        "  tries=$((tries - 1))",
        '  [ "$tries" -gt 0 ] && sleep 3',
        "done",
        `[ -n "$routed" ] || { echo "${node}'s llama-swap has $own, but the router doesn't list them. Look at its logs: kubectl -n ${LOCAL_AI_NAMESPACE} logs deployment/${LOCAL_AI_ROUTER}" >&2; exit 1; }`,
        `echo "${node}'s llama-swap has: $own"`,
        'echo "The router has: $routed"',
      ];
    },
    output: OutputType.Raw,
  },
];
