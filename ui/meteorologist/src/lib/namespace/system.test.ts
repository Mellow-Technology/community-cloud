import { describe, expect, test } from "bun:test";

import { isSystemNamespace, SYSTEM_LABEL, tenantNamespaces } from "./system";

const ns = (name: string, labels?: Record<string, string>) => ({ metadata: { name, labels } });

describe("the cluster's own namespaces", () => {
  test("are Kubernetes', the operators' and Community Cloud's infrastructure", () => {
    for (const name of [
      "kube-system",
      "kube-node-lease",
      "default",
      "cnpg-system",
      "rabbitmq-system",
      "cert-manager",
      "cilium-secrets",
      "seaweedfs",
    ]) {
      expect(isSystemNamespace(ns(name))).toBe(true);
    }
    for (const name of ["cc-office", "cc-ai", "team-shop", "systems-team"]) {
      expect(isSystemNamespace(ns(name))).toBe(false);
    }
  });

  test("can be marked either way with a label", () => {
    expect(isSystemNamespace(ns("monitoring", { [SYSTEM_LABEL]: "true" }))).toBe(true);
    expect(isSystemNamespace(ns("default", { [SYSTEM_LABEL]: "false" }))).toBe(false);
  });

  test("are left out of lists, unless one is the one chosen", () => {
    const all = [ns("kube-system"), ns("team-shop"), ns("cert-manager")];
    expect(tenantNamespaces(all).map((each) => each.metadata.name)).toEqual(["team-shop"]);
    expect(tenantNamespaces(all, "cert-manager").map((each) => each.metadata.name)).toEqual([
      "team-shop",
      "cert-manager",
    ]);
  });
});
