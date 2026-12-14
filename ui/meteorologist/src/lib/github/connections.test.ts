import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { CONNECTION_LABEL, FORGE_ANNOTATION, REGISTRY_ANNOTATION, URL_ANNOTATION } from "../forgejo/connections";
import { apiUrl, connectionProblem, connectionsIn, imageFor, registryOf, tokenPage } from "./connections";

describe("connections", () => {
  test("are the forge connections that say they're GitHub's", () => {
    const connections = connectionsIn([
      { name: "registry", type: "kubernetes.io/dockerconfigjson" },
      {
        name: "codeberg",
        type: "Opaque",
        labels: { [CONNECTION_LABEL]: "true" },
        annotations: { [FORGE_ANNOTATION]: "forgejo", [URL_ANNOTATION]: "https://codeberg.org" },
      },
      {
        name: "work",
        type: "Opaque",
        labels: { [CONNECTION_LABEL]: "true" },
        annotations: {
          [FORGE_ANNOTATION]: "github",
          [URL_ANNOTATION]: "https://git.example.test/",
          [REGISTRY_ANNOTATION]: "registry.example.test",
        },
      },
      {
        name: "github",
        type: "Opaque",
        labels: { [CONNECTION_LABEL]: "true" },
        annotations: { [FORGE_ANNOTATION]: "github" },
      },
    ]);
    expect(connections).toEqual([
      { name: "github", url: "https://github.com", registry: "ghcr.io", createdAt: undefined },
      { name: "work", url: "https://git.example.test", registry: "registry.example.test", createdAt: undefined },
    ]);
  });

  test("find the API and the registry from the address people use", () => {
    expect(apiUrl("https://github.com/")).toBe("https://api.github.com");
    expect(apiUrl("https://acme.ghe.com")).toBe("https://api.acme.ghe.com");
    expect(apiUrl("https://git.example.test")).toBe("https://git.example.test/api/v3");
    expect(apiUrl("http://ghes.internal:8080")).toBe("http://ghes.internal:8080/api/v3");
    expect(registryOf("https://github.com")).toBe("ghcr.io");
    expect(registryOf("https://acme.ghe.com")).toBe("containers.acme.ghe.com");
    expect(registryOf("https://git.example.test")).toBe("containers.git.example.test");
  });

  test("find the API where Cirrus does", () => {
    // Cirrus's own test of the same addresses
    const cirrus = readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src/forge/github.rs"), "utf8");
    for (const address of ["https://acme.ghe.com", "https://git.acme.example/", "http://ghes.internal:8080"]) {
      const expected = cirrus.match(new RegExp(`api_url\\("${address}"\\), "([^"]+)"`))?.[1];
      expect(expected).toBeDefined();
      expect(apiUrl(address)).toBe(expected!);
    }
  });

  test("name an image after its repository, in lower case", () => {
    expect(imageFor({ registry: "ghcr.io" }, "Acme-Shop/Checkout")).toBe("ghcr.io/acme-shop/checkout");
  });

  test("need a name, an address and a token", () => {
    expect(connectionProblem("github", "https://github.com", "ghp_x")).toBeUndefined();
    expect(connectionProblem("Git Hub", "https://github.com", "ghp_x")).toContain("lower-case");
    expect(connectionProblem("github", "github.com/acme", "ghp_x")).toContain("address");
    expect(connectionProblem("github", "https://github.com", " ")).toContain("token");
    expect(tokenPage("https://github.com/")).toBe("https://github.com/settings/tokens");
  });
});
