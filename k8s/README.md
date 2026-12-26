# Community Cloud Kubernetes Manifests

The manifests and Helm values that make up a Community Cloud cluster.

Most files here are templates. They're written the way Helm charts are
— `{{ .Values.domain.main }}` and so on — and rendered against a
Community Cloud configuration before being applied. `k8s/values.example.yaml`
shows the shape those values take; the real ones come from
`cc.config.json`. See the [installer README](../installer/README.md#configuration).

Almost nothing here needs to be applied by hand: the installer applies
each file as part of the bundle or package it belongs to. The
exceptions, which nothing applies yet, are `crd/`,
`database/Postgres/PostGISCluster.yaml`, `ai/Models/` and
`networking/tailscale/Tailscale.proxy.yaml`.

To see one as it would be applied, or what the installer carries:

```bash
community-cloud run-template embed://networking/cilium/gateway/Gateway.yaml cc.config.json --dry-run
community-cloud list-embedded            # everything the installer carries
```

Leave out `--dry-run` and `run-template` applies the file, with
whatever kubeconfig this machine has.

The directory is compiled into the installer binary, so a released
executable can apply any of it on a machine that has never seen this
repository. What's carried is every `.yaml` and `.yml` file, and
everything under `nodes/`, whose files are written onto a node under
whatever name the program reading them expects. A file of another kind
anywhere else isn't carried: put it under `nodes/`, or add its
directory to `EMBED_DIRECTORIES` in
`installer/src/util/embeddedDatabase.ts`.

## Naming

A file called `Thing.values.yaml` is Helm values for a chart. Anything
else is a manifest applied with `kubectl`. Where an application needs
several pieces, they're split by what they are — `.database.yaml`,
`.storage.yaml`, `.config.yaml`, `.network.yaml` — so they can be read
one at a time.

## Directory structure

```
k8s/
├── ai/Models/         # Large language model serving
├── apps/              # The applications a cluster runs
│   ├── authentik/     # Identity provider
│   ├── documenso/     # Document signing
│   ├── forgejo/       # Source control
│   ├── headlamp/      # Kubernetes UI
│   ├── lago/          # Billing
│   ├── mattermost/    # Team chat
│   ├── meteorologist/ # Community Cloud's web interface
│   ├── methods/       # Projects, for people and bots
│   ├── office/        # The cc-office namespace and its shared pieces
│   ├── picoclaw/      # AI agent
│   ├── projectsend/   # File sharing
│   ├── swetrix/       # Web analytics
│   └── twenty/        # Twenty CRM
├── certs/             # cert-manager and the cluster's issuer
├── crd/               # Community Cloud's own custom resources
├── database/          # The operators' values: Postgres/ for CloudNativePG, ClickHouse/, MariaDB/, Redis/
├── k3s-config/        # Placeholder: the installer generates K3s's configuration
├── nodes/             # Files written onto nodes as they are: apparmor/ for build nodes
├── operators/         # Community Cloud's own operators: Cirrus
├── monitoring/        # Prometheus, Alertmanager and Grafana
├── mq/                # Message queues: the RabbitMQ operators, and a placeholder for NATS
├── networking/        # CNI, the Gateway API, the mesh
│   ├── cilium/        # Cilium, and gateway/ with the cluster Gateway
│   └── tailscale/
├── storage/           # Local and object storage
│   ├── SeaweedFS/
│   ├── StorageClass/
│   └── TopoLVM/
└── values.example.yaml # The shape of the values templates read
```

## Networking (`networking/`)

| File | What it is |
|---|---|
| `cilium/Cilium.values.yaml` | Cilium's Helm values. The CNI, the kube-proxy replacement, the Gateway API implementation and the load balancer IP management all come from here. |
| `coredns/CoreDNS.yaml` | The cluster's DNS, in place of K3s's: a CoreDNS for each zone the nodes are in, held to one a zone, behind the `kube-dns` Service on the address K3s gives pods. The Service asks for lookups to stay in the asker's zone, which `loadBalancer.serviceTopology` in Cilium's values makes Cilium follow. Applied by the `cluster-dns` bundle. |
| `cilium/gateway/Gateway.namespace.yaml` | `community-cloud`, for what runs the cluster: the Gateway, operators without a namespace of their own, and Headlamp. Labelled so Headlamp's ListenerSet may attach. |
| `cilium/gateway/Gateway.yaml` | The cluster's Gateway, `cc-letsencrypt-web-gateway`, served by Cilium's Envoy. Made by the `gateway` bundle, after its namespace. Uses `allowedListeners` so only namespaces labelled `whereWereGoing=weDontNeedRoads` may attach listeners. |
| `policies/Platform.policy.yaml` | Two policies for the whole cluster, applied with Cilium: the platform's namespaces (`community-cloud`, cert-manager's, the operators') are reached by one another, the Gateway, the nodes and the API server, and by no tenant's pod; `kube-system` the same, apart from DNS, which every pod asks. A pod labelled `network.community-cloud.technology/policy: own` is left to a policy of its own. |
| `tailscale/Tailscale.values.yaml` | The Tailscale operator's Helm values, for the `tailscale-operator` package. |
| `tailscale/Tailscale.proxy.yaml` | A Tailscale ingress ProxyGroup, for reaching cluster services over a tailnet. Needs the `tailscale-operator` package, and is applied by hand. |

Cilium replaces a good deal of what K3s ships with. The installer
starts K3s with `--disable=traefik --disable=servicelb`, and without
its CoreDNS, which `coredns/CoreDNS.yaml` replaces. It installs the
Gateway API resources itself at a pinned version, and then installs
Cilium — in that order, because Cilium's operator builds its Gateway
API controller once at startup from whatever it finds then.

The Gateway itself has only a placeholder listener, since a Gateway has
to have one. Each application brings its own HTTPS listeners, and their
Let's Encrypt certificates, in a ListenerSet attached to it.

## Certificates (`certs/`)

| File | What it is |
|---|---|
| `CertManager.values.yaml` | cert-manager's Helm values. |
| `ClusterIssuer.yaml` | `cc-lets-encrypt`, the Let's Encrypt issuer every application's certificate comes from. Applied by the `cert-manager` package. |

## Storage (`storage/`)

| File | What it is |
|---|---|
| `TopoLVM/TopoLVM.values.yaml` | TopoLVM's Helm values, and the source of truth for the device classes. |
| `StorageClass/cc-local-ssd-fast.yaml` | The cluster default: XFS on the `ssd` device class, `Retain`, expandable. |
| `StorageClass/cc-local-ssd-sata.yaml` | The same on `ssd-sata`. |
| `SeaweedFS/SeaweedFS.namespace.yaml` | Its namespace, labelled for the cluster Gateway. |
| `SeaweedFS/SeaweedFS.yaml` | The SeaweedFS cluster the operator runs, and which namespaces may keep buckets in it. |
| `SeaweedFS/SeaweedFS.network.yaml` | S3 on `values.domain.storage`, for signed links. |

See [storage/README.md](./storage/README.md).

## Applications (`apps/`)

See [apps/README.md](./apps/README.md).

## Custom resources (`crd/`)

| File | What it is |
|---|---|
| `sites.crd.yaml` | Meant to become a `Site`, a physical location and what runs there. Still a copy of the old WebApp draft. |

Nothing applies it yet, and nothing reconciles it.

## Operators (`operators/`)

Community Cloud's own operators, as the installer applies them.

| Directory | What it is |
|---|---|
| `cirrus/` | Cirrus: the `WebApplication` CRD (generated from `operators/cirrus`; don't edit it by hand), its RBAC, its Deployment, and the route GitLab's webhooks arrive on, at `values.domain.cirrus`. Installed by the `cirrus` package. |

## Databases (`database/`)

| File | What it is |
|---|---|
| `Postgres/CloudNativePG.values.yaml` | CloudNativePG's Helm values. |
| `ClickHouse/ClickHouseOperator.values.yaml` | The ClickHouse operator's Helm values. |
| `MariaDB/MariaDBOperator.values.yaml` | The MariaDB operator's Helm values. |
| `Redis/RedisOperator.values.yaml` | The Redis operator's Helm values. |
| `Postgres/PostGISCluster.yaml` | A CloudNativePG cluster with PostGIS, in `default`. Applied by hand; the applications' `cc-postgres` is in `apps/office/`. |

Every operator the installer runs prefers a node with an API server:
these four, cert-manager, the RabbitMQ and SeaweedFS operators, the
Prometheus operator, Cilium's, Tailscale's and Cirrus. An operator
holds a lease in the API server and restarts when it can't renew it,
so on a cluster with nodes far apart one that lands a long way from
the API server restarts with every blip in the link. It's a
preference, so a control plane with no room changes nothing. The
Mattermost operator is the exception: its chart has no setting for
it.

CloudNativePG is used for every Postgres in the cluster, including the
ones charts would otherwise bundle themselves. One way of running
Postgres is easier to back up, upgrade and reason about than four.

## AI workloads (`ai/`)

| File | What it is |
|---|---|
| `Models/Models.namespace.yaml` | `cc-ai`, for back-end AI services. |
| `Models/Models.volume.yaml` | Where a node's downloaded weights are kept. |
| `Models/Models.config.yaml` | llama-swap's configuration for an AMD Ryzen AI Max: which models there are, how each is started, and how much of the GPU each takes. |
| `Models/Models.config.nvidia-16gb.yaml`, `Models/Models.config.nvidia-8gb.yaml` | The same, for an NVIDIA card with 16 GB or 8 GB. |
| `Models/Models.yaml` | llama-swap and llama.cpp for Vulkan, on an AMD GPU. |
| `Models/Models.nvidia.yaml` | llama-swap and llama.cpp for CUDA, on an NVIDIA card. |
| `Models/Models.node.yaml` | The Service in front of one node's llama-swap, with the models on it for the router. |
| `Models/Models.router.yaml` | The router: a llama-swap with no models, sending each request on to the node with the model. |
| `Models/Models.service.yaml` | The `models` Service in front of the router, and the `models` ServiceOffering shared with `cc-office`. |

Applied together by the installer's `local-ai` bundle, run against
each node with a card, after the `amd` or `nvidia` bundle has: it
chooses the Deployment and model list for that card, names them all
`models-<node>`, pins the Deployment to that node, and writes the
router's list of nodes. They're templates of values the bundle works
out (`.Values.localAi`), so apply them with the bundle rather than
`run-template`. Every model on a node shares that node's pod, which has
the card: llama-swap
starts a model's server the first time it's asked for, keeps loaded as
many as fit its capacity pool, and stops the ones in the way. Adding or
changing a model is an edit to the ConfigMap, which llama-swap reloads
without a restart.

The pod asks for its card as `amd.com/gpu`, which is all that places
it: only a node with a card AMD's device plugin has found offers one.
The plugin passes the card's device nodes in, so the pod isn't
privileged and isn't on the host's network or IPC. A Secret
`hf-token-secret` in `cc-ai` with a Hugging Face token under `token`
is only needed for gated models. It's written for a Ryzen AI Max
(gfx1151), whose GPU uses the node's RAM: its memory request depends
on how that's split, which the manifest explains.

It isn't a package yet. That would want a way for the configuration to
supply the Hugging Face token, since the installer only generates
secrets, a choice of model and of an image built for the cluster's
card, and somewhere to say which applications need a GPU.

`NvidiaDevicePlugin/NvidiaDevicePlugin.values.yaml` is the Helm values
for NVIDIA's device plugin, which makes `nvidia.com/gpu` something a
pod can ask for. The `nvidia` bundle installs it.

`AmdDevicePlugin/AmdDevicePlugin.values.yaml` is the same for AMD's,
which makes `amd.com/gpu` something a pod can ask for. The `amd` bundle
installs it.

## Applying in order

Some of this depends on the rest of it. Broadly:

1. **Cilium**, before anything expects a network
2. **Gateway API resources and the Gateway**, before anything expects an address
3. **cert-manager and the ClusterIssuer**, before anything expects a certificate
4. **TopoLVM and the StorageClasses**, before anything expects a volume
5. **CloudNativePG**, before anything expects a database
6. **Applications**

`community-cloud install` does all of it in this order: the `cilium`
bundle installs the Gateway API resources and then Cilium, the
`gateway` bundle makes the Gateway, and `helm-charts` installs every
configured package — cert-manager, TopoLVM, CloudNativePG, the
applications — in dependency order.
