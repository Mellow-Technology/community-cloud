/**
 * @file
 * Swetrix, and the ClickHouse it brings into the cluster.
 *
 * ClickHouse's operator has nothing for a database or a user, so those
 * are made by a script the application runs as it starts. That puts
 * names and passwords in places nothing else checks: the script, the
 * operator's chart, the ClickHouse and the application each refer to
 * the others' by name, and a mistake in any installs cleanly and then
 * doesn't work. So what they ask of each other is checked here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAllDocuments } from "yaml";

import { getPackage, resolveInstallOrder } from "../cli/commands/packages.ts";
import { readInstallerFile, renderInstallerFile } from "../util/template.ts";
import { loadFixtureConfig, withoutConsole } from "./helpers.ts";

const SWETRIX = getPackage("swetrix")!;
const CLICKHOUSE = getPackage("clickhouse-operator")!;
const REDIS = getPackage("redis-operator")!;

const config = await loadFixtureConfig({ storage: { allocations: { clickhouseGb: 42 } } });

/**
 * Every document in a manifest, rendered as an install would.
 */
function render(path: string): any[] {
  return parseAllDocuments(renderInstallerFile(config, path, { templateNamespace: "cc-office" })).map((document) => {
    assert.deepEqual(document.errors, [], path);
    return document.toJS();
  });
}

const [clickhouse] = render("embed://apps/office/ClickHouse.yaml");
const [provision] = render("embed://apps/office/ClickHouse.provision.yaml");
const [settings] = render("embed://apps/swetrix/Swetrix.config.yaml");
const manifests = render("embed://apps/swetrix/Swetrix.yaml");
const api = manifests.find((each) => each.kind === "Deployment" && each.metadata.name === "swetrix-api");
const [database] = api.spec.template.spec.initContainers;

describe("the shared ClickHouse", () => {
  it("takes its administrator's password from the Secret the package makes", () => {
    const { secretKeyRef } = clickhouse.spec.configuration.users["admin/password"].valueFrom;
    const secret = CLICKHOUSE.secrets!.find((each) => each.name === secretKeyRef.name)!;
    assert.equal(secret.username, "admin");
    assert.equal(secret.namespace, clickhouse.metadata.namespace);
  });

  it("isn't left with the password every copy of the chart has", () => {
    const [values] = render(CLICKHOUSE.valuesFile!);
    assert.equal(values.secret.create, false);

    // The chart has the operator look for a Secret of this name
    assert.ok(CLICKHOUSE.secrets!.some((each) => each.name === values.fullnameOverride && each.namespace === undefined));
    assert.ok(values.watchNamespaces.includes(clickhouse.metadata.namespace));
  });

  it("is the size the configuration says, and outlives its resource", () => {
    const [claim] = clickhouse.spec.templates.volumeClaimTemplates;
    assert.equal(claim.spec.resources.requests.storage, "42Gi");
    assert.equal(claim.reclaimPolicy, "Retain");
  });

  it("is closed to other namespaces, by the label its pods carry", () => {
    const [policy] = render("embed://networking/policies/ClickHouse.policy.yaml");
    assert.equal(policy.spec.endpointSelector.matchLabels["clickhouse.altinity.com/chi"], clickhouse.metadata.name);
  });
});

describe("a database of an application's own", () => {
  /**
   * Run the script against a stand-in clickhouse-client that keeps
   * what it's sent.
   */
  function provisionWith(env: Record<string, string>) {
    const directory = mkdtempSync(join(tmpdir(), "cc-provision-"));
    const sent = join(directory, "sent");
    const client = join(directory, "clickhouse-client");
    writeFileSync(client, `#!/bin/sh\ncase "$*" in *multiquery*) echo "$*" > ${sent}.args; cat > ${sent} ;; esac\n`);
    chmodSync(client, 0o755);
    try {
      const run = spawnSync("/bin/sh", ["-c", provision.data["provision.sh"]], {
        encoding: "utf8",
        env: { PATH: `${directory}:${process.env["PATH"]}`, ...env },
      });
      const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      return { status: run.status, sql: read(sent), args: read(`${sent}.args`), output: run.stdout + run.stderr };
    } finally {
      rmSync(directory, { recursive: true });
    }
  }

  it("is made with a user that's given that database and nothing else", () => {
    const run = provisionWith({ DB_USERNAME: "example", DB_PASSWORD: "a 'quoted' password" });
    assert.equal(run.status, 0, run.output);
    assert.match(run.sql, /CREATE DATABASE IF NOT EXISTS example;/);
    assert.deepEqual(run.sql.match(/GRANT .*/g), ["GRANT ALL ON example.* TO example;"]);
    assert.match(run.sql, /SETTINGS NONE;/);
  });

  it("never has the password in a statement, an argument or the log", () => {
    const run = provisionWith({ DB_USERNAME: "example", DB_PASSWORD: "hunter2" });
    assert.ok(run.sql.includes(createHash("sha256").update("hunter2").digest("hex")));
    assert.ok(![run.sql, run.args, run.output].some((each) => each.includes("hunter2")));
  });

  it("is refused a name that could be more than a name", () => {
    for (const name of ["", "a; DROP DATABASE b", "a-b", "Example"]) {
      const run = provisionWith({ DB_USERNAME: name, DB_PASSWORD: "x" });
      assert.equal(run.status, 1, name);
      assert.equal(run.sql, "");
    }
  });
});

describe("Swetrix", () => {
  it("uses the database its first container makes", () => {
    const user = SWETRIX.secrets!.find((each) => each.name === "swetrix-db")!.username;
    assert.equal(settings.data.CLICKHOUSE_DATABASE, user);

    const service = clickhouse.spec.templates.serviceTemplates[0].generateName;
    assert.equal(settings.data.CLICKHOUSE_HOST, `http://${service}`);
    assert.match(provision.data["provision.sh"], new RegExp(`--host ${service} `));
    assert.equal(api.spec.template.spec.volumes[0].configMap.name, provision.metadata.name);
  });

  it("makes it with the ClickHouse that runs it", () => {
    assert.equal(database.image, clickhouse.spec.templates.podTemplates[0].spec.containers[0].image);
  });

  it("doesn't have what it writes gathered up, or the first sign in can't find its account", () => {
    assert.equal(database.env.find((each: any) => each.name === "DB_SETTINGS").value, "async_insert = 0");
  });

  it("keeps ClickHouse's administrator from the application", () => {
    const read = JSON.stringify(api.spec.template.spec.containers);
    assert.ok(!read.includes('"cc-clickhouse"'));
  });

  it("reads only Secrets something makes", () => {
    const made = [SWETRIX, CLICKHOUSE, REDIS].flatMap((each) => each.secrets!.map((secret) => secret.name));
    const read = [...JSON.stringify(manifests).matchAll(/"secretKeyRef":\{"name":"([^"]+)"/g)].map((each) => each[1]!);
    assert.ok(read.length > 0);
    for (const name of read) {
      assert.ok(made.includes(name), name);
    }
  });

  it("lets nobody in but through Authentik, at the client the blueprint makes", () => {
    assert.equal(settings.data.OIDC_ENABLED, "true");
    assert.equal(settings.data.OIDC_ONLY_AUTH, "true");
    assert.ok(settings.data.OIDC_DISCOVERY_URL.includes(`/application/o/${SWETRIX.authentik!.slug}/`));

    const blueprint = readInstallerFile(SWETRIX.authentik!.blueprint);
    assert.match(blueprint, /https:\/\/%s\/socialised" \.Values\.domain\.analytics/);
  });

  it("believes the header for a visitor's address only from inside", () => {
    const route = render("embed://apps/swetrix/Swetrix.network.yaml").find(
      (each) => each.kind === "HTTPRoute" && each.metadata.name === "swetrix",
    );
    const backend = route.spec.rules.find((rule: any) => rule.backendRefs[0].name === "swetrix-api");
    const removed = backend.filters.find((each: any) => each.type === "RequestHeaderModifier").requestHeaderModifier.remove;
    assert.ok(removed.map((each: string) => each.toLowerCase()).includes(settings.data.CLIENT_IP_HEADER));
  });

  it("waits for the StatefulSet the operator makes, after something that needs it", () => {
    const cluster = clickhouse.spec.configuration.clusters[0].name;
    const statefulSet = `statefulset/chi-${clickhouse.metadata.name}-${cluster}-0-0`;
    const rollout = SWETRIX.rollout!;
    assert.ok(rollout.indexOf("deployment/swetrix-api") < rollout.indexOf(statefulSet));
  });

  it("brings ClickHouse and Redis, ahead of it", async () => {
    const enabled = await loadFixtureConfig({ packages: { swetrix: true } });
    const order = await withoutConsole(() => resolveInstallOrder(enabled).map((each) => each.name));
    for (const needed of ["topolvm", "clickhouse-operator", "redis-operator"]) {
      assert.ok(order.includes(needed) && order.indexOf(needed) < order.indexOf("swetrix"), needed);
    }
  });
});

describe("ClickHouse's metrics", () => {
  it("are scraped from the operator's pod, by the labels its chart gives it", () => {
    const monitor = render("embed://monitoring/Monitoring.monitors.yaml").find(
      (each) => each.kind === "PodMonitor" && each.metadata.name === "clickhouse",
    );
    assert.equal(monitor.metadata.namespace, CLICKHOUSE.namespace);
    assert.deepEqual(monitor.spec.selector.matchLabels, {
      "app.kubernetes.io/name": CLICKHOUSE.chart!.name,
      "app.kubernetes.io/instance": CLICKHOUSE.releaseName ?? CLICKHOUSE.name,
    });
  });
});
