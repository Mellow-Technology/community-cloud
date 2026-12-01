import { describe, expect, test } from "bun:test";

import { connectsValue, dockerfileLabels, labelsFor, needsOf } from "./labels";

describe("an application's needs", () => {
  test("are read from the fields that ask for something", () => {
    expect(
      needsOf({
        image: { repository: "app" },
        postgres: {},
        bucket: { quota: "5Gi" },
        migrations: { command: ["bin/rails"], args: ["db:migrate"] },
        healthCheck: { path: "/up" },
      }),
    ).toEqual({ postgres: true, bucket: true, migrate: ["bin/rails", "db:migrate"], health: "/up" });
  });

  test("are nothing for an application that asks for nothing", () => {
    expect(needsOf({ image: { repository: "app" } })).toEqual({});
  });
});

describe("the labels", () => {
  test("leave out what isn't needed rather than saying false", () => {
    expect(labelsFor({ postgres: true, rabbitmq: false })).toEqual({ "technology.community-cloud.postgres": "true" });
  });

  test("keep the migration command in exec form", () => {
    expect(labelsFor({ migrate: ["npx", "prisma", "migrate", "deploy"] })).toEqual({
      "technology.community-cloud.migrate": '["npx","prisma","migrate","deploy"]',
    });
  });
});

describe("the Dockerfile's LABEL", () => {
  test("has one label a line, quoted so the JSON survives", () => {
    expect(dockerfileLabels({ postgres: true, migrate: ["bin/rails", "db:migrate"], health: "/up" })).toBe(
      [
        'LABEL technology.community-cloud.postgres="true" \\',
        '      technology.community-cloud.migrate="[\\"bin/rails\\",\\"db:migrate\\"]" \\',
        '      technology.community-cloud.health="/up"',
      ].join("\n"),
    );
  });

  test("escapes what the shell-like quoting would otherwise expand", () => {
    expect(dockerfileLabels({ migrate: ["sh", "-c", "echo $HOME"] })).toContain("\\$HOME");
  });

  test("is nothing when there's nothing to say", () => {
    expect(dockerfileLabels({})).toBeUndefined();
  });
});

describe("connects", () => {
  test("comes from connections that say what they're used for, and those the labels made", () => {
    const needs = needsOf(
      {
        image: { repository: "app" },
        connections: [
          { offering: "models", name: "llm", apis: ["openai.chat-completions", "openai.embeddings"] },
          { offering: "search" },
        ],
      },
      {
        image: "app:1",
        applied: [
          { field: "connections.s3", value: "cc-office/files", evidence: "image label", image: "app:1", apis: ["s3"] },
          // One the spec has by name wins
          { field: "connections.llm", value: "cc-ai/other", evidence: "image label", image: "app:1", apis: ["mcp"] },
          { field: "postgres", evidence: "image label", image: "app:1" },
        ],
      },
    );
    expect(needs.connects).toEqual([
      { name: "llm", apis: ["openai.chat-completions", "openai.embeddings"] },
      { name: "s3", apis: ["s3"] },
    ]);
    expect(labelsFor(needs)["technology.community-cloud.connects"]).toBe(
      "llm=openai.chat-completions+openai.embeddings, s3",
    );
  });

  test("names a connection when it isn't the API's own", () => {
    expect(connectsValue([{ name: "files", apis: ["s3"] }])).toBe("files=s3");
    expect(needsOf({ image: { repository: "app" }, connections: [{ offering: "search" }] }).connects).toBeUndefined();
  });
});
