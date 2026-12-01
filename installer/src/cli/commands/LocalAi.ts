/**
 * @file
 * Language models on the cluster's own GPU: llama-swap in front of
 * llama.cpp, in cc-ai, offered to cc-office as the "models"
 * ServiceOffering. What it runs is k8s/ai/Models/; this applies it.
 *
 * Run against the node with the card. What that card is decides what
 * goes on it, from what the gpu bundle's commands find on the node:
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
 * The node is labelled, and the Deployment asks for that label, so the
 * pod lands on the card its models were chosen for. The label is taken
 * off any other node, as one pod serves the models. Its volume is
 * node-local and stays where it was first made, so moving the models
 * to another node means deleting the volume, and the weights on it,
 * first: that's checked for and explained rather than left as a pod
 * that never schedules.
 *
 * The files go in together, in the order they need each other: the
 * namespace, the volume the weights are kept on, the model list
 * llama-swap reads, llama-swap itself, and the Service and
 * ServiceOffering in front of it. Applying them again is how a change
 * to any of them reaches the cluster. A change to the model list alone
 * is picked up without a restart, as llama-swap watches it; anything
 * else in the Deployment restarts the pod, and the models loaded in it.
 *
 * Not part of an install, and no package: run it by name. It wants the
 * card offered to pods, which is the amd or the nvidia bundle's doing,
 * and Cirrus, whose ServiceOffering is how applications find the
 * models. Both are asked about first, so a cluster missing either is
 * told which bundle to run.
 *
 * The pod is ready once llama-swap answers, not once a model is: a
 * model is fetched and loaded the first time it's asked for, or at
 * startup for the ones it preloads, and a first fetch can take many
 * minutes. So the check at the end asks llama-swap which models it
 * has, which is what shows the model list reached it.
 *
 * Requires:
 * - the node with the card as the one it's run against
 * - the card offered to pods (the amd or the nvidia bundle)
 * - Cirrus's ServiceOffering resource (the cirrus bundle)
 */
import { CommandPurpose, CommandScope, CommandSpec, CommandTarget, OutputType } from "./Command.ts";
import { getClusterNodeName } from "./K3s.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { getWaitSeconds, quoteForShell } from "../../util/shell.ts";
import { renderInstallerFile } from "../../util/template.ts";
import { GpuVendor, type VideoDevice } from "../../util/types.ts";

export const LOCAL_AI_NAMESPACE = "cc-ai";
const DEPLOYMENT = "models";
const VOLUME = "models";

// On the node serving the models. Both Deployments select on it.
export const LOCAL_AI_LABEL = "ai.community-cloud.technology/local-ai";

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
    "embed://ai/Models/Models.service.yaml",
  ];
}

export const LOCAL_AI_CARDS: Record<LocalAiCard["name"], LocalAiCard> = {
  amd: {
    name: "amd",
    resource: "amd.com/gpu",
    bundle: "amd",
    manifests: manifests("Models.config.yaml", "Models.yaml"),
  },
  "nvidia-16gb": {
    name: "nvidia-16gb",
    resource: "nvidia.com/gpu",
    bundle: "nvidia",
    manifests: manifests("Models.config.nvidia-16gb.yaml", "Models.nvidia.yaml"),
  },
  "nvidia-8gb": {
    name: "nvidia-8gb",
    resource: "nvidia.com/gpu",
    bundle: "nvidia",
    manifests: manifests("Models.config.nvidia-8gb.yaml", "Models.nvidia.yaml"),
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
   * Check the volume, if there is one, is on this node.
   *
   * It's node-local, and stays on the node it was first made on, so a
   * pod sent anywhere else would wait for it forever.
   */
  {
    name: "require-local-ai-volume-here",
    purpose: CommandPurpose.Require,
    description: "Check the models' volume, if it's been made, is on this node",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const node = getClusterNodeName(context);
      return [
        `on=$(kubectl -n ${LOCAL_AI_NAMESPACE} get pvc ${VOLUME} -o jsonpath='{.metadata.annotations.volume\\.kubernetes\\.io/selected-node}' 2>/dev/null)`,
        `if [ -z "$on" ]; then echo "The models' volume isn't made yet, and will be on ${node}"`,
        `elif [ "$on" = ${quoteForShell(node)} ]; then echo "The models' volume is on ${node}"`,
        `else echo "The models' volume is on $on, and can't move to ${node}: it's node-local. To move the models, delete it, and the weights on it, with: kubectl -n ${LOCAL_AI_NAMESPACE} delete deployment ${DEPLOYMENT} && kubectl -n ${LOCAL_AI_NAMESPACE} delete pvc ${VOLUME}" >&2; exit 1`,
        "fi",
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Label this node as the one serving the models, and no other.
   */
  {
    name: "label-local-ai-node",
    description: "Label this node as the one serving the models",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const node = getClusterNodeName(context);
      return [
        `for other in $(kubectl get nodes -l ${LOCAL_AI_LABEL} -o jsonpath='{.items[*].metadata.name}'); do`,
        `  [ "$other" = ${quoteForShell(node)} ] || kubectl label node "$other" ${LOCAL_AI_LABEL}-`,
        "done",
        `kubectl label node ${quoteForShell(node)} ${LOCAL_AI_LABEL}=true --overwrite`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Apply the card's files, as one, over standard input.
   */
  {
    name: "apply-local-ai",
    description: `Apply the models, llama-swap and their volume in ${LOCAL_AI_NAMESPACE}`,
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: "kubectl apply -f -",
    stdin: (config: CloudConfig, context: any) =>
      chosen(context)
        .manifests.map((path) => renderInstallerFile(config, path))
        .join("\n---\n"),
    output: OutputType.Raw,
  },

  /**
   * Wait for llama-swap to be up, which an unchanged Deployment
   * already is.
   */
  {
    name: "wait-for-local-ai",
    purpose: CommandPurpose.Settle,
    description: "Wait for llama-swap to be running",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) =>
      `kubectl -n ${LOCAL_AI_NAMESPACE} rollout status deployment/${DEPLOYMENT} --timeout=${Math.max(1, getWaitSeconds(context, ROLLOUT_TIMEOUT_SECONDS))}s`,
    output: OutputType.Raw,
  },

  /**
   * Ask llama-swap which models it has, through the API server, so
   * nothing has to be reachable from where this runs.
   */
  {
    name: "verify-local-ai-models",
    purpose: CommandPurpose.Verify,
    description: "Check llama-swap answers and lists its models",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `models=$(kubectl get --raw /api/v1/namespaces/${LOCAL_AI_NAMESPACE}/services/${DEPLOYMENT}:http/proxy/v1/models 2>/dev/null | grep -o '"id":"[^"]*"' | cut -d'"' -f4 | paste -sd ' ' -)`,
      `[ -n "$models" ] || { echo "llama-swap isn't answering, or lists no models. Look at its logs: kubectl -n ${LOCAL_AI_NAMESPACE} logs deployment/${DEPLOYMENT}" >&2; exit 1; }`,
      `echo "llama-swap has: $models"`,
    ],
    output: OutputType.Raw,
  },
];
