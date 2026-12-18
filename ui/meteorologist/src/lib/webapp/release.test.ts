import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fromForm, toForm } from "./form";
import {
  PROMOTED_CONDITION,
  promotionCandidates,
  releaseReference,
  releaseState,
  withPromoted,
  withReleasePolicy,
} from "./release";
import type { Release, WebApplication } from "./types";

const REPOSITORY = "registry.gitlab.com/acme/shop";

/**
 * A release of the shop, by digest.
 *
 * @param commit
 * @returns
 */
function release(commit: string): Release {
  return { commit, tag: commit, digest: `sha256:${commit}`, repository: REPOSITORY };
}

/**
 * An application that has rolled out one release and found another.
 *
 * @param name
 * @param running the commit it runs
 * @param newest the newest commit found, when it isn't the same
 * @param rolledOut
 * @returns
 */
function app(name: string, running: string, newest = running, rolledOut = true): WebApplication {
  return {
    apiVersion: "community-cloud.technology/v1alpha1",
    kind: "WebApplication",
    metadata: { name, namespace: "team" },
    spec: { image: { repository: REPOSITORY } },
    status: {
      conditions: [{ type: "RolledOut", status: rolledOut ? "True" : "False", reason: "", message: "" }],
      release: release(newest),
      deployedImage: releaseReference(release(running)),
    },
  };
}

describe("release state", () => {
  test("says nothing is waiting for one that takes images as they come", () => {
    expect(releaseState(app("shop", "aaa", "bbb"))).toEqual({
      policy: "automatic",
      running: `${REPOSITORY}@sha256:aaa`,
    });
  });

  test("names the newer release one that waits hasn't been given", () => {
    const held = withReleasePolicy(app("shop", "aaa"), "promote");
    expect(held.spec.release).toEqual({ policy: "promote", promoted: release("aaa") });
    expect(releaseState(held).waiting).toBeUndefined();

    const behind = { ...held, status: { ...held.status, release: release("bbb") } };
    expect(releaseState(behind).waiting).toEqual(release("bbb"));
    expect(releaseState(behind).promoted).toEqual(release("aaa"));
  });

  test("promotes nothing when it can't tell what's running, and Cirrus holds it there", () => {
    // Mid-rollout: the newest isn't what's deployed
    const held = withReleasePolicy(app("shop", "aaa", "bbb"), "promote");
    expect(held.spec.release).toEqual({ policy: "promote" });
    expect(releaseState(held).waiting).toEqual(release("bbb"));
  });

  test("passes on why what was promoted can't be run", () => {
    const held = withPromoted(app("shop", "aaa"), { ...release("ccc"), repository: "registry.gitlab.com/acme/other" });
    held.status?.conditions?.push({
      type: PROMOTED_CONDITION,
      status: "False",
      reason: "WrongRepository",
      message: "from elsewhere",
    });
    expect(releaseState(held).problem).toBe("from elsewhere");
  });

  test("going back to automatic drops the release", () => {
    const held = withPromoted(app("shop", "aaa"), release("aaa"));
    expect(withReleasePolicy(held, "automatic").spec.release).toBeUndefined();
  });
});

describe("what can be promoted", () => {
  test("is its own newest, and what a copy from the same repository runs", () => {
    const shop = withReleasePolicy(app("shop", "aaa"), "promote");
    const behind = { ...shop, status: { ...shop.status, release: release("bbb") } };
    const staging = app("shop-staging", "ccc");
    expect(promotionCandidates(behind, [behind, staging])).toEqual([
      { from: undefined, release: release("bbb"), reference: `${REPOSITORY}@sha256:bbb` },
      { from: "shop-staging", release: release("ccc"), reference: `${REPOSITORY}@sha256:ccc` },
    ]);
  });

  test("leaves out what it already runs, and lists an image once", () => {
    const shop = withReleasePolicy(app("shop", "aaa"), "promote");
    const behind = { ...shop, status: { ...shop.status, release: release("bbb") } };
    expect(promotionCandidates(behind, [app("shop-staging", "bbb"), app("shop-old", "aaa")])).toHaveLength(1);
  });

  test("takes nothing from a copy still rolling out, or from another repository", () => {
    const shop = withReleasePolicy(app("shop", "aaa"), "promote");
    const rolling = app("shop-staging", "bbb", "ccc");
    const unsettled = app("shop-preview", "ddd", "ddd", false);
    const other = app("api", "eee");
    other.spec.image.repository = "registry.gitlab.com/acme/api";
    expect(promotionCandidates(shop, [rolling, unsettled, other])).toEqual([]);
  });
});

describe("kept in step with Cirrus", () => {
  const cirrus = (file: string) =>
    readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src", file), "utf8");

  test("the condition's name", () => {
    expect(cirrus("conditions.rs")).toContain(`pub const PROMOTED: &str = "${PROMOTED_CONDITION}";`);
  });

  test("the policy's spelling, and how a release is referred to", () => {
    const crd = cirrus("crd.rs");
    expect(crd).toMatch(/#\[serde\(rename_all = "lowercase"\)\]\npub enum ReleasePolicy \{[^}]*Automatic,\s+Promote,/);
    expect(crd).toContain('Some(digest) => format!("{}@{}", self.repository, digest)');
    expect(crd).toContain('None => format!("{}:{}", self.repository, self.tag)');
  });
});

describe("the edit form", () => {
  test("keeps what was promoted when an application is saved", () => {
    const held = withPromoted(app("shop", "aaa"), release("aaa"));
    expect(fromForm(toForm(held), held).spec.release).toEqual({ policy: "promote", promoted: release("aaa") });
  });
});
