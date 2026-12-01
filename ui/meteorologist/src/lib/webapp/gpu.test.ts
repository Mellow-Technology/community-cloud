import { describe, expect, test } from "bun:test";

import { availableProperties, unavailable, type Capabilities } from "../mcp/capabilities";
import { applyChanges } from "../mcp/changes";
import { emptyForm, fromForm, toForm, validateForm, type WebApplicationForm } from "./form";
import { allHeld, describeGpu, gpuSharing, gpuSupply, volumeKeepsFromGpu } from "./gpu";

/**
 * @param changes
 * @returns
 */
function form(changes: Partial<WebApplicationForm> = {}): WebApplicationForm {
  return { ...emptyForm("team"), name: "shop", repository: "nginx", ...changes };
}

const report: Capabilities = {
  version: 1,
  namespace: "team",
  services: { postgres: { available: true }, rabbitmq: { available: true }, bucket: { available: true } },
  storage: [],
  ingress: { available: true },
  egress: { restricted: false },
  offerings: [],
  gpus: [
    { vendor: "nvidia", resource: "nvidia.com/gpu", cards: 0, available: false, reason: "No node offers one." },
    { vendor: "amd", resource: "amd.com/gpu", cards: 1, regions: ["sea"], available: true },
  ],
};
const nothing = { services: new Set<string>(), connections: new Set<string>() };

describe("an application's GPU", () => {
  test("goes into the spec, with a count only when it isn't one", () => {
    expect(fromForm(form({ gpuVendor: "nvidia" })).spec.gpu).toEqual({ vendor: "nvidia" });
    expect(fromForm(form({ gpuVendor: "amd", gpuCount: "2" })).spec.gpu).toEqual({ vendor: "amd", count: 2 });
    expect("gpu" in fromForm(form()).spec).toBe(false);
  });

  test("comes back into the form, and is taken off", () => {
    const app = fromForm(form({ gpuVendor: "amd", gpuCount: "2" }));
    expect(toForm(app)).toMatchObject({ gpuVendor: "amd", gpuCount: "2" });
    expect("gpu" in fromForm({ ...toForm(app), gpuVendor: "" }, app).spec).toBe(false);
  });

  test("is one time-sliced NVIDIA card at most", () => {
    expect(validateForm(form({ gpuVendor: "nvidia", gpuCount: "2" })).gpuCount).toContain("time-slicing");
    expect(validateForm(form({ gpuVendor: "amd", gpuCount: "2" })).gpuCount).toBeUndefined();
    expect(validateForm(form({ gpuVendor: "amd", gpuCount: "0" })).gpuCount).toBeDefined();
  });

  test("can be asked for by an agent, and taken away with null", () => {
    const { form: changed, problems } = applyChanges(form(), { gpu: { vendor: "amd" } });
    expect(problems).toEqual([]);
    expect(changed.gpuVendor).toBe("amd");
    expect(applyChanges(changed, { gpu: null }).form.gpuVendor).toBe("");
    expect(applyChanges(form(), { gpu: { vendor: "intel" as "amd" } }).problems).toEqual([
      "gpu.vendor: one of nvidia, amd.",
    ]);
  });

  test("is refused to an agent when the cluster has none of that vendor's", () => {
    expect(unavailable({ gpu: { vendor: "nvidia" } }, report, nothing)).toEqual([
      "There are no nvidia.com/gpu here: No node offers one.",
    ]);
    expect(unavailable({ gpu: { vendor: "amd" } }, report, nothing)).toEqual([]);
  });

  test("is offered to an agent only for vendors with cards", () => {
    const properties = { gpu: { type: "object", properties: { vendor: { type: "string", enum: ["nvidia", "amd"] } } } };
    const trimmed = availableProperties(properties, report) as typeof properties;
    expect(trimmed.gpu.properties.vendor.enum).toEqual(["amd"]);
    const none = availableProperties(properties, { ...report, gpus: [report.gpus![0]!] });
    expect("gpu" in none).toBe(false);
  });
});

describe("the cluster's cards, as an application's page shows them", () => {
  const amd = { vendor: "amd", resource: "amd.com/gpu", cards: 1, inUse: 1, regions: ["sea"], available: true };

  test("say how many are held, and where", () => {
    expect(gpuSupply(amd)).toBe("1 of 1 card in use, in Southeast Asia.");
    expect(gpuSupply({ ...amd, vendor: "nvidia", cards: 8, inUse: 2 })).toBe(
      "2 of 8 turns on the cards in use, in Southeast Asia.",
    );
    expect(gpuSupply(undefined)).toBeUndefined();
    expect(gpuSupply({ ...amd, available: false, reason: "No node offers amd.com/gpu." })).toBe(
      "No node offers amd.com/gpu.",
    );
  });

  test("know when every card is held", () => {
    expect(allHeld(amd)).toBe(true);
    expect(allHeld({ ...amd, inUse: 0 })).toBe(false);
    // From a Cirrus that didn't count them
    expect(allHeld({ ...amd, inUse: undefined })).toBe(false);
  });

  test("say an AMD card is one pod's", () => {
    expect(gpuSharing("amd")).toContain("one pod's at a time");
    expect(describeGpu({ vendor: "amd", count: 2 })).toBe("AMD, 2 cards for each copy");
    expect(describeGpu({ vendor: "nvidia" })).toBe("NVIDIA, 1 card for each copy");
  });
});

describe("a volume on a node without the card", () => {
  const nvidia = {
    vendor: "nvidia",
    resource: "nvidia.com/gpu",
    cards: 8,
    available: true,
    nodes: ["guandi", "mamoru-bkk"],
  };

  test("is said, with where the cards are", () => {
    const problem = volumeKeepsFromGpu("nvidia", nvidia, [{ name: "data", claim: "app-data", node: "cleverswing" }]);
    expect(problem).toContain("Its volume data is on cleverswing, which has no NVIDIA card");
    expect(problem).toContain("guandi and mamoru-bkk have them");
  });

  test("isn't, where the volume is with the cards, or not made yet", () => {
    expect(volumeKeepsFromGpu("nvidia", nvidia, [{ name: "data", claim: "c", node: "guandi" }])).toBeUndefined();
    expect(volumeKeepsFromGpu("nvidia", nvidia, [{ name: "data", claim: "c" }])).toBeUndefined();
    expect(volumeKeepsFromGpu("nvidia", nvidia, undefined)).toBeUndefined();
  });

  test("isn't guessed at when Cirrus doesn't say where the cards are", () => {
    const { nodes: _, ...older } = nvidia;
    expect(volumeKeepsFromGpu("nvidia", older, [{ name: "data", claim: "c", node: "cleverswing" }])).toBeUndefined();
  });
});
