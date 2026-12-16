import { expect, test } from "bun:test";

import type { Permission } from "../kube/client";
import type { Namespace } from "../kube/types";
import { storageNamespaces } from "./namespaces";

const on = { "storage.community-cloud.technology/buckets": "true" };
const namespaces: Namespace[] = [
  { metadata: { name: "shop", labels: on } },
  { metadata: { name: "blog", labels: on } },
  { metadata: { name: "seaweedfs" } },
  { metadata: { name: "was-on", labels: { "storage.community-cloud.technology/buckets": "false" } } },
];

/** Someone who may do things where `allowed` says. */
const viewer = (allowed: (asked: Permission) => boolean) => ({ canI: async (asked: Permission) => allowed(asked) });
const names = (found: Namespace[]) => found.map((ns) => ns.metadata.name);

test("only namespaces with Buckets on, even for a cluster admin", async () => {
  expect(
    names(
      await storageNamespaces(
        viewer(() => true),
        namespaces,
      ),
    ),
  ).toEqual(["shop", "blog"]);
});

test("and only where the person may list buckets", async () => {
  const asked: Permission[] = [];
  const found = await storageNamespaces(
    viewer((each) => {
      asked.push(each);
      return each.namespace === "blog";
    }),
    namespaces,
  );
  expect(names(found)).toEqual(["blog"]);
  expect(asked[0]).toMatchObject({ verb: "list", resource: "buckets", group: "seaweed.seaweedfs.com" });
});

test("nothing is asked when no namespace has them", async () => {
  const kube = {
    canI: async () => {
      throw new Error("shouldn't be needed");
    },
  };
  expect(await storageNamespaces(kube, namespaces.slice(2))).toEqual([]);
});
