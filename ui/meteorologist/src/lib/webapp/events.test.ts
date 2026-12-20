import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fixtureClient } from "../kube/fixtures";
import { CIRRUS_REPORTER, happenedAt, history, type KubeEvent } from "./events";

const REPOSITORY = join(import.meta.dir, "../../../../..");

describe("an application's history", () => {
  test("is its events, newest first", () => {
    const events: KubeEvent[] = [
      { reason: "Migrating", action: "RolledOut", type: "Normal", eventTime: "2026-12-20T10:00:00.000Z" },
      { reason: "RolledOut", action: "RolledOut", type: "Normal", eventTime: "2026-12-20T10:03:00.000Z" },
      { reason: "Progressing", action: "RolledOut", type: "Normal", eventTime: "2026-12-20T10:02:00.000Z" },
    ];

    expect(history(events).map((each) => each.reason)).toEqual(["RolledOut", "Progressing", "Migrating"]);
  });

  test("tells what went wrong from what went as it should", () => {
    const [failed, fine] = history([
      {
        reason: "MigrationFailed",
        action: "RolledOut",
        type: "Warning",
        message: "shop-migrate-abc failed",
        eventTime: "2026-12-20T10:01:00.000Z",
      },
      { reason: "Registered", action: "WebhookRegistered", type: "Normal", eventTime: "2026-12-20T10:00:00.000Z" },
    ]);

    expect(failed).toEqual({
      at: "2026-12-20T10:01:00.000Z",
      warning: true,
      reason: "MigrationFailed",
      about: "RolledOut",
      detail: "shop-migrate-abc failed",
      count: 1,
    });
    expect(fine?.warning).toBe(false);
    // Nothing to say rather than an empty string to draw
    expect(fine?.detail).toBeUndefined();
  });

  test("takes its time from whichever API wrote the event", () => {
    // The newer API, as Cirrus writes: only eventTime
    expect(happenedAt({ eventTime: "2026-12-20T10:00:00.000Z" })).toBe("2026-12-20T10:00:00.000Z");
    // The older, as kubectl's own are: the last time it was seen
    expect(happenedAt({ firstTimestamp: "2026-12-20T09:00:00.000Z", lastTimestamp: "2026-12-20T09:30:00.000Z" })).toBe(
      "2026-12-20T09:30:00.000Z",
    );
    expect(happenedAt({ creationTimestamp: "2026-12-20T08:00:00.000Z" })).toBe("2026-12-20T08:00:00.000Z");
    expect(happenedAt({})).toBeUndefined();
  });

  test("counts one reported more than once, and keeps to what a page should hold", () => {
    const many: KubeEvent[] = Array.from({ length: 80 }, (_, index) => ({
      reason: "PodsDegraded",
      eventTime: new Date(Date.UTC(2026, 11, 20, 10, index)).toISOString(),
    }));

    const shown = history(many);
    expect(shown).toHaveLength(50);
    // The newest are the ones kept
    expect(shown[0]?.at).toBe(new Date(Date.UTC(2026, 11, 20, 10, 79)).toISOString());
    expect(history([{ reason: "PodsFailing", count: 4 }])[0]?.count).toBe(4);
    expect(history([{ reason: "PodsFailing", count: 0 }])[0]?.count).toBe(1);
  });

  test("is there in the fixtures for an application that's running, and empty for one that isn't there", async () => {
    const kube = fixtureClient();
    const events = await kube.listApplicationEvents("team-shop", "shop");

    expect(history(events).map((each) => each.reason)).toContain("RolledOut");
    expect(events.every((event) => event.reportingComponent === CIRRUS_REPORTER)).toBe(true);
    expect(await kube.listApplicationEvents("team-shop", "no-such-application")).toEqual([]);
  });
});

describe("what Meteorologist and Cirrus agree on about events", () => {
  const cirrus = readFileSync(join(REPOSITORY, "operators/cirrus/src/reconcile/events.rs"), "utf8");

  test("who they're from", () => {
    expect(cirrus).toContain(`const REPORTER: &str = "${CIRRUS_REPORTER}";`);
  });

  test("that they're about the WebApplication, which is what they're asked for by", () => {
    expect(cirrus).toContain("regarding: Some(app.object_ref(&()))");
    const client = readFileSync(join(import.meta.dir, "../kube/apiServer.ts"), "utf8");
    expect(client).toContain("involvedObject.kind=WebApplication,involvedObject.name=${name}");
  });

  test("that the empty history's day is what the installer sets", () => {
    const installer = readFileSync(join(REPOSITORY, "installer/src/cli/commands/K3s.ts"), "utf8");
    const page = readFileSync(join(import.meta.dir, "../../components/AppHistory.tsx"), "utf8");
    expect(installer).toContain('export const EVENT_TTL = "24h";');
    expect(page).toContain("keeps them for a day");
  });
});
