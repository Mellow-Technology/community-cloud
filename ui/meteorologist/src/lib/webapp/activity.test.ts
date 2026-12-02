import { describe, expect, test } from "bun:test";

import { activityOf, announcementsFor, summarize, type AppSummary } from "./activity";
import type { WebApplication } from "./types";

/**
 * A summary, as the stream sends it.
 *
 * @param name
 * @param health
 * @param moves
 * @returns
 */
function app(name: string, health: AppSummary["health"], moves: AppSummary["moves"] = []): AppSummary {
  return {
    namespace: "team",
    name,
    health,
    moves,
    ...(health === "progressing" ? { message: "1 of 2 pods ready" } : {}),
  };
}

const copying = { volume: "data", to: "node-b", failed: false };
const failed = { volume: "data", to: "node-b", failed: true, message: "rsync gave up" };

describe("summarize", () => {
  test("keeps the health and the moves", () => {
    const resource: WebApplication = {
      apiVersion: "community-cloud.technology/v1alpha1",
      kind: "WebApplication",
      metadata: { name: "shop", namespace: "team", generation: 1, deletionTimestamp: "2026-12-02T00:00:00Z" },
      spec: { image: { repository: "nginx" } },
      status: {
        volumes: [
          {
            name: "data",
            claim: "shop-data",
            moving: { to: "node-b", fromClaim: "a", toClaim: "b", phase: "Copying" },
          },
          { name: "cache", claim: "shop-cache" },
        ],
      },
    };
    expect(summarize(resource)).toEqual({
      namespace: "team",
      name: "shop",
      health: "deleting",
      message: "Cirrus is removing what it made for this application.",
      moves: [{ volume: "data", to: "node-b", failed: false }],
    });
  });
});

describe("activityOf", () => {
  test("nothing under way says nothing", () => {
    expect(activityOf([app("shop", "healthy")])).toEqual([]);
  });

  test("one rollout names it and links to it", () => {
    expect(activityOf([app("shop", "progressing"), app("blog", "healthy")])).toEqual([
      { id: "rollouts", label: "Rolling out shop", detail: "1 of 2 pods ready", href: "/apps/team/shop" },
    ]);
  });

  test("several are counted, and link to the list", () => {
    const [line] = activityOf([app("shop", "progressing"), app("blog", "pending")]);
    expect(line).toEqual({ id: "rollouts", label: "Rolling out 2 applications", detail: "blog, shop", href: "/apps" });
  });

  test("a move under way is said, a failed one isn't", () => {
    expect(activityOf([app("shop", "healthy", [copying]), app("blog", "healthy", [failed])])).toEqual([
      { id: "moves", label: "Moving shop's data to node-b", detail: undefined, href: "/apps/team/shop" },
    ]);
  });

  test("deletions come last", () => {
    expect(activityOf([app("old", "deleting"), app("shop", "progressing")]).map((line) => line.id)).toEqual([
      "rollouts",
      "deletions",
    ]);
  });
});

describe("announcementsFor", () => {
  test("a rollout finishing", () => {
    expect(announcementsFor(app("shop", "progressing"), app("shop", "healthy"))).toEqual([
      { label: "Rolled out shop", tone: "success", href: "/apps/team/shop" },
    ]);
  });

  test("starting to fail, with why", () => {
    const after = { ...app("shop", "failing"), message: "CrashLoopBackOff" };
    expect(announcementsFor(app("shop", "progressing"), after)).toEqual([
      { label: "shop is failing: CrashLoopBackOff", tone: "danger", href: "/apps/team/shop" },
    ]);
  });

  test("a move finishing, or failing", () => {
    expect(
      announcementsFor(app("shop", "healthy", [copying]), app("shop", "healthy")).map((each) => each.label),
    ).toEqual(["Moved shop's data to node-b"]);
    expect(announcementsFor(app("shop", "healthy", [copying]), app("shop", "healthy", [failed]))).toEqual([
      { label: "Moving shop's data to node-b failed", tone: "danger", href: "/apps/team/shop" },
    ]);
  });

  test("nothing when nothing changed, even when it's failing", () => {
    expect(announcementsFor(app("shop", "failing"), app("shop", "failing"))).toEqual([]);
    expect(announcementsFor(app("shop", "healthy"), app("shop", "healthy"))).toEqual([]);
  });
});
