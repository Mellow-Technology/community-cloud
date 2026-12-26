/**
 * @file
 * Prometheus, Alertmanager and Grafana.
 *
 * Most of what can go wrong here doesn't fail anything. A Grafana whose
 * client disagrees with Authentik is a sign in that goes nowhere; an
 * Alertmanager with a password in its configuration works perfectly;
 * a monitor pointed at the wrong port is a graph with nothing on it.
 * And the templates here sit next to two other kinds of template,
 * Prometheus's and Grafana's, in the same double braces. So those are
 * what's checked: that the pieces agree with each other, and that what
 * stays private stays out of what's rendered.
 *
 * The other thing that fails nothing is Grafana being allowed to read
 * too much. The chart's defaults let it read every Secret in the
 * cluster, and everything works the same with that as without, so
 * what it's given is held here to ConfigMaps in a short list of
 * namespaces.
 */
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAllDocuments } from "yaml";

import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { CLUSTER_NAMESPACE, getPackage, packageCatalogue, resolveInstallOrder } from "../cli/commands/packages.ts";
import { renderInstallerFile } from "../util/template.ts";
import type CloudConfig from "../util/CloudConfig.ts";
import { configFrom, loadFixtureConfig } from "./helpers.ts";

const MONITORING = getPackage("monitoring")!;

const MAIL_PASSWORD = "not-a-real-monitoring-password";

/**
 * The fixture, with mail for the namespace monitoring is in.
 */
async function withMail(): Promise<CloudConfig> {
  const raw = (await loadFixtureConfig({ packages: { monitoring: true } })).getConfig();
  return configFrom({
    ...raw,
    smtp: {
      ...raw.smtp,
      namespaces: {
        ...raw.smtp.namespaces,
        [CLUSTER_NAMESPACE]: { username: "fixture-alerts", password: MAIL_PASSWORD },
      },
    },
  });
}

/**
 * Every document in a manifest, rendered as an install would.
 */
function render(config: CloudConfig, path: string): any[] {
  return parseAllDocuments(renderInstallerFile(config, path, { templateNamespace: CLUSTER_NAMESPACE })).map(
    (document) => {
      assert.deepEqual(document.errors, [], path);
      return document.toJS();
    },
  );
}

describe("installing monitoring", () => {
  const names = buildPackageCommands(MONITORING).map((command) => command.name);
  const position = (prefix: string) => names.findIndex((each) => each.startsWith(prefix));

  it("is pinned, since Helm won't upgrade the chart's CRDs", () => {
    assert.match(MONITORING.version!, /^\d+\.\d+\.\d+$/);
  });

  it("runs the cluster, so it's in community-cloud", () => {
    assert.equal(MONITORING.namespace, CLUSTER_NAMESPACE);
  });

  it("doesn't depend on Postgres", async () => {
    const config = await loadFixtureConfig({ packages: { monitoring: true } });
    const order = resolveInstallOrder(config, true).map((each) => each.name);
    assert.ok(!order.includes("cloudnative-pg"), order.join(", "));
  });

  it("goes after what it watches when they're installed together", async () => {
    const config = await loadFixtureConfig({
      packages: { monitoring: true, "cloudnative-pg": true, "cert-manager": true },
    });
    const order = resolveInstallOrder(config, true).map((each) => each.name);
    assert.ok(order.indexOf("cloudnative-pg") < order.indexOf("monitoring"));
    assert.ok(order.indexOf("cert-manager") < order.indexOf("monitoring"));
  });

  it("makes Grafana's credentials ahead of the chart that reads them", () => {
    const chart = position("helm-install-monitoring");
    assert.ok(position("create-secret-community-cloud-grafana-oidc") < chart);
    assert.ok(position("create-secret-community-cloud-grafana-admin") < chart);
    assert.ok(position("authentik-blueprint-monitoring") < chart);
  });

  it("applies the monitors after the chart that brings their CRDs", () => {
    const chart = position("helm-install-monitoring");
    for (const manifest of ["monitors", "rules"]) {
      assert.ok(position(`helm-manifest-after-monitoring-monitoring-${manifest}`) > chart, manifest);
    }
  });
});

describe("Grafana and Authentik agreeing", async () => {
  const config = await withMail();
  const [values] = render(config, MONITORING.valuesFile!);
  const [blueprint] = render(config, MONITORING.authentik!.blueprint);
  const ini = values.grafana["grafana.ini"];
  const entry = (model: string) => blueprint.entries.find((each: any) => each.model === model);

  it("is sent back where Authentik allows", () => {
    const provider = entry("authentik_providers_oauth2.oauth2provider");
    assert.deepEqual(
      provider.attrs.redirect_uris.map((uri: any) => uri.url),
      [`${ini.server.root_url}login/generic_oauth`],
    );
  });

  it("ends a session at the application Authentik knows", () => {
    assert.equal(
      ini.auth.signout_redirect_url,
      `https://auth.example.test/application/o/${MONITORING.authentik!.slug}/end-session/`,
    );
    assert.equal(entry("authentik_core.application").identifiers.slug, MONITORING.authentik!.slug);
  });

  it("reads its client from the Secret Authentik's is made from", () => {
    assert.equal(values.grafana.envValueFrom.GF_AUTH_GENERIC_OAUTH_CLIENT_ID.secretKeyRef.name, "grafana-oidc");
    assert.equal(values.grafana.envValueFrom.GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET.secretKeyRef.name, "grafana-oidc");
    assert.equal(MONITORING.authentik!.secret, "grafana-oidc");
  });

  it("only lets in people Authentik has checked for Grafana's own group, or the administrators'", () => {
    const policy = entry("authentik_policies_expression.expressionpolicy");
    // Not any "k8s-" group: that's every namespace's people, and
    // Grafana shows every namespace's metrics and logs
    assert.match(policy.attrs.expression, /name__in=\["app-grafana", "k8s-admins"\]/);
    assert.doesNotMatch(policy.attrs.expression, /startswith/);
    assert.ok(entry("authentik_policies.policybinding"));
  });

  it("makes the cluster's administrators Grafana's, and nobody else", () => {
    assert.equal(
      ini["auth.generic_oauth"].role_attribute_path,
      "contains(groups[*], 'k8s-admins') && 'Admin' || 'Viewer'",
    );
  });

  it("follows a different administrator group", async () => {
    const raw = config.getConfig();
    const custom = configFrom({ ...raw, values: { ...raw.values, clusterAdminGroup: "k8s-operators" } });
    const [rendered] = render(custom, MONITORING.valuesFile!);
    assert.match(rendered.grafana["grafana.ini"]["auth.generic_oauth"].role_attribute_path, /'k8s-operators'/);
  });

  it("keeps the client's secret out of its configuration", () => {
    assert.equal(ini["auth.generic_oauth"].client_secret, undefined);
  });
});

describe("Alertmanager's mail", async () => {
  const config = await withMail();
  const [values] = render(config, MONITORING.valuesFile!);
  const { alertmanager } = values;

  it("sends to the cluster's administrator", () => {
    const email = alertmanager.config.receivers.find((each: any) => each.name === "email");
    assert.equal(email.email_configs[0].to, config.getConfig().values.adminEmail);
    assert.equal(alertmanager.config.route.receiver, "email");
  });

  it("reads the password from the Secret it mounts", () => {
    assert.deepEqual(alertmanager.alertmanagerSpec.secrets, ["cc-smtp"]);
    assert.equal(
      alertmanager.config.global.smtp_auth_password_file,
      "/etc/alertmanager/secrets/cc-smtp/password",
    );
  });

  it("never renders the password", () => {
    const rendered = renderInstallerFile(config, MONITORING.valuesFile!, { templateNamespace: CLUSTER_NAMESPACE });
    assert.ok(!rendered.includes(MAIL_PASSWORD));
  });

  it("gives booleans where Alertmanager wants them", () => {
    assert.equal(alertmanager.config.global.smtp_require_tls, true);
    assert.equal(alertmanager.config.global.smtp_force_implicit_tls, false);
  });

  it("doesn't email the alert that always fires", () => {
    const [route] = alertmanager.config.route.routes;
    assert.equal(route.receiver, "null");
    assert.match(route.matchers[0], /Watchdog/);
  });

  it("leaves a relay's credentials out", async () => {
    const raw = config.getConfig();
    const relay = configFrom({
      ...raw,
      smtp: { ...raw.smtp, namespaces: { ...raw.smtp.namespaces, [CLUSTER_NAMESPACE]: {} } },
    });
    const [rendered] = render(relay, MONITORING.valuesFile!);
    assert.equal(rendered.alertmanager.config.global.smtp_auth_username, undefined);
    assert.equal(rendered.alertmanager.config.global.smtp_auth_password_file, undefined);
  });

  it("asks for no Secret in a namespace with no mail", async () => {
    const raw = (await loadFixtureConfig({ packages: { monitoring: true } })).getConfig();
    const { defaults, ...smtp } = raw.smtp;
    const [rendered] = render(configFrom({ ...raw, smtp }), MONITORING.valuesFile!);
    assert.equal(rendered.alertmanager.config, undefined);
    assert.equal(rendered.alertmanager.alertmanagerSpec.secrets, undefined);
  });
});

describe("what Prometheus does", async () => {
  const config = await withMail();
  const [values] = render(config, MONITORING.valuesFile!);

  it("takes monitors and rules from outside its own release", () => {
    const spec = values.prometheus.prometheusSpec;
    assert.equal(spec.serviceMonitorSelectorNilUsesHelmValues, false);
    assert.equal(spec.podMonitorSelectorNilUsesHelmValues, false);
    assert.equal(spec.ruleSelectorNilUsesHelmValues, false);
  });

  it("stops short of filling its volume", () => {
    const spec = values.prometheus.prometheusSpec;
    const volume = parseInt(spec.storageSpec.volumeClaimTemplate.spec.resources.requests.storage, 10);
    assert.ok(parseInt(spec.retentionSize, 10) < volume);
  });

  it("leaves alone what K3s doesn't expose, and the rules about it", () => {
    for (const component of ["kubeControllerManager", "kubeScheduler", "kubeEtcd", "kubeProxy"]) {
      assert.equal(values[component].enabled, false, component);
    }
    for (const rule of ["etcd", "kubeControllerManager", "kubeProxy", "kubeSchedulerAlerting"]) {
      assert.equal(values.defaultRules.rules[rule], false, rule);
    }
  });

  it("takes the control plane's metrics from the apiserver job, and not again from every kubelet", () => {
    // K3s answers with all of them on both. The kubelet job's copy is
    // the one nothing reads.
    const drops = values.kubelet.serviceMonitor.metricRelabelings.filter((each: any) => each.action === "drop");
    const dropped = (name: string) =>
      drops.some(
        (each: any) => each.sourceLabels.length === 1 && new RegExp(`^(?:${each.regex})$`).test(name),
      );

    for (const name of [
      "apiserver_request_total",
      "apiserver_request_duration_seconds_bucket",
      "etcd_request_duration_seconds_bucket",
      "scheduler_plugin_execution_duration_seconds_bucket",
      "kine_sql_time_seconds_bucket",
      "apiextensions_openapi_v3_regeneration_count",
    ]) {
      assert.ok(dropped(name), name);
    }

    // The kubelet's own, which the chart's rules and dashboards read
    // from this job
    for (const name of [
      "kubelet_running_pods",
      "kubelet_pleg_relist_duration_seconds_bucket",
      "kubelet_volume_stats_used_bytes",
      "storage_operation_duration_seconds_bucket",
      "rest_client_requests_total",
      "up",
    ]) {
      assert.ok(!dropped(name), name);
    }
  });

  it("drops the API server's unread histograms and keeps what the chart's rules are built on", () => {
    const drops = values.kubeApiServer.serviceMonitor.metricRelabelings.filter(
      (each: any) => each.action === "drop" && each.sourceLabels.length === 1,
    );
    const dropped = (name: string) => drops.some((each: any) => new RegExp(`^(?:${each.regex})$`).test(name));

    for (const name of [
      "etcd_request_duration_seconds_bucket",
      "apiserver_request_duration_seconds_bucket",
      "apiserver_watch_list_duration_seconds_bucket",
      "apiserver_response_sizes_bucket",
    ]) {
      assert.ok(dropped(name), name);
    }

    for (const name of [
      // The API server availability and burn rate rules
      "apiserver_request_sli_duration_seconds_bucket",
      "apiserver_request_sli_duration_seconds_count",
      "apiserver_request_total",
      // Rates and averages of the dropped ones
      "apiserver_request_duration_seconds_sum",
      "apiserver_request_duration_seconds_count",
      "etcd_request_duration_seconds_count",
      // The API server dashboard
      "workqueue_depth",
      "workqueue_queue_duration_seconds_bucket",
    ]) {
      assert.ok(!dropped(name), name);
    }
  });

  it("keeps the chart's own relabelling, which setting a list replaces", () => {
    // Each of ours starts with the chart's entry: the one that thins
    // buckets by their "le"
    for (const job of ["kubelet", "kubeApiServer"]) {
      const [first] = values[job].serviceMonitor.metricRelabelings;
      assert.deepEqual(first.sourceLabels, ["__name__", "le"], job);
      assert.equal(first.action, "drop", job);
    }
  });

  it("is watched for running out of memory, and for the series that get it there", () => {
    const [rules] = render(config, "embed://monitoring/Monitoring.rules.yaml");
    const group = rules.spec.groups.find((each: any) => each.name === "prometheus");
    const alerts: any = Object.fromEntries(group.rules.map((rule: any) => [rule.alert, rule.expr]));

    assert.match(alerts.PrometheusMemoryNearLimit, /container_memory_working_set_bytes\{container="prometheus"\}/);
    assert.match(alerts.PrometheusMemoryNearLimit, /kube_pod_container_resource_limits/);
    assert.match(alerts.PrometheusManySeries, /prometheus_tsdb_head_series > 200000/);
  });

  it("says when a node has lost sight of another for longer than the daily blips", () => {
    const [rules] = render(config, "embed://monitoring/Monitoring.rules.yaml");
    const group = rules.spec.groups.find((each: any) => each.name === "network");
    const [alert] = group.rules;

    assert.equal(alert.alert, "NodeCannotReachNode");
    // Nodes only, per reporting node: the endpoint probe fails with it
    assert.match(alert.expr, /cilium_node_health_connectivity_status\{status="unreachable", type="node"\}/);
    assert.match(alert.expr, /^max by \(node\)/);
    assert.equal(alert.for, "15m");
  });

  it("keeps node-exporter off public addresses", () => {
    assert.equal(values["prometheus-node-exporter"].service.listenOnAllInterfaces, false);
  });

  it("labels Cilium's series the way its own dashboards pick them out", () => {
    const monitors = render(config, "embed://monitoring/Monitoring.monitors.yaml");
    const named = (name: string) => monitors.find((each) => each.metadata.name === name);
    // As k8s_app="cilium" and io_cilium_app="operator", once Prometheus
    // has made them label names
    assert.deepEqual(named("cilium-agent").spec.podTargetLabels, ["k8s-app"]);
    assert.deepEqual(named("cilium-operator").spec.podTargetLabels, ["io.cilium/app"]);
  });

  it("leaves Envoy's metrics off, which nothing scrapes and nothing can narrow", () => {
    const [cilium] = render(config, "embed://networking/cilium/Cilium.values.yaml");
    assert.equal(cilium.envoy.prometheus.enabled, false);
  });
});

describe("reaching it", async () => {
  const config = await withMail();
  const documents = render(config, "embed://monitoring/Monitoring.network.yaml");

  it("gives Grafana a route, and only Grafana", () => {
    const backends = documents
      .filter((each) => each.kind === "HTTPRoute")
      .flatMap((route) => route.spec.rules)
      .flatMap((rule) => rule.backendRefs ?? [])
      .map((backend) => backend.name);
    assert.deepEqual(backends, ["monitoring-grafana"]);
  });

  it("serves the hostname Grafana believes it's on", () => {
    const [values] = render(config, MONITORING.valuesFile!);
    const [listenerSet] = documents;
    assert.equal(`https://${listenerSet.spec.listeners[1].hostname}/`, values.grafana["grafana.ini"].server.root_url);
  });
});

describe("what Grafana may read", async () => {
  const config = await withMail();
  const [values] = render(config, MONITORING.valuesFile!);
  const RBAC = "embed://monitoring/Monitoring.rbac.yaml";
  const objects = render(config, RBAC).filter((each) => each !== null);
  const roles = objects.filter((each) => each.kind === "Role");
  const bindings = objects.filter((each) => each.kind === "RoleBinding");
  const namespacesOf = (list: any[]) => list.map((each) => each.metadata.namespace);

  it("has the chart make none of it, since what the chart makes has Secrets in it", () => {
    // Every arrangement the chart has, a ClusterRole or a Role, is
    // written with "configmaps" and "secrets" side by side
    assert.equal(values.grafana.rbac.create, false);
    assert.deepEqual(Object.keys(values.grafana.rbac), ["create"]);
  });

  it("grants nothing across the cluster", () => {
    assert.ok(objects.length > 0);
    assert.deepEqual([...new Set(objects.map((each) => each.kind))].sort(), ["Role", "RoleBinding"]);
    for (const each of objects) {
      assert.ok(each.metadata.namespace, each.metadata.name);
    }
    for (const binding of bindings) {
      assert.equal(binding.roleRef.kind, "Role", binding.metadata.namespace);
    }
  });

  it("grants reading ConfigMaps and nothing else: no Secrets, no wildcards, no writing", () => {
    const rules = roles.flatMap((role) => role.rules);
    assert.equal(rules.length, roles.length);
    for (const rule of rules) {
      assert.deepEqual(rule.apiGroups, [""]);
      assert.deepEqual(rule.resources, ["configmaps"]);
      assert.deepEqual([...rule.verbs].sort(), ["get", "list", "watch"]);
    }
  });

  it("gives each Role to Grafana's ServiceAccount alone, in the namespace the Role is in", () => {
    assert.deepEqual(namespacesOf(bindings), namespacesOf(roles));
    for (const binding of bindings) {
      const role = roles.find((each) => each.metadata.namespace === binding.metadata.namespace);
      assert.equal(binding.roleRef.name, role.metadata.name);
      // Named by the chart after the release
      assert.deepEqual(binding.subjects, [
        { kind: "ServiceAccount", name: `${MONITORING.name}-grafana`, namespace: CLUSTER_NAMESPACE },
      ]);
    }
    assert.equal(MONITORING.releaseName, undefined);
  });

  it("has the sidecars ask for ConfigMaps only, which is all they'd be given", () => {
    for (const [name, sidecar] of Object.entries<any>(values.grafana.sidecar)) {
      assert.equal(sidecar.resource, "configmap", name);
    }
    // The two the chart switches on have to be among them
    assert.ok(values.grafana.sidecar.dashboards);
    assert.ok(values.grafana.sidecar.datasources);
  });

  it("has the sidecars look only where there's a Role, and never everywhere", () => {
    assert.deepEqual(values.grafana.sidecar.dashboards.searchNamespace, namespacesOf(roles));
    assert.ok(!namespacesOf(roles).includes("ALL"));
    // Unset is the sidecar's own namespace
    assert.equal(values.grafana.sidecar.datasources.searchNamespace, undefined);
    assert.ok(namespacesOf(roles).includes(CLUSTER_NAMESPACE));
  });

  it("reads its own namespace and Cilium's, and no package's that isn't installed", () => {
    assert.deepEqual(namespacesOf(roles), [CLUSTER_NAMESPACE, "kube-system"]);
  });

  it("reads the namespace of each installed package whose chart keeps a dashboard there", async () => {
    const withBoth = await loadFixtureConfig({
      packages: { monitoring: true, "cloudnative-pg": true, seaweedfs: true },
    });
    const expected = [CLUSTER_NAMESPACE, "cnpg-system", "kube-system", "seaweedfs"];
    assert.deepEqual(namespacesOf(render(withBoth, RBAC).filter((each) => each?.kind === "Role")), expected);
    assert.deepEqual(
      render(withBoth, MONITORING.valuesFile!)[0].grafana.sidecar.dashboards.searchNamespace,
      expected,
    );

    // One that's only there because something else needs it counts too
    const required = await loadFixtureConfig({ packages: { monitoring: true, authentik: true } });
    assert.ok(resolveInstallOrder(required, true).some((each) => each.name === "cloudnative-pg"));
    assert.ok(namespacesOf(render(required, RBAC).filter((each) => each?.kind === "Role")).includes("cnpg-system"));
  });

  it("goes after every package it puts a Role in the namespace of", () => {
    const flagged = packageCatalogue.filter((each) => each.dashboards === true).map((each) => each.name);
    assert.deepEqual(flagged.sort(), ["cloudnative-pg", "seaweedfs"]);
    for (const name of flagged) {
      assert.ok(MONITORING.after!.includes(name), name);
    }
  });

  it("is applied ahead of the chart, so the sidecars never start with nothing", () => {
    const names = buildPackageCommands(MONITORING).map((command) => command.name);
    const rbac = names.indexOf("helm-manifest-before-monitoring-monitoring-rbac");
    assert.ok(rbac > names.indexOf("helm-manifest-before-monitoring-gateway-namespace"));
    assert.ok(rbac < names.indexOf("helm-install-monitoring"));
  });

  it("keeps our own dashboards where it reads", () => {
    const [dashboards] = render(config, "embed://monitoring/Monitoring.dashboards.yaml");
    assert.equal(dashboards.kind, "ConfigMap");
    assert.equal(dashboards.metadata.namespace, CLUSTER_NAMESPACE);
  });
});

describe("the double braces", async () => {
  const config = await withMail();

  it("leaves Prometheus's rule expressions as they were written", () => {
    const [rules] = render(config, "embed://monitoring/Monitoring.rules.yaml");
    const expressions = rules.spec.groups.flatMap((group: any) => group.rules).map((rule: any) => rule.expr);
    assert.ok(expressions.some((each: string) => each.includes('{condition="False"}')));
  });

  it("keeps every dashboard valid JSON", () => {
    const [dashboards] = render(config, "embed://monitoring/Monitoring.dashboards.yaml");
    const files = Object.values<string>(dashboards.data);
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.ok(JSON.parse(file).panels.length > 0);
    }
  });

  it("labels the dashboards for Grafana to find", () => {
    const [dashboards] = render(config, "embed://monitoring/Monitoring.dashboards.yaml");
    assert.equal(dashboards.metadata.labels.grafana_dashboard, "1");
  });
});

describe("the shared services' metrics", async () => {
  const config = await withMail();
  const monitors = render(config, "embed://monitoring/Monitoring.monitors.yaml");
  const monitor = (name: string) => monitors.find((each) => each.metadata.name === name);

  it("scrapes RabbitMQ on the port its operator names, twice without colliding", () => {
    const [aggregate, detailed] = monitor("rabbitmq").spec.endpoints;
    assert.equal(aggregate.port, "prometheus");
    assert.equal(detailed.port, "prometheus");
    assert.deepEqual(detailed.params.family, ["queue_coarse_metrics"]);
    assert.notEqual(detailed.relabelings?.[0]?.replacement, undefined);
  });

  it("scrapes Authentik's pods without the chart's metrics Services", () => {
    const [authentikValues] = render(config, "embed://apps/authentik/Authentik.values.yaml");
    assert.equal(authentikValues.server.metrics, undefined);
    assert.equal(monitor("authentik").spec.podMetricsEndpoints[0].port, "metrics");
  });

  it("scrapes Cirrus on the port its pod names, keeping each application's own namespace", () => {
    const cirrus = render(config, "embed://operators/cirrus/Cirrus.yaml").find(
      (each) => each.kind === "Deployment" && each.metadata.name === "cirrus",
    );
    const spec = monitor("cirrus").spec;
    assert.deepEqual(spec.namespaceSelector.matchNames, [cirrus.metadata.namespace]);
    for (const [label, value] of Object.entries(spec.selector.matchLabels)) {
      assert.equal(cirrus.spec.template.metadata.labels[label], value);
    }
    const [endpoint] = spec.podMetricsEndpoints;
    const port = cirrus.spec.template.spec.containers[0].ports.find((each: any) => each.name === endpoint.port);
    // What CIRRUS_METRICS_ADDRESS listens on unless told otherwise
    const settings = readFileSync(new URL("../../../operators/cirrus/src/settings.rs", import.meta.url), "utf8");
    assert.match(settings, new RegExp(`metrics_address: "0\\.0\\.0\\.0:${port.containerPort}"`));
    // Without it the series' namespace would be Cirrus's own, and the
    // alert couldn't say whose applications they are
    assert.equal(endpoint.honorLabels, true);
  });

  it("alerts on the metric Cirrus publishes, once per namespace and reason", () => {
    const rules = render(config, "embed://monitoring/Monitoring.rules.yaml")[0].spec.groups.flatMap(
      (group: any) => group.rules,
    );
    const alert = rules.find((rule: any) => rule.alert === "ApplicationsCannotCheckForge");
    const metrics = readFileSync(new URL("../../../operators/cirrus/src/metrics.rs", import.meta.url), "utf8");
    const [, metric] = /\((\w+) == 1\)/.exec(alert.expr) ?? [];
    assert.ok(metrics.includes(`${metric}{{namespace=`), `${metric} isn't what Cirrus publishes`);
    assert.match(alert.expr, /^count by \(namespace, forge, reason\)/);
    for (const reason of ["rate_limited", "token_refused", "forbidden"]) {
      assert.ok(metrics.includes(`"${reason}"`), reason);
      assert.ok(alert.annotations.description.includes(reason), reason);
    }
  });

  it("draws the forge dashboard from metrics Cirrus publishes, and nothing else", () => {
    const [dashboards] = render(config, "embed://monitoring/Monitoring.dashboards.yaml");
    const dashboard = JSON.parse(dashboards.data["forges.json"]);
    const metrics = readFileSync(new URL("../../../operators/cirrus/src/metrics.rs", import.meta.url), "utf8");
    const asked = new Set<string>();
    for (const panel of dashboard.panels) {
      for (const target of panel.targets) {
        for (const [metric] of target.expr.matchAll(/cirrus_\w+/g)) asked.add(metric);
      }
    }
    assert.equal(asked.size, 3);
    for (const metric of asked) {
      assert.ok(metrics.includes(`# TYPE ${metric} gauge`), `${metric} isn't what Cirrus publishes`);
    }
    // Panels that overlap are drawn on top of each other
    const cells = new Set<string>();
    for (const { gridPos: at } of dashboard.panels) {
      for (let x = at.x; x < at.x + at.w; x++) {
        for (let y = at.y; y < at.y + at.h; y++) {
          assert.ok(!cells.has(`${x},${y}`), `two panels at ${x},${y}`);
          cells.add(`${x},${y}`);
        }
      }
      assert.ok(at.x + at.w <= 24);
    }
  });

  it("leaves MariaDB's monitor to this package, so the operator doesn't wait on its CRDs", () => {
    const [mariadb] = render(config, "embed://apps/office/MariaDB.yaml");
    assert.equal(mariadb.spec.metrics.enabled, true);
    assert.equal(mariadb.spec.metrics.serviceMonitor.enabled, false);

    // The operator's names: "<name>-metrics" for the exporter, and
    // "<name>-internal" for the headless Service its pods are under
    const spec = monitor("mariadb").spec;
    assert.equal(spec.selector.matchLabels["app.kubernetes.io/instance"], `${mariadb.metadata.name}-metrics`);
    assert.deepEqual(spec.namespaceSelector.matchNames, [mariadb.metadata.namespace]);
    assert.equal(spec.endpoints.length, mariadb.spec.replicas);
    assert.deepEqual(spec.endpoints[0].params.target, [`${mariadb.metadata.name}-0.${mariadb.metadata.name}-internal:3306`]);
  });

  it("runs a pinned exporter beside Redis, and scrapes the port the operator names", () => {
    const [redis] = render(config, "embed://apps/office/RedisStandalone.yaml");
    assert.equal(redis.spec.redisExporter.enabled, true);
    assert.match(redis.spec.redisExporter.image, /:v\d+\.\d+\.\d+$/);
    const spec = monitor("redis").spec;
    assert.equal(spec.selector.matchLabels.app, redis.metadata.name);
    assert.deepEqual(spec.namespaceSelector.matchNames, [redis.metadata.namespace]);
    assert.equal(spec.endpoints[0].port, "redis-exporter");
  });

  it("asks every SeaweedFS component for metrics, which its operator makes monitors for", () => {
    const [seaweed] = render(config, "embed://storage/SeaweedFS/SeaweedFS.yaml");
    for (const component of ["master", "volume", "filer", "s3"]) {
      assert.equal(typeof seaweed.spec[component].metricsPort, "number", component);
    }
    assert.ok(!monitors.some((each) => each.spec.namespaceSelector?.matchNames?.includes("seaweedfs")));
  });

  it("has a dashboard for each that doesn't ship its own", () => {
    const [dashboards] = render(config, "embed://monitoring/Monitoring.dashboards.yaml");
    for (const name of ["rabbitmq", "authentik", "mariadb", "clickhouse", "redis"]) {
      assert.ok(dashboards.data[`${name}.json`], name);
    }
  });
});
