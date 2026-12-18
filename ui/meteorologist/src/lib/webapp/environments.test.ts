import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { deletionSummary } from "./deletion";
import {
  ENVIRONMENT_LABEL,
  SEPARATED_CONDITION,
  SIGN_IN_CONDITION,
  environmentForm,
  environmentNameProblem,
  environmentsOf,
  separation,
  signIn,
} from "./environments";
import { fromForm, toForm } from "./form";
import type { WebApplication } from "./types";

/**
 * An application in the team's namespace.
 *
 * @param name
 * @param environment the application it's an environment of, and the
 *   environment's name
 * @returns
 */
function app(name: string, environment?: [string, string]): WebApplication {
  return {
    apiVersion: "community-cloud.technology/v1alpha1",
    kind: "WebApplication",
    metadata: { name, namespace: "team" },
    spec: {
      image: { repository: "registry.gitlab.com/acme/shop", tag: "main" },
      ...(environment && { environment: { of: environment[0], name: environment[1] } }),
    },
  };
}

const shop: WebApplication = {
  ...app("shop"),
  spec: {
    image: { repository: "registry.gitlab.com/acme/shop", tag: "main" },
    replicas: 3,
    hostnames: ["shop.example.org"],
    postgres: {},
    env: [{ name: "NODE_ENV", value: "production" }],
    secrets: [{ name: "STRIPE_KEY", description: "Payments" }],
    volumes: [{ name: "uploads", mountPath: "/uploads", size: "5Gi", node: "node-a" }],
    offers: { description: "The shop's API", protocol: "http" },
    release: { policy: "promote" },
    migrations: { command: ["npm", "run", "migrate"] },
  },
  status: { environment: { secrets: [{ name: "STRIPE_KEY", set: true }] } },
};

describe("a new environment", () => {
  const made = fromForm(environmentForm(shop, "staging"));

  test("is an application of its own that names the one it's of", () => {
    expect(made.metadata).toEqual({ name: "shop-staging", namespace: "team" });
    expect(made.spec.environment).toEqual({ of: "shop", name: "staging" });
  });

  test("takes the application's settings", () => {
    expect(made.spec.image.repository).toBe("registry.gitlab.com/acme/shop");
    expect(made.spec.postgres).toEqual({});
    expect(made.spec.env).toEqual([{ name: "NODE_ENV", value: "production" }]);
    expect(made.spec.migrations?.command).toEqual(["npm", "run", "migrate"]);
  });

  test("but not what would make it the application, or reach its people", () => {
    expect(made.spec.hostnames).toBeUndefined();
    expect(made.spec.offers).toBeUndefined();
    expect(made.spec.replicas).toBe(1);
    expect(made.spec.volumes?.[0]).not.toHaveProperty("node");
    // It takes new images as they come, whatever the application does
    expect(made.spec.release).toBeUndefined();
  });

  test("keeps secrets by name and asks for their values again", () => {
    expect(made.spec.secrets).toEqual([{ name: "STRIPE_KEY", description: "Payments" }]);
    const row = environmentForm(shop, "staging").env.find((each) => each.name === "STRIPE_KEY");
    expect(row).toMatchObject({ secret: true, stored: false, value: "" });
  });

  test("stays the environment it was made as when it's edited", () => {
    const staging = app("shop-staging", ["shop", "staging"]);
    const form = { ...toForm(staging), environmentOf: "other", environmentName: "qa" };
    expect(fromForm(form, staging).spec.environment).toEqual({ of: "shop", name: "staging" });
  });
});

describe("an application's environments", () => {
  test("are the ones in its namespace that name it, by name", () => {
    const elsewhere = { ...app("shop-qa", ["shop", "qa"]), metadata: { name: "shop-qa", namespace: "other" } };
    const found = environmentsOf(app("shop"), [
      app("shop-staging", ["shop", "staging"]),
      app("api-staging", ["api", "staging"]),
      app("shop-preview", ["shop", "preview"]),
      elsewhere,
      app("shop"),
    ]);
    expect(found.map((each) => each.metadata.name)).toEqual(["shop-preview", "shop-staging"]);
  });

  test("go with it when it's deleted, which the dialog says", () => {
    expect(deletionSummary(app("shop"), ["shop-staging"]).removed.join(" ")).toContain("shop-staging");
    expect(deletionSummary(app("shop")).removed.join(" ")).not.toContain("environment");
  });

  test("say whether they're kept apart", () => {
    const staging = app("shop-staging", ["shop", "staging"]);
    expect(separation(app("shop"))).toBeUndefined();
    expect(separation(staging)).toBeUndefined();
    staging.status = { conditions: [{ type: SEPARATED_CONDITION, status: "False", reason: "NoCilium", message: "" }] };
    expect(separation(staging)).toEqual({ apart: false, message: "NoCilium" });
  });
});

describe("who can open an environment", () => {
  const withSignIn = (status: "True" | "False", reason: string, isPublic = false) => {
    const staging = app("shop-staging", ["shop", "staging"]);
    staging.spec.environment!.public = isPublic || undefined;
    staging.status = { conditions: [{ type: SIGN_IN_CONDITION, status, reason, message: "" }] };
    return staging;
  };

  test("is people who sign in, unless it was made public", () => {
    expect(signIn(app("shop"))).toBeUndefined();
    expect(signIn(app("shop-staging", ["shop", "staging"]))).toBeUndefined();
    expect(signIn(withSignIn("True", "Required"))?.state).toBe("signIn");
    expect(signIn(withSignIn("False", "Public", true))?.state).toBe("public");
    expect(signIn(withSignIn("False", "NoHostnames"))?.state).toBe("unreached");
  });

  test("is nobody when the sign-in couldn't be made, which isn't the same as public", () => {
    expect(signIn(withSignIn("False", "NotSetUp"))?.state).toBe("closed");
    expect(signIn(withSignIn("False", "Failed"))?.state).toBe("closed");
  });

  test("is behind a sign-in when it's made, and the form can change that later", () => {
    const made = fromForm(environmentForm(shop, "staging"));
    expect(made.spec.environment).toEqual({ of: "shop", name: "staging" });

    const opened = fromForm({ ...toForm(made, []), environmentPublic: true }, made);
    expect(opened.spec.environment).toEqual({ of: "shop", name: "staging", public: true });
    const closed = fromForm({ ...toForm(opened, []), environmentPublic: false }, opened);
    expect(closed.spec.environment).toEqual({ of: "shop", name: "staging" });
    // An application that isn't one is never made one by it
    expect(fromForm({ ...toForm(shop, []), environmentPublic: true }, shop).spec.environment).toBeUndefined();
  });
});

describe("an environment's name", () => {
  test("is a plain one, as Cirrus judges it", () => {
    for (const good of ["staging", "pr-12", "qa2"]) {
      expect(environmentNameProblem(good)).toBeUndefined();
    }
    for (const bad of ["", "Staging", "-qa", "qa-", "a b", "a.b", "x".repeat(64)]) {
      expect(environmentNameProblem(bad)).toBeDefined();
    }
  });
});

describe("kept in step with Cirrus", () => {
  const cirrus = (file: string) =>
    readFileSync(join(import.meta.dir, "../../../../../operators/cirrus/src", file), "utf8");

  test("the condition and the label", () => {
    expect(cirrus("conditions.rs")).toContain(`pub const SEPARATED: &str = "${SEPARATED_CONDITION}";`);
    expect(cirrus("reconcile/separation.rs")).toContain(`pub const ENVIRONMENT_LABEL: &str = "${ENVIRONMENT_LABEL}";`);
  });

  test("who can open one, by the names Cirrus writes", () => {
    expect(cirrus("conditions.rs")).toContain(`pub const SIGN_IN: &str = "${SIGN_IN_CONDITION}";`);
    const gate = cirrus("reconcile/gate.rs");
    expect(gate).toContain('"Public"');
    expect(gate).toContain('"NoHostnames"');
  });
});
