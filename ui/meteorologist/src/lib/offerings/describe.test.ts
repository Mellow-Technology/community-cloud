import { describe, expect, test } from "bun:test";

import { describeService } from "./describe";

describe("a service's description, set out", () => {
  test("prose with no endpoints is left as written", () => {
    expect(describeService("Redis for caches and sessions. Nothing in it is kept.")).toEqual({
      prose: "Redis for caches and sessions. Nothing in it is kept.",
      endpoints: [],
      points: [],
    });
  });

  test("sentences that start with a method and a path are endpoints", () => {
    expect(
      describeService("Search over the catalogue. POST /query with a JSON body. GET /health says whether it's up."),
    ).toEqual({
      prose: "Search over the catalogue.",
      endpoints: [
        { method: "POST", path: "/query", note: "with a JSON body" },
        { method: "GET", path: "/health", note: "says whether it's up" },
      ],
      points: [],
    });
  });

  test("a path that ends its sentence loses the full stop, and one inside a path is kept", () => {
    expect(describeService("GET /v1.2/items. DELETE /v1.2/items/{id}").endpoints).toEqual([
      { method: "GET", path: "/v1.2/items", note: "" },
      { method: "DELETE", path: "/v1.2/items/{id}", note: "" },
    ]);
  });

  test("a method in the middle of a sentence, or in lower case, isn't an endpoint", () => {
    const text = "Call GET /models to list them. Get in touch with the owners first.";
    expect(describeService(text)).toEqual({ prose: text, endpoints: [], points: [] });
  });

  test("a list's lines are endpoints or points", () => {
    expect(describeService("The shop's API.\n- GET /orders lists orders\n- Needs a token\n* POST /orders")).toEqual({
      prose: "The shop's API.",
      endpoints: [
        { method: "GET", path: "/orders", note: "lists orders" },
        { method: "POST", path: "/orders", note: "" },
      ],
      points: ["Needs a token"],
    });
  });

  test("nothing gives nothing", () => {
    expect(describeService("")).toEqual({ prose: "", endpoints: [], points: [] });
  });
});
