# Monitoring

Prometheus, Alertmanager and Grafana, from the `monitoring` package,
which installs the `kube-prometheus-stack` chart into `community-cloud`.

Grafana is at `values.domain.grafana`. People sign in through Authentik,
and only members of its own group, `app-grafana`, and the cluster
admin group (`values.clusterAdminGroup`) get in. The cluster admins
are Grafana administrators, and everyone else may look. Being in a
namespace's `k8s-` group isn't enough, since Grafana shows every
namespace's metrics and logs. If Authentik is what's broken, the account in the
`grafana-admin` Secret signs in at `/login?disableAutoLogin`.

Prometheus and Alertmanager have no route, because neither has a sign
in. Query Prometheus through Grafana's Explore page. For their own
pages, forward a port:

```sh
kubectl -n community-cloud port-forward svc/monitoring-kube-prometheus-prometheus 9090
kubectl -n community-cloud port-forward svc/monitoring-kube-prometheus-alertmanager 9093
```

| File | What it is |
|---|---|
| `Monitoring.values.yaml` | Helm values: storage, retention, Grafana's sign in, Alertmanager's mail. |
| `Monitoring.blueprint.yaml` | Grafana's client in Authentik — a blueprint, not a manifest. |
| `Monitoring.network.yaml` | The ListenerSet and routes for Grafana. |
| `Monitoring.rbac.yaml` | What Grafana may read from the cluster: ConfigMaps in the namespaces dashboards are kept in. See below. |
| `Monitoring.monitors.yaml` | What's scraped beyond the chart's own; see below. |
| `Monitoring.rules.yaml` | Alerts of our own, for certificates, node storage, Prometheus itself, links between nodes and applications that can't reach their forge. |
| `Monitoring.dashboards.yaml` | Dashboards for what doesn't ship its own: certificates, node storage, RabbitMQ, Authentik, MariaDB, ClickHouse, Redis and forge checks. |

## What Grafana can read

Grafana is on the internet, so its ServiceAccount is given as little
of the cluster as loading dashboards takes. Two sidecars beside Grafana
find the ConfigMaps labelled `grafana_dashboard` and
`grafana_datasource` and hand them to it. Left to itself the chart
lets that ServiceAccount get, list and watch every ConfigMap and every
Secret in the cluster for them. Here the chart's RBAC for Grafana is
switched off (`grafana.rbac.create: false`) and
`Monitoring.rbac.yaml` is all there is:

- No ClusterRole, and no Secrets anywhere.
- `get`, `list` and `watch` on ConfigMaps in `community-cloud`, where
  the chart's dashboards and datasource and `Monitoring.dashboards.yaml`
  are.
- The same in each namespace something else keeps a dashboard in:
  `kube-system` for Cilium's, and `cnpg-system` and `seaweedfs` when
  those packages are installed. A package says so with
  `dashboards: true` in `installer/src/cli/commands/packages.ts`.

That's every ConfigMap in those namespaces, not only the dashboards:
the sidecars list and watch by label, and a Role can't narrow that to
named objects. To have Grafana read `community-cloud` alone, empty
`STANDING_DASHBOARD_NAMESPACES` and take `dashboards` off the two
packages; Cilium's, CloudNativePG's and SeaweedFS's dashboards then
stop loading.

### Adding a dashboard

Put it in a ConfigMap labelled `grafana_dashboard: "1"` in
`community-cloud`, as `Monitoring.dashboards.yaml` does. A ConfigMap
in any other namespace isn't found, and neither is a Secret in any
namespace; nor is a datasource (`grafana_datasource: "1"`) anywhere
but in a ConfigMap in `community-cloud`. A chart that can only put its
dashboard beside itself needs its package marked `dashboards: true`,
and `monitoring` run again so the Role is there.

### Upgrading from a release that had the ClusterRole

Running the `monitoring` bundle is all it takes. It applies
`Monitoring.rbac.yaml`, then upgrades the chart, and Helm deletes the
ClusterRole `monitoring-grafana-clusterrole` and its
ClusterRoleBinding because they've left the release. Grafana restarts
once, since its sidecars' settings changed. Afterwards the first of
these prints nothing and the second prints `no`:

```sh
kubectl get clusterrolebinding | grep grafana
kubectl auth can-i list secrets -A --as=system:serviceaccount:community-cloud:monitoring-grafana
```

Anything that was loaded from a labelled Secret, or from a namespace
not listed above, is gone from Grafana after the restart. Look first:

```sh
kubectl get configmap,secret -A -l grafana_dashboard
kubectl get configmap,secret -A -l grafana_datasource
```

The Roles for `cnpg-system` and `seaweedfs` are made when the
configuration has those packages, and the namespaces have to exist by
then. Installed in the same run they go first. If one is added later,
run `monitoring` again afterwards for its dashboard to appear.

## Alerts

Alerts are emailed to `values.adminEmail` through the mail server
configured for `community-cloud`, under `smtp.namespaces`. Without one,
Alertmanager still runs and Grafana still shows what's firing, but
nobody is told.

## Metrics

What Prometheus scrapes, and where the monitor for it comes from:

| What | Monitor | Dashboard |
|---|---|---|
| Kubernetes: API server, kubelets, CoreDNS, kube-state-metrics, node-exporter | the chart | the chart |
| Prometheus, Alertmanager, Grafana and the Prometheus operator | the chart | the chart |
| Cilium's agents and operator | `Monitoring.monitors.yaml` | Cilium's chart |
| cert-manager | `Monitoring.monitors.yaml` | Certificates |
| CloudNativePG, and every Postgres it runs | `Monitoring.monitors.yaml` | CloudNativePG's chart |
| TopoLVM's node pods | `Monitoring.monitors.yaml` | Node storage |
| Cirrus, for whether applications can check their forge | `Monitoring.monitors.yaml` | Forge checks |
| Every RabbitMQ the Cluster Operator runs | `Monitoring.monitors.yaml` | RabbitMQ |
| Authentik's server and worker | `Monitoring.monitors.yaml` | Authentik |
| cc-mariadb, through the exporter its operator runs | `Monitoring.monitors.yaml` | MariaDB |
| cc-clickhouse, through the exporter in its operator's pod | `Monitoring.monitors.yaml` | ClickHouse |
| The Redis in cc-office, through an exporter beside it | `Monitoring.monitors.yaml` | Redis |
| SeaweedFS's masters, volume servers, filer and S3 gateway | its operator | its operator's chart |

K3s runs the API server, its datastore, the scheduler and the kubelet
in one process, which answers with all of their metrics wherever it's
asked, and the chart asks twice: once as the `apiserver` job and again
as the `kubelet` job on every node. `Monitoring.values.yaml` has the
kubelet job drop the control plane's metrics, so they come from the
`apiserver` job alone, and has that job drop the histograms no rule or
dashboard reads. On one cluster those two were over a third of every
series Prometheus held. Their `_sum` and `_count` are kept. To get one
back, take its name out of the `regex` under `kubeApiServer`.

Two alerts in `Monitoring.rules.yaml` watch Prometheus itself: memory
past 80% of its limit, and more than 200,000 series.

One watches the links between nodes: `NodeCannotReachNode` fires when
a node's Cilium has had another node unreachable for 15 minutes. Every
node can be Ready while one pair can't talk, and then only what
crosses that link fails. Shorter drops are common and aren't reported.

One watches the forges: `ApplicationsCannotCheckForge` fires when
applications in a namespace haven't been able to ask GitLab, Forgejo
or GitHub for new releases for an hour. They keep running what they
have, so nothing else notices. It fires once for each namespace, forge
and reason (`token_refused`, `rate_limited`, `forbidden`, `other`),
with the number of applications as its value, from
`cirrus_forge_check_failing`, which Cirrus publishes on its `metrics`
port. The "Forge checks" dashboard shows the same: which applications
are failing and why, how long since each one's forge last answered,
and how many tokens Cirrus is holding back. It can't warn before a
token expires: Cirrus doesn't know a token's expiry date.

Monitors are written here, not switched on in each component's own
chart or resource, because most of those are installed before this
package and its CRDs. SeaweedFS is the exception: its operator makes
its monitors itself, and quietly doesn't when the CRD is missing. It
only looks once, when it starts, so on a cluster where `seaweedfs` was
installed before `monitoring` it needs a restart before SeaweedFS is
scraped:

```sh
kubectl -n seaweedfs rollout restart deployment/seaweedfs-operator
```

Restarting the operator doesn't restart SeaweedFS. Turning on metrics
in the first place does: a metrics port changes each component's
command, and so its pods, and so does adding Redis's exporter, which
is in the Redis pod. Both are a short outage for whatever uses them.

K3s keeps the controller manager and the scheduler inside its own
process, on localhost, and Cilium replaces kube-proxy, so those are left
out along with their alert rules. So is etcd.

Cilium's metrics are switched on in its own values, which restarts its
agents one node at a time when the `cilium` bundle is next run. Until
then its monitors find nothing to scrape, which does no harm.

Those metrics listen on ports 9962 and 9963 on every interface of every
node, over plain HTTP. node-exporter is told to use the node's internal
address, but Cilium's chart has no such setting, so make sure those two
ports can't be reached on any node with a public address. Envoy's
metrics, on 9964, have the same problem and nothing scrapes them, so
they're switched off.

## Upgrading the chart

Helm installs a chart's CRDs the first time and never touches them
again, so a new version of this chart needs its CRDs applied first:

```sh
helm pull prometheus-community/kube-prometheus-stack --version <version> --untar
kubectl apply --server-side --force-conflicts -f kube-prometheus-stack/charts/crds/crds/
```

Then change the version in `installer/src/cli/commands/packages.ts`.
