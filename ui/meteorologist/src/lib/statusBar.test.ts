import { describe, expect, test } from "bun:test";

import { ordered, type StatusEntry } from "./statusBar";

const entry = (id: string, kind: StatusEntry["kind"]): StatusEntry => ({ id, kind, tone: "neutral", label: id });

describe("ordered", () => {
  test("messages, newest first, then what's under way, then the connection", () => {
    const shown = ordered([
      entry("live", "connection"),
      entry("rollout", "activity"),
      entry("saved", "message"),
      entry("move", "activity"),
      entry("deleted", "message"),
    ]);
    expect(shown.map((each) => each.id)).toEqual(["deleted", "saved", "rollout", "move", "live"]);
  });
});
