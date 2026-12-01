import { describe, expect, test } from "bun:test";

import { connectionsProblem, envPrefix } from "../webapp/form";
import { apiNameProblem, apiNames, apisFromNames, apiTitle, speaksAll } from "./apis";
import {
  connectionEnv,
  mayConnect,
  offeringChoice,
  offeringsSpeaking,
  usableOfferings,
  type OfferingChoice,
} from "./present";

const choice = (namespace: string, name: string, extra: Partial<OfferingChoice> = {}): OfferingChoice => ({
  namespace,
  name,
  title: name,
  description: "",
  protocol: "http",
  apis: [],
  shareWith: [],
  ready: true,
  hasSecret: false,
  values: [],
  ...extra,
});

describe("which offerings an application may use", () => {
  const choices = [
    choice("cc-office", "cache", { title: "Shared Redis", shareWith: ["team-shop"] }),
    choice("cc-office", "mariadb", { title: "Shared MariaDB" }),
    choice("team-shop", "search", { title: "Search" }),
  ];

  test("its own namespace's and those shared with it, its own first", () => {
    expect(usableOfferings(choices, "team-shop").map((each) => each.name)).toEqual(["search", "cache"]);
    expect(usableOfferings(choices, "cc-office").map((each) => each.name)).toEqual(["mariadb", "cache"]);
    expect(mayConnect(choices[1]!, "team-shop")).toBe(false);
  });
});

describe("what a connection sets", () => {
  test("variables named for the connection, or the offering", () => {
    const search = choice("catalogue", "search", { values: ["region"] });
    expect(connectionEnv(search, "", "shop").variables).toEqual([
      "SEARCH_HOST",
      "SEARCH_PORT",
      "SEARCH_URL",
      "SEARCH_TYPE",
      "SEARCH_REGION",
    ]);
    expect(connectionEnv(search, "product-search", "shop").variables[0]).toBe("PRODUCT_SEARCH_HOST");
  });

  test("which APIs it speaks, when the offering says", () => {
    const models = choice("cc-ai", "models", { apis: ["openai.chat-completions"] });
    expect(connectionEnv(models, "", "cc-office").variables).toContain("MODELS_APIS");
    expect(connectionEnv(choice("a", "b"), "", "a").variables).not.toContain("B_APIS");
  });

  test("credentials only within the offering's namespace", () => {
    const cache = choice("cc-office", "cache", { hasSecret: true });
    expect(connectionEnv(cache, "", "cc-office").credentials).toBe("given");
    expect(connectionEnv(cache, "", "team-shop").credentials).toBe("withheld");
    expect(connectionEnv(choice("a", "b"), "", "a").credentials).toBe("none");
  });

  test("names become prefixes as Cirrus makes them, and can't collide", () => {
    expect(envPrefix("product-search.v2")).toBe("PRODUCT_SEARCH_V2");
    expect(envPrefix("3d")).toBe("_3D");
    expect(
      connectionsProblem([
        { offering: "search", namespace: "", name: "" },
        { offering: "other", namespace: "", name: "search" },
      ]),
    ).toContain("both set SEARCH_*");
    expect(
      connectionsProblem([
        { offering: "search", namespace: "", name: "" },
        { offering: "", namespace: "", name: "" },
      ]),
    ).toBeUndefined();
  });
});

describe("the APIs an offering speaks", () => {
  test("are read from its spec, each once", () => {
    const offering = offeringChoice({
      metadata: { name: "models", namespace: "cc-ai" },
      spec: {
        title: "Local models",
        service: { name: "models" },
        apis: [{ name: "openai.chat-completions" }, { name: "rerank" }, { name: "openai.chat-completions" }],
      },
    });
    expect(offering.apis).toEqual(["openai.chat-completions", "rerank"]);
    expect(apiNames(undefined)).toEqual([]);
  });

  test("find the offerings that speak all of what's wanted", () => {
    const choices = [
      choice("cc-ai", "models", { apis: ["openai.chat-completions", "openai.embeddings"] }),
      choice("cc-ai", "chat-only", { apis: ["openai.chat-completions"] }),
      choice("cc-office", "files", { apis: ["s3"] }),
    ];
    expect(offeringsSpeaking(choices, ["openai.embeddings"]).map((each) => each.name)).toEqual(["models"]);
    expect(offeringsSpeaking(choices, ["openai.chat-completions"]).map((each) => each.name)).toEqual([
      "models",
      "chat-only",
    ]);
    expect(speaksAll(["s3"], [])).toBe(true);
  });

  test("names are lower case and dotted, known or not", () => {
    expect(apiNameProblem("openai.chat-completions")).toBeUndefined();
    expect(apiNameProblem("example.inventory")).toBeUndefined();
    expect(apiNameProblem("OpenAI")).toBeDefined();
    expect(apiNameProblem("openai..chat")).toBeDefined();
    expect(apiNameProblem("")).toBeDefined();
    expect(apiTitle("s3")).toBe("S3");
    expect(apiTitle("example.inventory")).toBe("example.inventory");
  });

  test("a schema stays with its API when the list changes", () => {
    const before = [{ name: "openapi", schema: "https://example.com/openapi.json" }, { name: "mcp" }];
    expect(apisFromNames(["openapi", "s3"], before)).toEqual([
      { name: "openapi", schema: "https://example.com/openapi.json" },
      { name: "s3" },
    ]);
  });
});
