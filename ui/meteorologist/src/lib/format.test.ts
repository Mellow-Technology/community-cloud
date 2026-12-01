import { expect, test } from "bun:test";

import { when } from "./format";

test("times are written in UTC, the same everywhere", () => {
  // The runtime's locale data decides the joining word
  expect(when("2026-12-01T07:39:32Z")).toMatch(/^1 Dec 2026,? (at )?07:39 UTC$/);
  expect(when(undefined)).toBeUndefined();
});
