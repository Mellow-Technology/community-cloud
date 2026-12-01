/**
 * @file
 * An application's GPUs, as people read them, with what Cirrus's
 * capabilities report says about the cluster's cards.
 *
 * The two vendors share differently, which is most of what's worth
 * saying. NVIDIA's cards are time-sliced, each offered as four turns,
 * so a copy shares its card. AMD's aren't shared at all: a card is one
 * pod's at a time (a Strix Halo APU has the one), so with every card
 * held a new copy waits, and that's the thing to say first.
 */
import type { Gpus } from "../mcp/capabilities";
import { regionName } from "../regions";
import { GPU_VENDOR_NAMES, type GpuSpec, type GpuVendor, type VolumeStatus } from "./types";

/**
 * The cluster's cards of one vendor, and how many are held: "1 of 1
 * in use, in Southeast Asia". Nothing when there's no report.
 *
 * @param gpus
 * @returns
 */
export function gpuSupply(gpus: Gpus | undefined): string | undefined {
  if (gpus === undefined) return undefined;
  if (!gpus.available) return gpus.reason ?? "None on the cluster.";
  const where = (gpus.regions ?? []).length > 0 ? `, in ${(gpus.regions ?? []).map(regionName).join(", ")}` : "";
  const unit = gpus.vendor === "nvidia" ? "turns on the cards" : gpus.cards === 1 ? "card" : "cards";
  return `${gpus.inUse ?? 0} of ${gpus.cards} ${unit} in use${where}.`;
}

/**
 * Whether every card of the vendor is held, so a copy asking for one
 * now would wait. False when it isn't known.
 *
 * @param gpus
 * @returns
 */
export function allHeld(gpus: Gpus | undefined): boolean {
  return gpus !== undefined && gpus.available && gpus.inUse !== undefined && gpus.inUse >= gpus.cards;
}

/**
 * How the vendor's cards are shared, in a sentence.
 *
 * @param vendor
 * @returns
 */
export function gpuSharing(vendor: GpuVendor): string {
  return vendor === "nvidia"
    ? "Each copy gets a turn on a card shared with up to three other pods, and their memory isn't kept apart."
    : "An AMD card is one pod's at a time, so each copy holds whole cards of its own and another waits until one is free.";
}

/**
 * What an application asks for: "AMD, 2 cards for each copy".
 *
 * @param gpu
 * @returns
 */
export function describeGpu(gpu: GpuSpec): string {
  const count = gpu.count ?? 1;
  return `${GPU_VENDOR_NAMES[gpu.vendor] ?? gpu.vendor}, ${count} ${count === 1 ? "card" : "cards"} for each copy`;
}

/**
 * Why a card of this vendor can't be had where the application's
 * volumes are, if it can't: a volume is on a node without one, and a
 * volume holds its pods to its node. Cirrus refuses the same thing, and
 * leaves what's running alone. Nothing when it isn't known: a Cirrus
 * that doesn't say where the cards or the volumes are.
 *
 * @param vendor the card asked for
 * @param gpus what Cirrus reports of that vendor's cards
 * @param volumes where the application's volumes are
 * @returns
 */
export function volumeKeepsFromGpu(
  vendor: GpuVendor,
  gpus: Gpus | undefined,
  volumes: VolumeStatus[] | undefined,
): string | undefined {
  if (gpus?.nodes === undefined) return undefined;
  const withCards = gpus.nodes;
  const stuck = volumes?.find((volume) => volume.node !== undefined && !withCards.includes(volume.node));
  if (stuck === undefined) return undefined;
  const elsewhere =
    withCards.length === 0
      ? "and no node has one"
      : withCards.length === 1
        ? `and only ${withCards[0]} has one`
        : `and ${withCards.slice(0, -1).join(", ")} and ${withCards.at(-1)} have them`;
  return `Its volume ${stuck.name} is on ${stuck.node}, which has no ${GPU_VENDOR_NAMES[vendor]} card, ${elsewhere}. Its copies run where its volume is, so choose one of those as the volume's node, under Volumes, to move it there. Until then Cirrus won't make this change, and what's running keeps running.`;
}
