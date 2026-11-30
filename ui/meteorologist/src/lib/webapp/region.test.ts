import { describe, expect, test } from "bun:test";

import { NAMESPACE_AFFINITY_LABEL, NAMESPACE_REGION_LABEL } from "../namespace/settings";
import { emptyForm, fromForm, toForm, validateForm, type WebApplicationForm } from "./form";
import { regionChoice, regionProblem } from "./region";

const REQUIRED = { [NAMESPACE_REGION_LABEL]: "sea", [NAMESPACE_AFFINITY_LABEL]: "required" };
const PREFERRED = { [NAMESPACE_REGION_LABEL]: "sea", [NAMESPACE_AFFINITY_LABEL]: "preferred" };
// Placed before there was an affinity, which means required
const PLACED = { [NAMESPACE_REGION_LABEL]: "sea" };

/**
 * @param changes
 * @returns
 */
function form(changes: Partial<WebApplicationForm> = {}): WebApplicationForm {
  return { ...emptyForm("team"), name: "shop", repository: "nginx", ...changes };
}

describe("an application's region", () => {
  test("can be chosen in a namespace with no region", () => {
    expect(regionChoice({})).toEqual({ open: true, namespaceRegion: "", affinity: "required" });
    expect(regionProblem(form({ region: "eur" }), {})).toBeUndefined();
  });

  test("can be chosen in a namespace that only prefers one", () => {
    expect(regionChoice(PREFERRED).open).toBe(true);
    expect(regionProblem(form({ region: "eur" }), PREFERRED)).toBeUndefined();
  });

  test("can't be chosen in a namespace that requires one", () => {
    expect(regionChoice(REQUIRED).open).toBe(false);
    expect(regionChoice(PLACED).open).toBe(false);
    expect(regionProblem(form({ region: "eur" }), REQUIRED)).toContain(
      "team requires its pods to run in Southeast Asia",
    );
  });

  test("may be the region the namespace requires", () => {
    expect(regionProblem(form({ region: "sea" }), REQUIRED)).toBeUndefined();
  });

  test("is offered when the namespace couldn't be read", () => {
    expect(regionChoice(undefined).open).toBe(true);
  });

  test("goes into the spec, and is left out when blank", () => {
    expect(fromForm(form({ region: " eur " })).spec.region).toBe("eur");
    expect("region" in fromForm(form()).spec).toBe(false);

    const placed = fromForm(form({ region: "eur" }));
    expect(toForm(placed).region).toBe("eur");
    expect("region" in fromForm(form(), placed).spec).toBe(false);
  });

  test("has to be a region code", () => {
    expect(validateForm(form({ region: "South East" })).region).toBe("A region code, such as sea.");
    expect(validateForm(form({ region: "sea" })).region).toBeUndefined();
  });
});
