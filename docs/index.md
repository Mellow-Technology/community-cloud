# Community Cloud Documentation

## Overview

Community Cloud is a multi-node, multi-site Kubernetes platform built on K3s. It provides an automated installer for provisioning distributed infrastructure and a collection of Kubernetes manifests for managing applications, storage, networking, and AI workloads.

---

## Installer

The installer (`installer/`) is a Bun CLI that builds and inspects
clusters. It ships as a single executable with every manifest under
`k8s/` compiled into it, so it needs nothing on the machine it runs
from — no Bun, no Node, no checkout. Get it with
`brew install mellow-technology/tap/community-cloud`, or from the
[releases](https://github.com/Mellow-Technology/community-cloud/releases).

Full configuration reference: [installer/README.md](../installer/README.md#configuration).
How much memory each node needs: [What you need](../installer/README.md#what-you-need).

### Commands

| Command | What it does |
|---|---|
| `configure` | Build or edit a configuration, interactively. The default when no command is given. |
| `preflight <config>` | Say whether a configuration could be installed, before installing it. Changes nothing. |
| `doctor <config>` | Ask a running cluster how it's doing, every node at once. Changes nothing. |
| `hubble-ui <config>` | Start Hubble UI, which is installed stopped, and say how to reach it. `--stop` stops it. |
| `install <config>` | Build the whole cluster, every node in lock step. |
| `add-node <node> <config>` | Add an agent to a cluster that already exists. |
| `uninstall <node> <config>` | Take one node out of the cluster and K3s off it, keeping its data. |
| `clean <node\|all> <config>` | Remove the configuration and data an uninstall kept. |
| `upgrade-os <node\|all> <config>` | Upgrade and restart nodes one at a time, checking each before the next. |
| `reissue-certificate <certificate> <config> -n <namespace>` | Have cert-manager start a certificate again, when its challenge is stuck on a name that didn't resolve yet. |
| `run-bundle <bundle> <node\|all> <config>` | Run one bundle against one node or every node. |
| `run-pipeline <pipeline> <node\|all> <config>` | Run several bundles in order, passing findings along. |
| `run-template <manifest> <config>` | Render a manifest and apply or delete it with kubectl. |
| `list-bundles`, `list-embedded` | What there is to run, and what the binary carries. |

### Architecture

```
installer/
├── cc.config.schema.json      # What a configuration file can hold
├── scripts/
│   ├── build.ts               # Cross-compiles for eight targets
│   ├── generateEmbedded.ts    # Compiles k8s/ and the built Headlamp plugins into a SQLite database
│   └── buildHeadlampPlugins.ts # Builds headlamp/plugins/ for embedding
└── src/
    ├── cli/
    │   ├── installer.ts       # Entry point, commander definitions
    │   ├── commands/          # What can be done to a node or cluster
    │   └── configure/         # The interactive configuration builder
    ├── runners/               # What drives the commands
    ├── pipeline/              # Planning and running bundles across the fleet
    ├── plugins/               # Loading, checking and approving plugins
    ├── remote/                # SSH, and ~/.ssh/config resolution
    ├── topology/              # The fixed region list
    ├── util/                  # Config, templating, shell, redaction
    ├── generated/             # The embedded manifest database
    └── test/
```

### Commands and bundles

A **command** is one step: a shell command on a node, or an HTTP call
to an API. A **bundle** is an ordered list of them aimed at one node,
sharing a context so that what one finds is available to the next —
the GPU bundle detects hardware, and the labelling bundle puts the
right role on the node because of it. Run on its own, the labelling
bundle looks for GPUs and disks itself, with the read-only commands of
`gpu` and `lvm`, rather than labelling a node as though it had none.

Every command declares two things about itself.

**Where it runs.** Most belong on the node the bundle is aimed at.
Anything using kubectl doesn't, because only a server has a
kubeconfig, so it says `runOn: ControlPlane` and the runner opens the
connection it needs. That's what lets a bundle read the hardware on an
agent and then label it — impossible from the agent itself.

**What it's for**, which is mostly whether it changes anything:

| Purpose | Meaning |
|---|---|
| `Inspect` | Reads and reports. Every answer is a valid answer. |
| `Require` | Reads, and demands a particular answer before work starts. |
| `Verify` | Reads, and demands that a change took. |
| `Settle` | Waits for a change to finish. Changes nothing, but can block. |
| `Apply` | Changes something. The default, so an unlabelled command is never run by anything that promised only to look. |

`doctor` and `preflight` are built on that: they ask a bundle for only
the purposes that change nothing, so they're safe to point at a
cluster in service.

### Bundles

| Bundle | What it does |
|---|---|
| `preflight` | Whether a node could be installed on at all |
| `base` | The packages every node needs |
| `os-updates` | Ubuntu's security updates, installing themselves, all but the kernel and drivers |
| `os-upgrade-check`, `os-upgrade-prepare`, `os-upgrade`, `os-upgrade-finish` | The pieces of `upgrade-os`, which runs them in order. Not for running by hand |
| `reissue-certificate` | What the `reissue-certificate` command runs, for the certificate it's given. Not for running by hand |
| `network` | Kernel networking — BBR congestion control, fair queueing |
| `k3s` | K3s, as a server or an agent depending on the node |
| `cluster-dns` | CoreDNS in every zone, in place of K3s's one, each answering its own zone's lookups |
| `node-names` | Every node's name and address, listed for CoreDNS. Part of `cluster-dns`, and run on its own when a node is added or removed |
| `cilium` | The Gateway API resources, then Cilium as the CNI |
| `gateway` | A way into the cluster from outside |
| `hubble-ui` | What the `hubble-ui` command runs: starts Hubble UI, which Cilium's values install stopped |
| `gateway-addresses` | The address pool and the cluster Gateway brought up to date, run by add-node |
| `lvm` | Volume groups for TopoLVM to carve volumes from |
| `gpu` | What video hardware a node has, and whether its tooling is installed |
| `build-node` | On nodes with the `build` role: the `cc-buildkit` AppArmor profile, loaded, and a label telling Cirrus it's there. Part of `install` and `add-node`, and does nothing on other nodes. See [Builds](builds.md) |
| `nvidia` | The NVIDIA runtime on nodes with NVIDIA hardware, and the device plugin that lets pods ask for a card |
| `amd` | AMD's device plugin, on nodes whose amdgpu driver works, so pods can ask for a card |
| `nvidia-node`, `amd-node` | The parts of `nvidia` and `amd` that are about one node, without the device plugins' charts. What `add-node` runs, so adding a node changes nothing the rest of the cluster shares |
| `nodeLabels` | Roles, labels, region and zone, and what was detected |
| `placement` | Each namespace in `placement` kept to its region |
| `local-ai` | Language models on a node's AMD or NVIDIA GPU, chosen for its memory and served by llama-swap in `cc-ai`; run by name, not by an install |
| `cluster-online` | Whether the cluster is up, before joining a node to it |
| `node-joined` | Whether a node has joined the cluster and gone Ready |
| `registries` | Credentials for private registries |
| `helm`, `helm-charts` | Helm, then the configured charts in dependency order |
| `dns` | ExternalDNS, one per DNS provider account and namespace, publishing routed hostnames |
| `lago`, `documenso`, `twenty`, `mattermost`, `picoclaw`, `methods`, `projectsend`, `forgejo`, `swetrix` | One application on its own, into a cluster that has the rest |
| `monitoring` | Prometheus, Alertmanager and Grafana, signed into through Authentik |
| `cirrus` | Cirrus, the operator that runs WebApplications |
| `meteorologist` | Meteorologist, the web interface, signed into through Authentik |
| `cluster-sign-in` | The API server's sign in settings on each server, without reinstalling K3s |
| `postgres`, `redis`, `rabbitmq`, `mariadb`, `clickhouse` | One shared service on its own: its operator, and what cc-office shares from it |
| `nebula`, `nebula-network`, `nebula-relay`, `nebula-lighthouse` | A Defined Networking mesh, and its relay and lighthouse machines |
| `cluster` | Records the configuration in the cluster itself |
| `package-records` | Records every enabled package as installed, for Meteorologist's Office page, without installing anything |

These install one package on its own. Their checks
are that package's, which `helm-charts` already asks for every
package the configuration enables, so a check-up of everything leaves
them out — otherwise a cluster without Lago would be reported as
having a broken one. `doctor --bundle lago` still asks.
A package installed with `run-bundle` alone should be enabled under
`packages` too, so the doctor knows to ask about it.

`local-ai` is left out of a check-up of everything for the same
reason: nothing in the configuration says a cluster has it, and most
don't. `doctor --bundle local-ai -n <gpu-node>` asks about it.

The bundles below take a cluster apart rather than building one. Their
checks assert the opposite of a working cluster — "K3s isn't running
here", "this node isn't a member" — so a check-up that asks about
everything leaves them out, and `doctor --bundle <name>` runs them
when the question is meant.

| Bundle | What it does |
|---|---|
| `drain` | Moves the workloads off a node, respecting disruption budgets |
| `k3s-uninstall` | Stops K3s and removes it, keeping every directory it was using |
| `node-removed` | Removes a node from the cluster, and checks the cluster agrees |
| `clean` | Removes the directories `k3s-uninstall` kept |
| `storage-remove` | Destroys the volume groups, and everything stored in them |

### Secrets

Anything on a command line is readable by every user on a node through
a process listing, and is quoted back in error messages. So a command
can take a payload on `stdin` — a registry password, a rendered
manifest — or declare `secretEnv`, which travels over standard input
and is exported by a preamble on the far side. The K3s token, registry
credentials and Nebula enrolment codes all go that way.

### What the cluster knows about itself

The `cluster` bundle writes the configuration into the cluster as a
ConfigMap in `kube-system` called `community-cloud`, with the secrets
stripped out. Finding it is how anything can tell this is a Community
Cloud cluster; reading it is how `doctor` reports where a cluster has
drifted from the file it was built from.

## Kubernetes Manifests

### Project Layout

```
k8s/
├── ai/AmdDevicePlugin/          # Helm values for AMD's device plugin, installed by the amd bundle
├── ai/NvidiaDevicePlugin/       # Helm values for NVIDIA's device plugin, installed by the nvidia bundle
├── ai/Models/                   # llama-swap, its model list and volume (AMD Ryzen AI Max), applied by hand
├── apps/                        # Application deployments
│   ├── authentik/               # Authentik, installed by the authentik package
│   ├── documenso/               # Documenso document signing
│   ├── forgejo/                 # Forgejo source control, on cc-postgres, a volume and SeaweedFS
│   ├── headlamp/                # Headlamp cluster UI, signed into through Authentik, with our plugins
│   ├── lago/                    # Lago billing, on cc-postgres, the shared Redis and SeaweedFS
│   ├── mattermost/              # Mattermost chat, through its operator
│   ├── meteorologist/           # Meteorologist, the web interface, signed into through Authentik
│   ├── methods/                 # Methods projects, for people and bots, on cc-postgres and SeaweedFS
│   ├── office/                  # cc-office namespace, cc-postgres, its roles, the shared Redis, RabbitMQ, MariaDB and ClickHouse
│   ├── picoclaw/                # Picoclaw AI agent, behind an Authentik gate
│   ├── projectsend/             # ProjectSend file sharing, on cc-mariadb and Redis, signed into through Authentik
│   ├── swetrix/                 # Swetrix web analytics, on cc-clickhouse and Redis, signed into through Authentik
│   ├── twenty/                  # Twenty CRM
│   └── README.md
├── certs/
│   ├── CertManager.values.yaml  # cert-manager Helm values
│   └── ClusterIssuer.yaml       # cc-lets-encrypt, applied by the cert-manager package
├── crd/                         # Custom Resource Definitions, not applied by anything yet
│   └── sites.crd.yaml           # Meant for sites; currently a copy of the old Webapp draft
├── database/ClickHouse/
│   └── ClickHouseOperator.values.yaml  # The ClickHouse operator
├── database/MariaDB/
│   └── MariaDBOperator.values.yaml     # The MariaDB operator
├── database/Postgres/
│   ├── CloudNativePG.values.yaml       # The Postgres operator
│   └── PostGISCluster.yaml      # PostGIS cluster (30Gi), applied by hand
├── database/Redis/
│   └── RedisOperator.values.yaml       # The Redis operator
├── k3s-config/README.md         # Placeholder: the installer generates K3s's configuration
├── operators/cirrus/            # Cirrus: the WebApplication CRD, its RBAC, Deployment and webhook route
├── mq/
│   ├── RabbitMQ/                # The RabbitMQ operators, vendored at pinned versions
│   └── nats/README.md           # Placeholder for NATS: nothing deployed
├── networking/
│   ├── cilium/
│   │   ├── Cilium.values.yaml   # Cilium Helm values
│   │   └── gateway/             # The community-cloud namespace and cc-letsencrypt-web-gateway, made by the gateway bundle
│   └── tailscale/               # The tailscale-operator package's values, and a Tailscale proxy applied by hand
├── storage/                     # Storage infrastructure
│   ├── StorageClass/            # cc-local-ssd-fast (default) and cc-local-ssd-sata
│   ├── TopoLVM/
│   │   └── TopoLVM.values.yaml  # TopoLVM values, and the device classes
│   ├── SeaweedFS/
│   │   ├── SeaweedFSOperator.values.yaml  # The SeaweedFS operator's Helm values
│   │   ├── SeaweedFS.namespace.yaml  # Its namespace, labelled for the cluster Gateway
│   │   ├── SeaweedFS.yaml            # The SeaweedFS cluster, and which namespaces may keep buckets
│   │   └── SeaweedFS.network.yaml    # S3 on values.domain.storage
│   └── README.md
└── values.example.yaml          # The values the templates read
```

### Custom Resource Definitions

| CRD | Scope | Purpose |
|---|---|---|
| `WebApplication` (`webapp`) | Namespace | An application and what it needs — Deployment, Service, a database in the namespace's own Postgres, a SeaweedFS bucket, a RabbitMQ vhost, routes on the cluster Gateway, migrations — rolled out from GitLab pipelines |

`WebApplication` is run by Cirrus, in `operators/cirrus`, and installed
by the `cirrus` package; its CRD is generated from Cirrus's Rust types
into `k8s/operators/cirrus/Cirrus.crd.yaml`. See
[operators/cirrus](../operators/cirrus/README.md).

`sites.crd.yaml` is meant to define a cluster-scoped `Site` for
multi-site configuration, but is still a copy of the old Webapp draft,
and nothing applies it. The scratch `WebappController` sketch in
`installer/src/runners/scratch/controller/` is superseded by Cirrus.

### Application Details

#### Twenty CRM (`apps/twenty/`)

Open-source CRM, installed by the `twenty` package, on cc-postgres, the
shared Redis and a SeaweedFS bucket:

| File | Purpose |
|---|---|
| `Twenty.yaml` | Server (migrates as it starts, `/healthz` probes) and worker deployments, and the Service |
| `Twenty.database.yaml` | CloudNativePG `Database` for the `twenty_crm` database |
| `Twenty.storage.yaml` | Its SeaweedFS bucket (20 Gi quota), user and keys |
| `Twenty.config.yaml` | Its settings: server URL, bucket, mail |
| `Twenty.network.yaml` | ListenerSet on the cluster Gateway, route and HTTPS redirect |

#### Authentik (`apps/authentik/`)

Authentication provider, installed by the `authentik` package (chart
2026.11.1, pinned, which runs the Authentik of the same version), with Postgres in cc-postgres and files in SeaweedFS.
A cluster on an older Authentik gets there one release line at a time, after a backup of its database:
[Upgrading Authentik](../k8s/apps/README.md#upgrading-authentik).
The cluster's API server trusts it too, for Headlamp and kubectl:

| File | Purpose |
|---|---|
| `Authentik.values.yaml` | Helm values — Postgres integration, S3 storage, mail |
| `Authentik.database.yaml` | CloudNative-PG `Database` CRD |
| `Authentik.storage.yaml` | Its SeaweedFS bucket (20 Gi quota), user and keys |
| `Authentik.network.yaml` | ListenerSet on the cluster Gateway, route and HTTPS redirect |
| `Authentik.config.yaml` | The typefaces its pages are set in |
| `Authentik.blueprint.yaml` | Authentik blueprint for its name and look — not a manifest |
| `Authentik.recovery.blueprint.yaml` | Authentik blueprint for password reset by email, which never mails an administrator — not a manifest |
| `Authentik.notifications.blueprint.yaml` | Authentik blueprint for who is told when sign in is probed — not a manifest |
| `Authentik.secondfactor.blueprint.yaml` | Authentik blueprint that has administrators set up a second factor as they sign in — not a manifest |

Resetting a password, getting an administrator back in from inside the
cluster, their second factor, and what they are told about are in
[the applications' README](../k8s/apps/README.md#authentik-authentik).

#### Lago (`apps/lago/`)

Billing: plans, subscriptions, usage and invoices. Lago has no OpenID
Connect, so it keeps its own accounts, with sign up switched off. The
`lago` package or bundle installs it, and the `redis-operator` and
`seaweedfs` packages with it:

| File | Purpose |
|---|---|
| `Lago.yaml` | API (migrations in an init container), worker, and clock (1 replica, `Recreate`) |
| `Lago.front.yaml` | The web app |
| `Lago.pdf.yaml` | Gotenberg, which renders invoices as PDFs |
| `Lago.database.yaml` | Its role and database in cc-postgres |
| `Lago.bucket.yaml` | Its SeaweedFS bucket for PDFs, exports and logos, and keys to only that |
| `Lago.config.yaml` | Its environment, the web app's, and an initializer that serves files through the API |
| `Lago.network.yaml` | ListenerSet on the cluster Gateway for the web app and the API, and their routes |

#### Documenso (`apps/documenso/`)

Document signing, signed into through Authentik over OpenID Connect,
with passwords switched off. The `documenso` package or bundle
installs it:

| File | Purpose |
|---|---|
| `Documenso.yaml` | The application (1 replica), with its signing certificate mounted |
| `Documenso.database.yaml` | Its CloudNative-PG role and `Database` — documents are stored there too |
| `Documenso.config.yaml` | Its environment |
| `Documenso.network.yaml` | ListenerSet on the cluster Gateway, and its routes |
| `Documenso.blueprint.yaml` | Authentik blueprint for its client — not a manifest |

#### Methods (`apps/methods/`)

Projects and work items, for people and their bots, signed into
through Authentik over OpenID Connect with passwords switched off.
Bots connect to its MCP endpoint with access tokens. The `methods`
package or bundle installs it:

| File | Purpose |
|---|---|
| `Methods.yaml` | The application (1 replica): its web app, API and MCP endpoint on one port |
| `Methods.database.yaml` | Its CloudNative-PG role and `Database` |
| `Methods.storage.yaml` | Its SeaweedFS bucket, user and keys, for attachments |
| `Methods.config.yaml` | Its environment |
| `Methods.network.yaml` | ListenerSet on the cluster Gateway, and its routes |
| `Methods.blueprint.yaml` | Authentik blueprint for its client — not a manifest |

#### Swetrix (`apps/swetrix/`)

Web analytics without cookies, signed into through Authentik over
OpenID Connect and no other way. What it keeps is in `cc-clickhouse`,
from the `clickhouse-operator` package. The `swetrix` package or bundle
installs it:

| File | Purpose |
|---|---|
| `Swetrix.yaml` | The API and the web interface (1 replica each) |
| `Swetrix.config.yaml` | Their environment |
| `Swetrix.network.yaml` | ListenerSet on the cluster Gateway, and its routes |
| `Swetrix.blueprint.yaml` | Authentik blueprint for its client — not a manifest |

#### Forgejo (`apps/forgejo/`)

Source control: git repositories, with issues, pull requests and
package registries, signed into through Authentik over OpenID Connect.
Git goes over HTTPS, with an access token for a password, or over SSH
on port 1337. The `forgejo` package or bundle installs it:

| File | Purpose |
|---|---|
| `Forgejo.yaml` | The application (1 replica): its web interface, API and git over HTTPS on one port |
| `Forgejo.database.yaml` | Its CloudNative-PG role and `Database` |
| `Forgejo.storage.yaml` | Its volume, for repositories, and its SeaweedFS bucket, user and keys, for everything else |
| `Forgejo.config.yaml` | Its app.ini, as environment variables |
| `Forgejo.provision.yaml` | The script its first container runs: migrations, the first administrator, the sign in through Authentik |
| `Forgejo.network.yaml` | ListenerSet on the cluster Gateway, and its routes |
| `Forgejo.blueprint.yaml` | Authentik blueprint for its client — not a manifest |

#### ProjectSend (`apps/projectsend/`)

File sharing with clients, signed into through Authentik over OpenID
Connect. It runs on MySQL alone, so its database is in `cc-mariadb`,
from the `mariadb-operator` package, and its files are on a TopoLVM
volume or in a SeaweedFS bucket, as `values.projectsend.storage` says.
The `projectsend` package or bundle installs it:

| File | Purpose |
|---|---|
| `ProjectSend.yaml` | The application (1 replica), and a first container that writes its settings |
| `ProjectSend.database.yaml` | Its `Database`, `User` and `Grant` in cc-mariadb |
| `ProjectSend.storage.yaml` | Its volume, or its SeaweedFS bucket and keys to only that |
| `ProjectSend.config.yaml` | Its environment |
| `ProjectSend.provision.yaml` | What points it at Authentik, and at the bucket, as it starts |
| `ProjectSend.network.yaml` | ListenerSet on the cluster Gateway, and its routes |
| `ProjectSend.blueprint.yaml` | Authentik blueprint for its client — not a manifest |

#### Mattermost (`apps/mattermost/`)

Chat, installed by the `mattermost` package through the Mattermost operator (the `mattermost-operator` package, in `community-cloud`), on cc-postgres and a SeaweedFS bucket:

| File | Purpose |
|---|---|
| `Mattermost.yaml` | Mattermost installation (100 users, 1 replica, v10.11.19), external database and file store |
| `Mattermost.values.yaml` | Operator Helm values (chart 1.0.5, operator v1.25.4) |
| `Mattermost.database.yaml` | CloudNative-PG `Database` CRD |
| `Mattermost.storage.yaml` | Its SeaweedFS bucket (30 Gi quota), user and keys |
| `Mattermost.network.yaml` | Service, ListenerSet and routes on the cluster Gateway |

#### Headlamp (`apps/headlamp/`)

Cluster web UI, installed by the `headlamp` package (chart 0.46.0) into `community-cloud`.
People sign in through Authentik over OpenID Connect, and Headlamp
uses their token with the API server, which the installer starts
trusting Authentik's tokens when the package is enabled (re-run the
`k3s` bundle on an existing cluster's servers). Headlamp has no bundle
of its own; `helm-charts` installs it:

| File | Purpose |
|---|---|
| `Headlamp.values.yaml` | Helm values: OpenID Connect, the plugins mounted, no permissions of its own |
| `Headlamp.blueprint.yaml` | Authentik blueprint for its client — not a manifest |
| `Headlamp.plugins.yaml` | Community Cloud's plugins, a ConfigMap each |
| `Headlamp.rbac.yaml` | cluster-admin for `authentik:<clusterAdminGroup>` |
| `Headlamp.network.yaml` | ListenerSet on the cluster Gateway, route and HTTPS redirect |

`headlamp/plugins/` at the top of the repository holds Community
Cloud's own Headlamp plugins, `cc-cumulus-theme` and
`cc-storage-explorer`. `bun run build:plugins` builds them, and the
installer carries the builds, under `headlamp-plugins/<name>/`.

#### Meteorologist (`apps/meteorologist/`)

Community Cloud's own web interface, from `ui/meteorologist`, installed
by the `meteorologist` package into `community-cloud`. Like Headlamp,
people sign in through Authentik and it uses their token with the API
server, which trusts its client, `meteorologist`, once the package is
enabled and the `cluster-sign-in` bundle has run:

| File | Purpose |
|---|---|
| `Meteorologist.yaml` | Deployment and Service, with no ServiceAccount token, and the image pinned |
| `Meteorologist.blueprint.yaml` | Authentik blueprint for its client — not a manifest |
| `Meteorologist.network.yaml` | ListenerSet on the cluster Gateway, route and HTTPS redirect |

Its Office page lists the office applications from the record each
package's install leaves in `community-cloud`, and shows a cluster
admin each one's administrator password on request. See
`ui/meteorologist/README.md`.

#### Picoclaw (`apps/picoclaw/`)

AI agent with a web console, installed by the `picoclaw` package
behind an Authentik gate:

| File | Purpose |
|---|---|
| `Picoclaw.yaml` | The agent and console (1 replica, `Recreate`), and their Service |
| `Picoclaw.config.yaml` | The configuration it starts with, copied to its volume once |
| `Picoclaw.storage.yaml` | Its home volume |
| `Picoclaw.network.yaml` | ListenerSet on the cluster Gateway, and a route to its gate |

### Storage Architecture

| Layer | Technology | Details |
|---|---|---|
| **Local SSD** | TopoLVM | Default StorageClass `cc-local-ssd-fast`, XFS, Retain policy, WaitForFirstConsumer |
| **Object** | SeaweedFS | S3-compatible, run by the SeaweedFS operator: one master, volume server, filer and S3 gateway unless `storage.objectStorage` asks for more masters, volume servers (one per node) and copies, `seaweed-s3:8333` inside the cluster and `values.domain.storage` outside, for signed links; data volume sized from `storage.allocations.objectStorageGb`; buckets and keys per application |

TopoLVM device classes: `ssd` (cc-ssd-vg), `ssd-sata` (cc-ssd-sata-vg), `ssd-cache` (cc-ssd-cache-vg), `hdd` (cc-hdd-vg).

### Database Services

| Service | Technology | Namespace | Storage |
|---|---|---|---|
| cc-postgres | CloudNative-PG (PostgreSQL 18 + PostGIS 3.6) | cc-office | `storage.allocations.databaseGb` (30Gi by default) on cc-local-ssd-fast |
| postgis | CloudNative-PG (PostgreSQL 18 + PostGIS 3.6) | default | 30Gi cc-local-ssd-fast — applied by hand, no package installs it |
| Redis | Opstree Operator (v7.0.15) | cc-office | 5Gi cc-local-ssd-fast |
| RabbitMQ | RabbitMQ Cluster Operator (2.23.1) | cc-office | 5Gi cc-local-ssd-fast |

---

## Configuration

### The configuration file

A cluster is described by one JSON file, conventionally
`cc.config.json` — nodes, networking, storage, packages, plugins,
registries, template values, mail, DNS and pipelines. It holds secrets
(the cluster token, registry passwords, a Nebula API key, mail
passwords, DNS credentials) and is gitignored as `*.config.json`.

**The full reference is in [installer/README.md](../installer/README.md#configuration)**,
which documents every key the installer reads. A sketch:

```jsonc
{
  "k3s": { "token": "a-long-shared-secret" },
  "values": { "adminEmail": "you@example.com", "domain": { "main": "example.com" } },
  "network": {
    "gateway": { "mode": "port-forward", "addresses": ["192.168.1.240-192.168.1.250"] }
  },
  "packages": { "cert-manager": true, "cloudnative-pg": true },
  "nodes": [
    {
      "name": "server-1",
      "address": "server-1.local",
      "username": "kyle",
      "type": "server",
      "gateway": true,
      "roles": ["worker", "storage-local"],
      "region": "eur",
      "zone": "eur-de-1"
    }
  ]
}
```

Build one with `community-cloud` and no arguments, and check it with
`community-cloud preflight cc.config.json` before installing anything.

### Node Roles

| Role | Purpose |
|---|---|
| `gateway` | Public ingress nodes with stable IPs |
| `lighthouse` | Nebula lighthouses, which nodes on other networks find each other through |
| `worker` | General-purpose workload nodes |
| `worker-gpu` | GPU-equipped AI/ML inference nodes |
| `storage-local` | TopoLVM CSI node/lvmd nodes |
| `storage-distributed`, `storage` | Distributed storage nodes |

### Packages

Enabled under `packages` in the configuration: `cert-manager`,
`cloudnative-pg`, `topolvm`, `seaweedfs`, `redis-operator`, `headlamp`,
`rabbitmq-operator`, `mariadb-operator-crds`, `mariadb-operator`, `clickhouse-operator`,
`tailscale-operator`, `twenty`, `lago`, `documenso`, `mattermost`,
`picoclaw`, `projectsend`. Authentik comes from a plugin rather than this list. See
[`packages`](../installer/README.md#packages).

### AI Inference

- **Local models** on a node's GPU (`k8s/ai/Models/`), in `cc-ai`: an AMD
  Ryzen AI Max (gfx1151), or an NVIDIA card with 8 GB or 16 GB
- llama-swap in front of llama.cpp servers (Vulkan on AMD, CUDA on
  NVIDIA) on each node with a card, loading and unloading models to fit
  its GPU, and a router llama-swap in front of every node's: one
  OpenAI-compatible endpoint for every model on every node
  (`Models.router.yaml`)
- A model list for each card's memory, as a ConfigMap
  (`Models.config.yaml`, `Models.config.nvidia-8gb.yaml`,
  `Models.config.nvidia-16gb.yaml`); weights are kept on its volume
  (`Models.volume.yaml`)
- Its card as `amd.com/gpu` or `nvidia.com/gpu`, from the device plugin
  the `amd` or `nvidia` bundle installs; not privileged, and not on the
  host's network or IPC
- Offered to `cc-office` as the `models` ServiceOffering, at `/v1`
  (`Models.service.yaml`)
- Applied by the `local-ai` bundle, run by name against each node with
  a card, which chooses that node's model list and adds it to the
  router: `run-bundle local-ai`

---

## Deployment Order

`community-cloud install` runs all of it, as one pipeline: `preflight`,
`base`, `network`, `gpu`, `registries`, `lvm`, `k3s`, `nodeLabels`,
`build-node`, `placement`, `cluster-dns`, `cilium`, `gateway`, `helm`,
`nvidia`, `amd`,
`helm-charts`, `dns`, `cluster`.
In stages:

1. **Prepare nodes** — preflight checks, packages, kernel networking,
   GPU detection, registry credentials, volume groups
2. **K3s** — the servers, then the agents, then each node's labels,
   then which region each placed namespace runs in
3. **Networking** — the Gateway API resources → Cilium → the cluster
   Gateway (the `gateway` bundle)
4. **GPUs** — NVIDIA's runtime and device plugin, on clusters with NVIDIA
   hardware (the `nvidia` bundle), and AMD's device plugin, on clusters
   with AMD hardware (the `amd` bundle)
5. **Charts** — the `helm-charts` bundle, dependencies first:
   cert-manager and its ClusterIssuer → TopoLVM → SeaweedFS →
   CloudNativePG and cc-postgres → Redis and RabbitMQ → Authentik → the
   applications, each with its own ListenerSet on the cluster Gateway
6. **DNS and record-keeping** — ExternalDNS for the routed hostnames,
   then the configuration recorded in the cluster

---

## Design documents

| Document | What it covers |
|---|---|
| [Plugins](plugins.md) | Packaging commands, manifests and charts as loadable plugins — the seams in the installer, single-file distribution, and the trust model. Mostly built; it says at the top what isn't. |
| [Builds](builds.md) | Building images on the cluster's Forgejo: how the per-namespace builder works, the risk a build carries, and keeping builds on a node of their own. |
| [GitLab tokens](gitlab-tokens.md) | Which kind of GitLab token a namespace should deploy with, the exact scopes, permissions and role for each, and what each refusal means. |

---

## Tech Stack

| Category | Technology |
|---|---|
| **Runtime** | Bun (installer), K3s (Kubernetes) |
| **Language** | TypeScript, YAML |
| **CLI** | Commander.js, Inquirer |
| **SSH** | node-ssh |
| **Storage** | TopoLVM, SeaweedFS |
| **Networking** | Cilium (CNI, Gateway API, load balancer IPAM), cert-manager, Nebula, Tailscale |
| **Databases and queues** | CloudNative-PG, MariaDB (its operator), ClickHouse (Altinity), Redis (Opstree), RabbitMQ |
| **AI** | llama-swap and llama.cpp (AMD GPU), the NVIDIA and AMD device plugins |
| **Apps** | Authentik, Twenty CRM, Lago, Documenso, Mattermost, Methods, ProjectSend, Headlamp, Picoclaw |
| **Dev** | Vagrant (3x Ubuntu 24.04 VMs with 3x 25GB disks) |
