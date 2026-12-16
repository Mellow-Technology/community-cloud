import { expect, test } from "bun:test";

import { navigation, NOTHING_EXTRA } from "./navigation";

const labels = (reach: Parameters<typeof navigation>[0]) => navigation(reach).map(({ label }) => label);

test("organizations, the office and the map are for cluster admins", () => {
  expect(labels({ admin: false, storage: true })).toEqual(["Overview", "Namespaces", "Applications", "Storage"]);
  expect(labels({ admin: true, storage: true })).toEqual([
    "Overview",
    "Namespaces",
    "Applications",
    "Storage",
    "Organizations",
    "Office",
    "Map",
  ]);
});

test("storage is for someone with buckets to see", () => {
  expect(labels(NOTHING_EXTRA)).toEqual(["Overview", "Namespaces", "Applications"]);
});
