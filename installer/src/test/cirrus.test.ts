/**
 * @file
 * Cirrus, as the installer puts it on a cluster.
 *
 * Cirrus's own behaviour is tested in Rust, in operators/cirrus. What
 * can go wrong here is the seam: the services it provisions through
 * not being installed first, the ServiceAccount the Deployment runs as
 * not being the one the ClusterRole is bound to, the webhook address
 * it registers with GitLab not being the one the Gateway routes, or
 * the route exposing more of Cirrus than its webhooks. And, for the
 * ExternalDNS instances its DnsProviders run, that what they're bound
 * to is the ExternalDNS chart's read-only access and nothing more.
 */
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAllDocuments } from "yaml";

import {
  AUTHENTIK_PREFIX,
  CLUSTER_GROUP_PREFIX,
} from "../cli/commands/ClusterSignIn.ts";
import { GATEWAY_API_EXPERIMENTAL } from "../cli/commands/Cilium.ts";
import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { OAUTH2_PROXY_IMAGE } from "../cli/commands/OAuth2Proxy.ts";
import { getPackage, resolveInstallOrder } from "../cli/commands/packages.ts";
import { DNS_NAMESPACE } from "../util/dns.ts";
import { checkConfiguration } from "../runners/preflight.ts";
import { LEAST_BUILD_CACHE_GIB, renderInstallerFile } from "../util/template.ts";
import { configFrom, loadFixtureConfig, withoutConsole } from "./helpers.ts";

const CIRRUS = getPackage("cirrus")!;

/**
 * Every document in some manifests, rendered as an install would.
 *
 * @param paths
 * @returns
 */
async function render(...paths: string[]): Promise<any[]> {
  const config = await loadFixtureConfig();
  return paths.flatMap((path) =>
    parseAllDocuments(
      renderInstallerFile(config, path, {
        templateNamespace: "community-cloud",
      }),
    ).map((document) => {
      assert.deepEqual(document.errors, [], path);
      return document.toJS();
    }),
  );
}

describe("installing Cirrus", () => {
  it("comes after every service it provisions through", async () => {
    const config = await loadFixtureConfig({ packages: { cirrus: true } });
    const order = await withoutConsole(() =>
      resolveInstallOrder(config).map((entry) => entry.name),
    );

    for (const dependency of [
      "cert-manager",
      "cloudnative-pg",
      "seaweedfs",
      "rabbitmq-operator",
    ]) {
      assert.ok(order.includes(dependency), dependency);
      assert.ok(
        order.indexOf(dependency) < order.indexOf("cirrus"),
        dependency,
      );
    }
  });

  it("applies the CRD before the operator that watches it", () => {
    const names = buildPackageCommands(CIRRUS).map((command) => command.name);
    const crd = names.findIndex((name) => name.includes("cirrus-crd"));
    const operator = names.findIndex(
      (name) =>
        name.includes("manifest-after") && name.endsWith("cirrus-cirrus"),
    );

    assert.ok(crd >= 0 && operator >= 0, names.join("\n"));
    assert.ok(crd < operator);
  });

  it("defines WebApplication, with the short name webapp", async () => {
    const [crd] = await render(
      ...CIRRUS.manifests!.before!.filter((path) =>
        path.endsWith("Cirrus.crd.yaml"),
      ),
    );

    assert.equal(crd.kind, "CustomResourceDefinition");
    assert.equal(crd.spec.group, "community-cloud.technology");
    assert.equal(crd.spec.names.kind, "WebApplication");
    assert.deepEqual(crd.spec.names.shortNames, ["webapp"]);
    assert.equal(crd.spec.scope, "Namespaced");
  });

  it("runs as the ServiceAccount its ClusterRole is bound to", async () => {
    const documents = await render(
      "embed://operators/cirrus/Cirrus.rbac.yaml",
      "embed://operators/cirrus/Cirrus.yaml",
    );
    const deployment = documents.find((each) => each.kind === "Deployment");
    const binding = documents.find(
      (each) => each.kind === "ClusterRoleBinding",
    );

    assert.equal(deployment.metadata.namespace, "community-cloud");
    assert.deepEqual(binding.subjects, [
      {
        kind: "ServiceAccount",
        name: deployment.spec.template.spec.serviceAccountName,
        namespace: "community-cloud",
      },
    ]);
    assert.match(
      deployment.spec.template.spec.containers[0].image,
      /^ghcr\.io\/mellow-technology\/cirrus:\d+\.\d+\.\d+$/,
    );
  });

  it("lets in who each of Cirrus's ports is for, and nobody else", async () => {
    const documents = await render(
      "embed://operators/cirrus/Cirrus.yaml",
      "embed://operators/cirrus/Cirrus.network.yaml",
    );
    const deployment = documents.find((each) => each.kind === "Deployment");
    const policy = documents.find(
      (each) =>
        each.kind === "CiliumNetworkPolicy" && each.metadata.name === "cirrus",
    );

    assert.equal(policy.metadata.namespace, deployment.metadata.namespace);
    assert.deepEqual(
      policy.spec.endpointSelector.matchLabels,
      deployment.spec.selector.matchLabels,
    );

    // Who reaches each port, as the rules that name it say
    const reaching = new Map<string, string[]>();
    for (const rule of policy.spec.ingress) {
      const from = [
        ...(rule.fromEntities ?? []),
        ...(rule.fromEndpoints ?? []).map(
          (each: any) =>
            `${each.matchLabels["k8s:io.kubernetes.pod.namespace"]}/${
              each.matchLabels["app.kubernetes.io/name"] ?? each.matchLabels.app
            }`,
        ),
      ];
      const ports = (rule.toPorts ?? []).flatMap((each: any) =>
        each.ports.map((port: any) => port.port),
      );
      for (const port of ports.length > 0 ? ports : ["any"]) {
        reaching.set(port, [...(reaching.get(port) ?? []), ...from].sort());
      }
    }
    assert.deepEqual(Object.fromEntries(reaching), {
      "8080": ["cc-office/forgejo", "ingress"],
      "9443": ["kube-apiserver", "remote-node"],
      "9090": ["community-cloud/prometheus"],
      // The kubelet's probes
      any: ["host"],
    });

    // A port Cirrus listens on with no rule would be closed to everyone
    const listening = deployment.spec.template.spec.containers[0].ports.map(
      (each: any) => String(each.containerPort),
    );
    assert.deepEqual(
      listening.sort(),
      [...reaching.keys()].filter((each) => each !== "any").sort(),
    );

    // What Cirrus connects to is held in its own code (outbound.rs)
    assert.equal(policy.spec.egress, undefined);
    assert.equal(policy.spec.egressDeny, undefined);
  });

  it("has a policy of its own for each pod that opts out of its namespace's", async () => {
    // network.community-cloud.technology/policy: own leaves a pod out
    // of a policy for the whole namespace (isolation.rs), so one with
    // no policy of its own would be open to the cluster
    const documents = await render(
      "embed://operators/cirrus/Cirrus.yaml",
      "embed://operators/cirrus/Mailer.yaml",
      "embed://operators/cirrus/Cirrus.network.yaml",
    );
    const opted = documents.filter(
      (each) =>
        each.kind === "Deployment" &&
        each.spec.template.metadata.labels[
          "network.community-cloud.technology/policy"
        ] === "own",
    );

    assert.deepEqual(opted.map((each) => each.metadata.name).sort(), [
      "cirrus",
      "cirrus-mailer",
    ]);
    for (const deployment of opted) {
      const policies = documents.filter(
        (each) =>
          each.kind === "CiliumNetworkPolicy" &&
          each.metadata.namespace === deployment.metadata.namespace &&
          JSON.stringify(each.spec.endpointSelector.matchLabels) ===
            JSON.stringify(deployment.spec.selector.matchLabels),
      );
      assert.equal(policies.length, 1, deployment.metadata.name);
      assert.ok(policies[0].spec.ingress.length > 0, deployment.metadata.name);
    }
  });

  it("lets Forgejo in under the labels its pods carry", async () => {
    const [forgejo, network] = await Promise.all([
      render("embed://apps/forgejo/Forgejo.yaml"),
      render("embed://operators/cirrus/Cirrus.network.yaml"),
    ]);
    const deployment = forgejo.find((each) => each.kind === "Deployment");
    const policy = network.find((each) => each.kind === "CiliumNetworkPolicy");
    const from = policy.spec.ingress
      .flatMap((rule: any) => rule.fromEndpoints ?? [])
      .find((each: any) => each.matchLabels.app !== undefined);

    assert.equal(
      from.matchLabels["k8s:io.kubernetes.pod.namespace"],
      deployment.metadata.namespace,
    );
    assert.equal(
      from.matchLabels.app,
      deployment.spec.template.metadata.labels.app,
    );
  });

  it("registers webhooks on the hostname the Gateway routes to it, and routes nothing else", async () => {
    const documents = await render(
      "embed://operators/cirrus/Cirrus.yaml",
      "embed://operators/cirrus/Cirrus.network.yaml",
    );
    const container = documents.find((each) => each.kind === "Deployment").spec
      .template.spec.containers[0];
    const baseUrl = container.env.find(
      (each: any) => each.name === "CIRRUS_WEBHOOK_BASE_URL",
    ).value;
    const route = documents.find(
      (each) => each.kind === "HTTPRoute" && each.metadata.name === "cirrus",
    );

    assert.equal(baseUrl, "https://cirrus.example.test");
    assert.deepEqual(route.spec.hostnames, ["cirrus.example.test"]);
    assert.deepEqual(
      route.spec.rules.flatMap((rule: any) =>
        rule.matches.map((match: any) => match.path.value),
      ),
      ["/hooks/"],
    );
  });

  it("defines DnsProvider, for the whole cluster rather than a namespace", async () => {
    const crds = await render(
      ...CIRRUS.manifests!.before!.filter((path) =>
        path.endsWith("Cirrus.crd.yaml"),
      ),
    );
    const crd = crds.find((each) => each.spec.names.kind === "DnsProvider");

    assert.equal(crd.spec.group, "community-cloud.technology");
    assert.deepEqual(crd.spec.names.shortNames, ["dnsp"]);
    // Which namespace may write which domain is the cluster's decision
    assert.equal(crd.spec.scope, "Cluster");
  });
});

describe("Domain", () => {
  it("is namespaced, with a status only its subresource can write", async () => {
    const crds = await render(
      ...CIRRUS.manifests!.before!.filter((path) =>
        path.endsWith("Cirrus.crd.yaml"),
      ),
    );
    const crd = crds.find((each) => each.spec.names.kind === "Domain");

    assert.equal(crd.spec.group, "community-cloud.technology");
    assert.equal(crd.spec.scope, "Namespaced");
    // Without the subresource, anyone who can write a Domain could
    // write "verified" along with it
    assert.deepEqual(crd.spec.versions[0].subresources, { status: {} });
  });
});

describe("Organization", () => {
  it("is for the whole cluster, as its plans are, with a status only its subresource can write", async () => {
    const crds = await render(
      ...CIRRUS.manifests!.before!.filter((path) =>
        path.endsWith("Cirrus.crd.yaml"),
      ),
    );
    const named = (kind: string) =>
      crds.find((each) => each.spec.names.kind === kind);

    assert.equal(named("Organization").spec.scope, "Cluster");
    assert.equal(named("OrganizationPlan").spec.scope, "Cluster");
    // The limits in force are read back from it
    assert.deepEqual(named("Organization").spec.versions[0].subresources, {
      status: {},
    });
  });

  it("is out of reach of every role a tenant is given", async () => {
    const roles = await render("embed://operators/cirrus/Cirrus.rbac.yaml");
    const reaching = roles
      .filter((each) => each.kind === "ClusterRole")
      .filter((role) =>
        role.rules.some((rule: any) =>
          rule.resources.some((resource: string) =>
            /^(organizations|organizationplans|resourcequotas|limitranges|namespaces$)/.test(resource),
          ) && rule.verbs.some((verb: string) => !["get", "list", "watch"].includes(verb)),
        ),
      )
      .map((role) => role.metadata.name);
    assert.deepEqual(reaching, ["cirrus"]);
  });

  it("can have its namespaces made, limited and opened by Cirrus, and never deleted", async () => {
    const roles = await render("embed://operators/cirrus/Cirrus.rbac.yaml");
    const cirrus = roles.find(
      (each) => each.kind === "ClusterRole" && each.metadata.name === "cirrus",
    );
    const over = (resource: string): string[] =>
      cirrus.rules
        .filter((rule: any) => rule.resources.includes(resource))
        .flatMap((rule: any) => rule.verbs);

    // Patch is for its finalizer. It never makes or deletes one
    assert.deepEqual(over("organizations"), ["get", "list", "watch", "patch"]);
    for (const resource of ["namespaces", "resourcequotas", "limitranges"]) {
      // Server-side apply needs create and patch
      for (const verb of ["list", "watch", "create", "patch"]) {
        assert.ok(over(resource).includes(verb), `${verb} ${resource}`);
      }
      assert.ok(!over(resource).includes("delete"), resource);
    }
  });

  it("lets its people in by the names the API server gives Authentik's groups", () => {
    // Cirrus writes the RoleBindings, and the installer tells the API
    // server what to call a group and which to let in
    const source = readFileSync(
      new URL(
        "../../../operators/cirrus/src/organizations/objects.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const constant = (name: string) =>
      source.match(new RegExp(`const ${name}: &str = "([^"]*)"`))?.[1];

    assert.equal(constant("GROUP_PREFIX"), AUTHENTIK_PREFIX);
    assert.ok(constant("GROUP_START")?.startsWith(CLUSTER_GROUP_PREFIX));
  });

  describe("agents", () => {
    const source = readFileSync(
      new URL(
        "../../../operators/cirrus/src/organizations/agents.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const constant = (name: string) =>
      source.match(new RegExp(`const ${name}: &str = "([^"]*)"`))?.[1];
    const roles = () => render("embed://operators/cirrus/Cirrus.rbac.yaml");
    const find = (all: any[], name: string | undefined) =>
      all.find(
        (each) => each.kind === "ClusterRole" && each.metadata.name === name,
      );
    const aggregated = (role: any) =>
      Object.keys(role.metadata.labels).some((label) =>
        label.startsWith("rbac.authorization.k8s.io/aggregate-to-"),
      );

    it("are a namespaced resource whose status only its subresource can write", async () => {
      const crds = await render(
        ...CIRRUS.manifests!.before!.filter((path) =>
          path.endsWith("Cirrus.crd.yaml"),
        ),
      );
      const agent = crds.find(
        (each) => each.spec.names.kind === "OrganizationAgent",
      );
      assert.equal(agent.spec.scope, "Namespaced");
      // Meteorologist takes where a token works from the status. With
      // the subresource, a write to the agent itself can't change it
      assert.deepEqual(agent.spec.versions[0].subresources, { status: {} });
    });

    it("are bound by Cirrus to the applications role, which it may bind and doesn't hold", async () => {
      const all = await roles();
      const access = constant("AGENT_ROLE");
      assert.equal(access, "cirrus-webapplications-edit");
      assert.ok(find(all, access));
      assert.ok(
        find(all, "cirrus").rules.some(
          (rule: any) =>
            rule.verbs.includes("bind") &&
            rule.resourceNames?.includes(access),
        ),
      );
    });

    it("read their own status at home, and nothing else", async () => {
      const all = await roles();
      const scope = find(all, constant("SCOPE_ROLE"));
      assert.deepEqual(scope.rules, [
        {
          apiGroups: ["community-cloud.technology"],
          resources: ["organizationagents"],
          verbs: ["get"],
        },
      ]);
      assert.ok(!aggregated(scope));
    });

    it("are looked after by owners, who can't write a status, a ServiceAccount or a binding", async () => {
      const all = await roles();
      const owner = find(all, constant("OWNER_ROLE"));
      const granted = Object.fromEntries(
        owner.rules.flatMap((rule: any) =>
          rule.resources.map((resource: string) => [
            resource,
            { verbs: rule.verbs.toSorted(), names: rule.resourceNames },
          ]),
        ),
      );
      assert.deepEqual(granted, {
        organizationagents: {
          verbs: ["create", "delete", "get", "list", "patch", "update", "watch"],
          names: undefined,
        },
        "serviceaccounts/token": { verbs: ["create"], names: undefined },
        configmaps: { verbs: ["get"], names: [constant("SCOPE_NAME")] },
      });
      // Having a namespace doesn't make someone an owner
      assert.ok(!aggregated(owner));
      assert.ok(
        find(all, "cirrus").rules.some(
          (rule: any) =>
            rule.verbs.includes("bind") &&
            rule.resourceNames?.includes(owner.metadata.name),
        ),
      );
    });

    it("are out of reach of every role people are given with a namespace", async () => {
      const reaching = (await roles())
        .filter((each) => each.kind === "ClusterRole")
        .filter((role) =>
          role.rules.some((rule: any) =>
            rule.resources.some(
              (resource: string) =>
                resource.startsWith("organizationagents") ||
                resource === "serviceaccounts/token",
            ),
          ),
        )
        .map((role) => [role.metadata.name, aggregated(role)]);
      assert.deepEqual(reaching, [
        ["cirrus", false],
        ["cirrus-organization-agent", false],
        ["cirrus-organization-owner", false],
      ]);
    });

    it("cost Cirrus no more than reading them, writing their status, and the two bindings", async () => {
      const cirrus = find(await roles(), "cirrus");
      const over = (resource: string): string[] =>
        cirrus.rules
          .filter(
            (rule: any) =>
              rule.resources.includes(resource) && !rule.resourceNames,
          )
          .flatMap((rule: any) => rule.verbs);

      // Its owners make them; Cirrus never does
      assert.deepEqual(over("organizationagents"), ["get", "list", "watch"]);
      assert.deepEqual(over("organizationagents/status"), [
        "get",
        "patch",
        "update",
      ]);
      // A token for an agent is an owner's to ask for
      assert.deepEqual(over("serviceaccounts/token"), []);
      // Roles are never written, only bound: it holds no "escalate"
      assert.deepEqual(over("roles"), []);
      assert.ok(
        !cirrus.rules.some((rule: any) => rule.verbs.includes("escalate")),
      );
      // What it binds without being told it may is no more than it has
      assert.ok(over("organizationagents").includes("get"));
      for (const resource of ["serviceaccounts", "rolebindings"]) {
        for (const verb of ["list", "watch", "create", "patch", "delete"]) {
          assert.ok(over(resource).includes(verb), `${verb} ${resource}`);
        }
      }
    });
  });

  const admission = async () => {
    const documents = await render(
      "embed://operators/cirrus/Cirrus.yaml",
      "embed://operators/cirrus/Cirrus.rbac.yaml",
    );
    const configuration = documents.find(
      (each) => each.kind === "ValidatingWebhookConfiguration",
    );
    return { documents, configuration, webhook: configuration.webhooks[0] };
  };

  it("never has a pod wait long for Cirrus, or fail without it", async () => {
    const { configuration, webhook } = await admission();

    assert.equal(configuration.webhooks.length, 1);
    assert.equal(webhook.failurePolicy, "Ignore");
    assert.equal(webhook.timeoutSeconds, 1);
    // Asked only about quotas an organization's namespaces share, and
    // only when the API server is about to let something in
    assert.deepEqual(webhook.objectSelector, {
      matchLabels: { "community-cloud.technology/pooled": "true" },
    });
    assert.equal(webhook.matchConditions.length, 1);
    assert.deepEqual(
      webhook.rules.map((rule: any) => [rule.operations, rule.resources]),
      [[["UPDATE"], ["resourcequotas/status"]]],
    );
  });

  it("has the webhook where Cirrus looks for it and serves it", async () => {
    const { documents, configuration, webhook } = await admission();
    const read = (file: string) =>
      readFileSync(
        new URL(
          `../../../operators/cirrus/src/organizations/${file}`,
          import.meta.url,
        ),
        "utf8",
      );
    const source = read("admission.rs");
    assert.ok(source.includes(`CONFIGURATION: &str = "${configuration.metadata.name}"`));
    assert.ok(source.includes(`WEBHOOK: &str = "${webhook.name}"`));
    assert.ok(
      read("mod.rs").includes(
        `POOLED_LABEL: &str = "${Object.keys(webhook.objectSelector.matchLabels)[0]}"`,
      ),
    );

    const { name, namespace, port } = webhook.clientConfig.service;
    assert.ok(source.includes(`SERVICE_HOST: &str = "${name}.${namespace}.svc"`));
    const service = documents.find(
      (each) => each.kind === "Service" && each.metadata.name === name,
    );
    const target = service.spec.ports.find((each: any) => each.port === port)?.targetPort;
    const container = documents.find((each) => each.kind === "Deployment").spec
      .template.spec.containers[0];
    assert.equal(
      container.ports.find((each: any) => each.name === target)?.containerPort,
      9443,
    );

    // Cirrus writes these when it starts. Here, applying the manifest
    // again would put them back to whatever it said
    assert.equal(webhook.clientConfig.caBundle, undefined);
    assert.equal(webhook.clientConfig.service.path, undefined);
  });

  it("lets Cirrus change that webhook and no other", async () => {
    const { documents, configuration } = await admission();
    const rules = documents
      .filter((each) => each.kind === "ClusterRole")
      .flatMap((role) => role.rules)
      .filter((rule: any) =>
        rule.apiGroups.includes("admissionregistration.k8s.io"),
      );
    assert.deepEqual(rules, [
      {
        apiGroups: ["admissionregistration.k8s.io"],
        resources: ["validatingwebhookconfigurations"],
        resourceNames: [configuration.metadata.name],
        verbs: ["get", "patch"],
      },
    ]);
  });
});

describe("whether hostnames have to be under a namespace's domains", () => {
  const ownership = async (values: Record<string, unknown> = {}) => {
    const base = await loadFixtureConfig();
    const config = await loadFixtureConfig({
      values: { ...base.getConfig().values, ...values },
    });
    const deployment = parseAllDocuments(
      renderInstallerFile(config, "embed://operators/cirrus/Cirrus.yaml", {
        templateNamespace: "community-cloud",
      }),
    )
      .map((document) => document.toJS() as any)
      .find((each) => each?.kind === "Deployment");
    return deployment.spec.template.spec.containers[0].env.find(
      (each: any) => each.name === "CIRRUS_HOSTNAME_OWNERSHIP",
    ).value;
  };

  it("lets an application send Cirrus to no private address unless the configuration names some", async () => {
    const allowed = async (values: Record<string, unknown> = {}) => {
      const base = await loadFixtureConfig();
      const config = await loadFixtureConfig({ values: { ...base.getConfig().values, ...values } });
      const deployment = parseAllDocuments(
        renderInstallerFile(config, "embed://operators/cirrus/Cirrus.yaml", { templateNamespace: "community-cloud" }),
      )
        .map((document) => document.toJS() as any)
        .find((each) => each?.kind === "Deployment");
      return deployment.spec.template.spec.containers[0].env.find(
        (each: any) => each.name === "CIRRUS_OUTBOUND_ALLOW",
      )?.value;
    };

    assert.equal(await allowed({ cirrusOutboundAllow: undefined }), undefined);
    assert.equal(await allowed({ cirrusOutboundAllow: "gitlab.lan, 10.20.0.0/16" }), "gitlab.lan, 10.20.0.0/16");
  });

  it("is reported unless the configuration says to enforce it", async () => {
    assert.equal(await ownership(), "report");
    assert.equal(await ownership({ hostnameOwnership: "enforce" }), "enforce");
  });

  it("has to be a value Cirrus knows, since it takes anything else as report", async () => {
    const base = await loadFixtureConfig();
    const raw = {
      ...base.getConfig(),
      values: { ...base.getConfig().values, hostnameOwnership: "enforced" },
    };
    const problems = checkConfiguration(configFrom(raw)).map(
      (problem) => problem.what,
    );
    assert.ok(
      problems.some((problem) => problem.includes("hostnameOwnership")),
      problems.join("\n"),
    );
  });

  it("gives a build the disk the configuration says, and Cirrus's own figure when it says nothing", async () => {
    const cache = async (values: Record<string, unknown> = {}) => {
      const base = await loadFixtureConfig();
      const config = await loadFixtureConfig({ values: { ...base.getConfig().values, ...values } });
      const deployment = parseAllDocuments(
        renderInstallerFile(config, "embed://operators/cirrus/Cirrus.yaml", { templateNamespace: "community-cloud" }),
      )
        .map((document) => document.toJS() as any)
        .find((each) => each?.kind === "Deployment");
      return deployment.spec.template.spec.containers[0].env.find(
        (each: any) => each.name === "CIRRUS_BUILD_CACHE_GIB",
      )?.value;
    };

    assert.equal(await cache({ buildCacheGib: undefined }), undefined);
    assert.equal(await cache({ buildCacheGib: 60 }), "60");
  });

  it("has to be a whole number of GiB Cirrus will take, since it ignores anything else", async () => {
    const base = await loadFixtureConfig();
    const problems = (buildCacheGib: unknown) =>
      checkConfiguration(
        configFrom({ ...base.getConfig(), values: { ...base.getConfig().values, buildCacheGib } }),
      )
        .map((problem) => problem.what)
        .filter((problem) => problem.includes("buildCacheGib"));

    assert.deepEqual(problems(undefined), []);
    assert.deepEqual(problems(60), []);
    for (const wrong of ["60Gi", 5, 12.5, "60"]) {
      assert.equal(problems(wrong).length, 1, JSON.stringify(wrong));
    }
  });

  it("refuses the same figures as too small that Cirrus would ignore", () => {
    const builder = readFileSync(
      new URL("../../../operators/cirrus/src/forge/builder.rs", import.meta.url),
      "utf8",
    );
    const least = /pub const LEAST_CACHE_GIB: u32 = (\d+);/.exec(builder);
    assert.ok(least, "Cirrus no longer says the least a build's disk may be");
    assert.equal(Number(least[1]), LEAST_BUILD_CACHE_GIB);
  });
});

describe("ServiceOffering", () => {
  it("is namespaced, since an offering belongs to the namespace its Service is in", async () => {
    const crds = await render(
      ...CIRRUS.manifests!.before!.filter((path) =>
        path.endsWith("Cirrus.crd.yaml"),
      ),
    );
    const crd = crds.find((each) => each.spec.names.kind === "ServiceOffering");

    assert.equal(crd.spec.group, "community-cloud.technology");
    assert.deepEqual(crd.spec.names.shortNames, ["offering"]);
    assert.equal(crd.spec.scope, "Namespaced");
  });
});

describe("the ExternalDNS instances Cirrus runs", () => {
  const rbac = () => render("embed://operators/cirrus/Cirrus.rbac.yaml");

  it("lets Kubernetes's own roles deploy WebApplications and offer services, so a RoleBinding is all a team needs", async () => {
    const role = (await rbac()).find(
      (each) => each.metadata.name === "cirrus-webapplications-edit",
    );
    assert.equal(
      role.metadata.labels["rbac.authorization.k8s.io/aggregate-to-edit"],
      "true",
    );
    assert.equal(
      role.metadata.labels["rbac.authorization.k8s.io/aggregate-to-admin"],
      "true",
    );
    assert.equal(
      role.metadata.labels["rbac.authorization.k8s.io/aggregate-to-view"],
      undefined,
    );
    assert.deepEqual(
      role.rules.flatMap((rule: any) => rule.resources),
      ["webapplications", "serviceofferings", "domains", "configmaps"],
    );
  });

  it("lets Cirrus write an application's events through the API it uses, and no more than write them", async () => {
    const cirrus = (await rbac()).find((each) => each.kind === "ClusterRole" && each.metadata.name === "cirrus");
    const rules = cirrus.rules.filter((rule: any) => rule.resources.includes("events"));

    assert.equal(rules.length, 1);
    // events.rs creates them as events.k8s.io/v1
    assert.ok(rules[0].apiGroups.includes("events.k8s.io"));
    assert.deepEqual(rules[0].verbs.toSorted(), ["create", "patch"]);
    const source = readFileSync(new URL("../../../operators/cirrus/src/reconcile/events.rs", import.meta.url), "utf8");
    assert.match(source, /use k8s_openapi::api::events::v1::Event;/);
  });

  it("lets a team say a domain is theirs, and only Cirrus say that it is", async () => {
    const roles = await rbac();
    // A Domain's status is where "verified" lives, and that's what
    // gives a namespace a domain. No role a team is bound to may
    // write it, or a team could give itself anyone's.
    for (const role of roles.filter((each) =>
      Object.keys(each.metadata.labels ?? {}).some((label) =>
        label.startsWith("rbac.authorization.k8s.io/aggregate-to-"),
      ),
    )) {
      for (const rule of role.rules) {
        assert.ok(
          !rule.resources.some((resource: string) => resource.endsWith("/status")),
          `${role.metadata.name} may write ${rule.resources}`,
        );
      }
    }

    const cirrus = roles.find(
      (each) => each.kind === "ClusterRole" && each.metadata.name === "cirrus",
    );
    const over = (resource: string) =>
      cirrus.rules.find((rule: any) => rule.resources.includes(resource))?.verbs;
    assert.deepEqual(over("domains/status"), ["get", "patch", "update"]);
    // And Cirrus never makes or changes one itself
    assert.deepEqual(over("domains"), ["get", "list", "watch"]);
  });

  it("lets the roles read Cirrus's capabilities report, and no other ConfigMap", async () => {
    for (const name of [
      "cirrus-webapplications-edit",
      "cirrus-webapplications-view",
    ]) {
      const role = (await rbac()).find((each) => each.metadata.name === name);
      const configMaps = role.rules.filter((rule: any) =>
        rule.resources.includes("configmaps"),
      );
      assert.deepEqual(configMaps, [
        {
          apiGroups: [""],
          resources: ["configmaps"],
          resourceNames: ["cirrus-capabilities"],
          verbs: ["get"],
        },
      ]);
    }
  });

  it("only lets the view role read", async () => {
    const role = (await rbac()).find(
      (each) => each.metadata.name === "cirrus-webapplications-view",
    );
    assert.equal(
      role.metadata.labels["rbac.authorization.k8s.io/aggregate-to-view"],
      "true",
    );
    for (const rule of role.rules) {
      // The capabilities report is one object, so get alone
      assert.deepEqual(
        rule.verbs,
        rule.resourceNames ? ["get"] : ["get", "list", "watch"],
      );
    }
  });

  it("run beside the installer's own, in a namespace nobody's applications are in", async () => {
    const namespace = (await rbac()).find((each) => each.kind === "Namespace");
    assert.equal(namespace.metadata.name, DNS_NAMESPACE);
  });

  // The chart's ClusterRole, with the Gateway route source and
  // ListenerSets switched on as buildExternalDnsValues does
  it("may read routes, ListenerSets, Gateways and namespaces, and change nothing", async () => {
    const role = (await rbac()).find(
      (each) =>
        each.kind === "ClusterRole" &&
        each.metadata.name === "cirrus-external-dns",
    );
    const granted = role.rules.flatMap((rule: any) =>
      rule.apiGroups.flatMap((group: string) =>
        rule.resources.map((resource: string) => `${group}/${resource}`),
      ),
    );

    assert.deepEqual(granted.toSorted(), [
      "/namespaces",
      "gateway.networking.k8s.io/gateways",
      "gateway.networking.k8s.io/httproutes",
      "gateway.networking.k8s.io/listenersets",
    ]);
    for (const rule of role.rules) {
      assert.deepEqual(rule.verbs.toSorted(), ["get", "list", "watch"]);
    }
  });

  it("are bound by Cirrus to that role and no other", async () => {
    const role = (await rbac()).find(
      (each) => each.kind === "ClusterRole" && each.metadata.name === "cirrus",
    );
    const binding = role.rules.filter(
      (rule: any) =>
        rule.verbs.includes("bind") || rule.verbs.includes("escalate"),
    );

    assert.deepEqual(binding, [
      {
        apiGroups: ["rbac.authorization.k8s.io"],
        resources: ["clusterroles"],
        resourceNames: ["cirrus-external-dns"],
        verbs: ["bind"],
      },
      {
        apiGroups: ["rbac.authorization.k8s.io"],
        resources: ["clusterroles"],
        resourceNames: ["cirrus-gitlab-runner"],
        verbs: ["bind"],
      },
      // For an Organization's people. Never "admin", with which a
      // tenant could let others in themselves
      {
        apiGroups: ["rbac.authorization.k8s.io"],
        resources: ["clusterroles"],
        resourceNames: ["edit", "view"],
        verbs: ["bind"],
      },
      // For an Organization's agents: what a namespace's own agent
      // has, and what lets its owners look after them
      {
        apiGroups: ["rbac.authorization.k8s.io"],
        resources: ["clusterroles"],
        resourceNames: [
          "cirrus-webapplications-edit",
          "cirrus-organization-owner",
        ],
        verbs: ["bind"],
      },
    ]);
    assert.ok(
      !role.rules.some(
        (rule: any) =>
          rule.resources.includes("clusterroles") &&
          rule.verbs.includes("create"),
      ),
    );
  });

  // What GitLab Runner's Kubernetes executor needs for a job's pod,
  // which Cirrus binds in a namespace's builds namespace alone
  it("lets a namespace's GitLab runner run jobs in pods, and nothing wider", async () => {
    const role = (await rbac()).find(
      (each) =>
        each.kind === "ClusterRole" &&
        each.metadata.name === "cirrus-gitlab-runner",
    );
    const granted = Object.fromEntries(
      role.rules.flatMap((rule: any) =>
        rule.resources.map((resource: string) => [
          resource,
          rule.verbs.toSorted(),
        ]),
      ),
    );

    assert.deepEqual(granted, {
      pods: ["create", "delete", "get", "list", "watch"],
      "pods/attach": ["create", "delete", "get", "patch"],
      "pods/exec": ["create", "delete", "get", "patch"],
      "pods/log": ["get", "list"],
      secrets: ["create", "delete", "get", "update"],
      serviceaccounts: ["get"],
      services: ["create", "get"],
      events: ["list", "watch"],
    });
    for (const rule of role.rules) {
      assert.deepEqual(rule.apiGroups, [""]);
    }
    // Bound a namespace at a time, by Cirrus, never across the cluster
    assert.ok(
      !(await rbac()).some(
        (each) =>
          each.kind === "ClusterRoleBinding" &&
          each.roleRef.name === "cirrus-gitlab-runner",
      ),
    );
  });

  it("tell applications where browsers reach S3 when the cluster serves it outside, and not otherwise", async () => {
    const deployment = async (storage: string | undefined) => {
      const config = await loadFixtureConfig();
      const values = config.getConfig().values;
      values.domain = { ...values.domain, storage };
      if (storage === undefined) delete values.domain.storage;
      const documents = parseAllDocuments(
        renderInstallerFile(config, "embed://operators/cirrus/Cirrus.yaml", {
          templateNamespace: "community-cloud",
        }),
      ).map((document) => {
        assert.deepEqual(document.errors, []);
        return document.toJS();
      });
      return documents.find((each) => each.kind === "Deployment").spec.template
        .spec.containers[0].env;
    };

    const served = await deployment("storage.example.org");
    assert.equal(
      served.find((each: any) => each.name === "CIRRUS_S3_PUBLIC_ENDPOINT")
        ?.value,
      "https://storage.example.org",
    );
    const inside = await deployment(undefined);
    assert.equal(
      inside.find((each: any) => each.name === "CIRRUS_S3_PUBLIC_ENDPOINT"),
      undefined,
    );
    // Optional: a cluster without it still installs Cirrus
    assert.ok(!CIRRUS.values!.includes("domain.storage"));
  });

  it("keep their records apart from another cluster's by the main domain", async () => {
    const config = await loadFixtureConfig();
    const container = (
      await render("embed://operators/cirrus/Cirrus.yaml")
    ).find((each) => each.kind === "Deployment").spec.template.spec
      .containers[0];
    const domain = container.env.find(
      (each: any) => each.name === "CIRRUS_CLUSTER_DOMAIN",
    ).value;

    assert.equal(domain, config.getConfig().values.domain.main);
    assert.ok(CIRRUS.values!.includes("domain.main"));
  });
});

describe("the sign-in Cirrus puts in front of environments", () => {
  const gate = readFileSync(
    new URL("../../../operators/cirrus/src/reconcile/gate.rs", import.meta.url),
    "utf8",
  );

  it("may let a namespace's routes name its proxy", async () => {
    const role = (await render("embed://operators/cirrus/Cirrus.rbac.yaml")).find(
      (each) => each.kind === "ClusterRole" && each.metadata.name === "cirrus",
    );
    const rule = role.rules.find((each: any) => each.resources.includes("referencegrants"));

    assert.deepEqual(rule.apiGroups, ["gateway.networking.k8s.io"]);
    assert.ok(rule.verbs.includes("create") && rule.verbs.includes("delete"));
  });

  it("runs the oauth2-proxy the installer's own gates run", () => {
    assert.equal(gate.match(/pub const DEFAULT_IMAGE: &str = "([^"]+)"/)?.[1], OAUTH2_PROXY_IMAGE);
  });

  it("asks through a filter the installed HTTPRoute has", () => {
    // Cirrus refuses to write the route without it, so an environment
    // would never be served
    assert.match(gate, /"type": "ExternalAuth"/);
    assert.ok(GATEWAY_API_EXPERIMENTAL.includes("httproutes"));
  });
});

