# Community Cloud Installer

The Community Cloud Installer is a command-line interface (CLI) tool designed to simplify the deployment and configuration of K3s clusters across multiple nodes and sites. Whether you're setting up a single-site environment or managing a distributed multi-site infrastructure, this installer provides an automated, reliable way to get your cluster up and running.

## Key Features

- **Multi-Node, Multi-Site Deployment**: Seamlessly configure K3s across multiple nodes and sites with minimal manual intervention.
- **Automatic Storage Configuration**: The installer automatically sets up and configures storage solutions using [TopoLVM](https://github.com/topolvm/topolvm), providing dynamic volume provisioning and snapshot capabilities tailored to your cluster's needs.
- **Database Support**: PostgreSQL through CloudNativePG, as one shared `cc-postgres` cluster the applications each get a role and a database in.
- **Cross-Site Networking**: Nodes on different networks reach each other over a [Nebula](https://github.com/slackhq/nebula) mesh, managed through Defined Networking, so a cluster can span several sites.
- **Scalable Architecture**: Easily scale your cluster by adding more nodes or sites as your requirements grow.

## Use Cases

- Deploying a multi-node K3s cluster for edge computing environments
- Setting up a distributed cluster across multiple physical locations
- Configuring GPU-enabled nodes for machine learning workloads
- Establishing secure cross-site communication for hybrid cloud setups

## Getting Started

Install it with [Homebrew](https://brew.sh), on macOS or Linux:

```bash
brew install mellow-technology/tap/community-cloud
```

`brew upgrade community-cloud` moves to a newer release. Or download the
archive for your machine, Windows and Alpine included, from the
[releases](https://github.com/Mellow-Technology/community-cloud/releases),
and unpack it: a `.tar.gz` holding the one executable, or a `.zip` on
Windows.

Build a configuration and check it, then install:

```bash
community-cloud                              # build a configuration
community-cloud preflight cc.config.json     # check it could work
community-cloud install cc.config.json       # build the cluster
community-cloud doctor cc.config.json        # ask the cluster how it's doing
```

For how the pieces fit together, see the [documentation index](../docs/index.md).

## What you need

Memory, by what a node does:

| Node | Minimum | Recommended | What it carries |
|---|---|---|---|
| **Server** (control plane) | 8 GB | 12–16 GB | K3s, and the platform's services (networking, storage, sign in, monitoring, Postgres, Meteorologist, Cirrus), plus applications |
| **Agent** | 4 GB | 8 GB | K3s's agent and the per-node parts of networking and storage, plus applications |

- **The minimums.** A single server at the minimum runs the platform with little room for anything else: enough to try Community Cloud out. An agent at the minimum takes a few small applications.
- **The recommended figures** leave room for applications, the page cache that Postgres and object storage live on, and spikes. Take the top of the server's range (16 GB) if you're installing office applications beyond the defaults, such as Twenty, Mattermost or Documenso. They take about 1 GB each.
- **Local models** (the `local-ai` bundle and the models service) need their own memory, on top of a node's tier: as much as the models they load. The service sets aside about 8 GB today.
- **A build node** (the `build` role; see [Builds](../docs/builds.md)) runs only builds. Size it as an agent, by how big your builds are: 8 GB is a comfortable start.
- **Several servers** each carry their share of the platform, so each still wants the server tier.

These are estimates from a running cluster, not yet measured on a fresh install (CC-99). Postgres and object storage grow with what's kept in them.

## Configuration

Everything the installer does comes from one JSON file, conventionally
`cc.config.json`. Every command takes its path:

```bash
community-cloud preflight cc.config.json
community-cloud run-bundle k3s phoenix cc.config.json
community-cloud doctor cc.config.json
```

You don't have to write it by hand. `community-cloud` with no
arguments walks through building one, and can edit an existing file:

```bash
community-cloud                      # build or edit a configuration
community-cloud configure --section nodes
community-cloud configure --all      # every section in turn, not the menu
```

**The file holds secrets** — the cluster token, registry passwords, a
Nebula API key, mail passwords, DNS provider credentials — so it's
gitignored here as `*.config.json`. What the
installer records *in* the cluster has those stripped out; see
[Secrets in commands](#secrets-in-commands).

What the file can hold is described by a JSON Schema,
[`cc.config.schema.json`](cc.config.schema.json). Point the file at it
with `"$schema"`, as the example below does, and an editor will
complete keys, explain them, and flag mistakes as you type. The path is
relative to the configuration file. Preflight, `install` and
`add-node` refuse what the schema rules out, and they and the doctor
warn about keys it doesn't know, so nothing depends on the editor (see
[Checking a configuration](#checking-a-configuration)).

### A small complete example

```jsonc
{
  "$schema": "./installer/cc.config.schema.json",

  "k3s": { "token": "a-long-shared-secret" },

  "values": {
    "adminEmail": "you@example.com",
    "domain": { "main": "example.com" }
  },

  "network": {
    "congestionControl": "bbr",
    "gateway": {
      "mode": "port-forward",
      "addresses": ["192.168.1.240-192.168.1.250"]
    }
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

### `nodes`

The only required section. Each entry is one machine.

| Key | Meaning |
|---|---|
| `name` | What to call it. Also how it registers in the cluster, when it can be a DNS label. |
| `displayName` | What to print it as, when that isn't its `name`: `"Mamoru (Bangkok)"` for `mamoru-bkk`. Only what the installer prints changes. On the command line, and everywhere else, the node is still its `name`. |
| `address` | How to reach it over SSH. Often an alias from `~/.ssh/config` rather than a name DNS knows. |
| `type` | `server` or `agent`. Exactly one node should be a `server`. |
| `username` | The SSH user. Needs passwordless sudo to root for any command, not just some, and without `requiretty` — preflight and the doctor both check. |
| `keyFile` | A private key path. Otherwise the usual `~/.ssh` keys and your agent are tried. |
| `port` | SSH port, when it isn't 22. |
| `apiAddress` | Where *other nodes* reach this one's Kubernetes API, when that differs from `address`. A bastion or port forward gets you to a node without being a name the cluster can use. |
| `nodeName` | What to register as in the cluster, when `name` and `address` can't be DNS labels. `"Mamoru BKK"` and `10.0.0.5` both can't, and a node like that without one stops `preflight`, `install` and `add-node`. |
| `nodeIp` | The address it registers on, which the other nodes reach its pods through. On a cluster using Nebula, its address on the mesh, found on the node; otherwise the address of its default route. See [Nodes across sites](#nodes-across-sites). |
| `nodeExternalIp` | The address it's reached at from outside, such as a gateway's public address. Nothing on a node says which of its addresses is the outside, so K3s can't work this out. |
| `gateway` | `true` if the outside world can reach this node. See `network.gateway`. |
| `roles` | What it's for: `worker`, `worker-gpu`, `storage-local`, `storage-distributed`, `storage`, `gateway`, `lighthouse`. Applied as `node-role.kubernetes.io/<role>` labels, which is what the manifests in `k8s/` select on. |
| `labels` | Anything else worth labelling it with, as key/value pairs. |
| `region`, `zone` | Where it physically is, put on the node as `topology.kubernetes.io/region` and `zone`. Kubernetes spreads workloads across zones, and [`placement`](#placement) keeps a namespace in a region. Region codes are fixed — see `src/topology/regions.ts`. |
| `storage` | Per-node storage settings, overriding the cluster-wide `storage` section. |
| `nebula` | Per-node mesh settings: `role`, `listenPort`, `staticAddresses`, `isLighthouse`, `isRelay`, and `preferredRanges` (the LANs to prefer peers on; found on the node when left out). |

Some roles are worked out rather than written down: a node with an
NVIDIA or AMD GPU gets `worker-gpu`, unless it has the `build` role and
so is kept for builds, and one with `"gateway": true` gets `gateway`.
An Intel card is described in the `gpu.community-cloud.technology`
labels and earns no role, since nothing here installs a device plugin
for it.

### `k3s`

| Key | Default | Meaning |
|---|---|---|
| `token` | — | The cluster token. The server and every agent need the same one. Required. |
| `version` / `channel` | current stable | Pin the K3s release. The doctor reports any node whose kubelet is on a different `version`, such as one the k3s bundle never reached. |
| `clusterCidr` | `10.42.0.0/16` | The pod network. Wants to agree with the Cilium values. |
| `disable` | — | Packaged components to leave out, e.g. `metrics-server`. `traefik`, `servicelb`, `local-storage` and `coredns` are *always* left out whatever this says — Cilium's Envoy serves the Gateway API, Cilium's own IP management hands out load balancer addresses, TopoLVM provisions local volumes, and the installer runs a CoreDNS in every zone ([DNS inside the cluster](#dns-inside-the-cluster)). K3s's local-path provisioner also claims to be the default storage class, and Kubernetes allows only one. |
| `extraServerArgs`, `extraAgentArgs` | — | Anything else to pass through. |
| `podSecurityExemptions` | — | Namespaces Pod Security leaves alone, besides the ones that are always exempt. See [Pod Security](#pod-security). |
| `branding` | — | What Authentik, and the emails the cluster's [mailer](../operators/cirrus/README.md#the-mailer) sends, are called and shown with: `{ "title", "logo", "favicon", "background" }`, each optional. The title is "Community Cloud" unless given. The other three are addresses of images, and one left out is left as Authentik has it. |
| `signInClients` | — | Clients in Authentik, besides Headlamp's and Meteorologist's, whose tokens the API server accepts — `{ "application": "<slug>", "clientId": "<id>" }` each, such as one made for kubectl. See [signing in to the cluster](#signing-in-to-the-cluster). |
| `kubeconfig` | `/etc/rancher/k3s/k3s.yaml` | Where kubectl should look, for a cluster this didn't build. |

Every node's kubelet is given `seccompDefault: true`, in a drop-in at
`/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-community-cloud.conf`.
A `--kubelet-arg` doesn't take, because K3s's own drop-in overrides it.
A pod that names no seccomp profile then gets the container runtime's
default one, rather than none, which would leave it free to make any
system call. The k3s bundle writes the file and restarts K3s when it
changes. The doctor reports a node where it's off. The setting applies only to
containers as they're created, so after changing a node, drain it to
have its pods recreated. A workload that really needs more than the
default sets `seccompProfile` in its own manifest, with a comment
saying why.

#### Pod Security

The API server holds every namespace to Pod Security's `baseline`
unless it's exempt. Pods in those namespaces can't be privileged, use
the host's namespaces or filesystem, or add capabilities beyond a short
list. `restricted` is warned about, so what stands in its way shows up
on `kubectl apply`. The k3s bundle writes the settings to
`/etc/rancher/k3s/pod-security.yaml` on each server, restarting K3s
there when they change, and the doctor checks that a privileged pod is
refused in `default`.

Always exempt are the namespaces holding the node's own plumbing or
models that need capabilities: `kube-system`, `topolvm-system`,
`nvidia-device-plugin`, `community-cloud` and `cc-ai`.
Cirrus runs each namespace's builder in a namespace of its own,
`cirrus-builds-<namespace>`, labelled `privileged`, which nobody else
has a role in.

#### The audit log

Each server's API server keeps a log of who did what through the
Kubernetes API, in `/var/lib/rancher/k3s/server/logs/audit.log`, which
is root's alone. It's what answers "who deleted that" or "what did
that token do" on a cluster other people have roles in.

- Each line says who made a request, what for, on which resource, when,
  and how the API server answered. It never holds what was sent or
  returned, so no Secret's value is written to disk.
- Left out is the cluster talking to itself: kubelets, the control
  plane and service accounts reading and watching, and leases and
  events. What any of them changes is kept, and so is everything a
  person does, reads included.
- The API server rotates it: files of 100 MB, ten of them, kept thirty
  days, so a little over a gigabyte on each server at most.

The policy is `k8s/k3s-config/Audit.policy.yaml`, written to
`/etc/rancher/k3s/audit-policy.yaml` by the k3s bundle, which restarts
K3s on a server the first time, and again whenever the policy changes.
The doctor checks each server is started with it and that the log has
been written to in the last quarter of an hour.

```sh
sudo tail -f /var/lib/rancher/k3s/server/logs/audit.log | jq 'select(.user.username | startswith("authentik:"))'
```

#### Events kept for a day

The API server drops an Event an hour after it's written unless told
otherwise, and every server is started with `event-ttl=24h` instead.
Cirrus records what happens to an application as Events on it: a
migration starting, a rollout finishing, pods beginning to crash loop.
Meteorologist shows them as the application's history, and
`kubectl describe webapplication` lists them. A day is long enough to
ask in the morning what happened overnight.

It's a setting of K3s itself, so a server already running picks it up
the next time the k3s bundle runs on it, which restarts K3s. To keep
them longer or shorter, give `k3s.extraServerArgs` a
`--kube-apiserver-arg=event-ttl=` of its own. Events are no place for
anything that has to last: what's needed for longer belongs in logs.

#### Secrets encrypted in the datastore

Kubernetes keeps a Secret as it's given, readable by anyone who can
read the datastore, which on K3s is a file on the server. So each
server is started with `--secrets-encryption`, and the API server
encrypts every Secret before storing it, with a key K3s makes
(`secretbox`, which takes K3s v1.30.12 or later).

- **What it's for** is the datastore once it's somewhere else: a copy
  of the disk, a backup, a snapshot taken by whoever rents out the
  machine. Someone with root on the running server can read the key
  as easily as the datastore.
- **The key is in
  `/var/lib/rancher/k3s/server/cred/encryption-config.json`**, root's
  alone. A copy of the datastore can't be read without it, so a
  backup of a server has to take both, and is only as private as
  wherever the key is kept.
- **A server that has been running without it** is brought to it by
  the k3s bundle, in the order K3s wants: told to (`k3s
  secrets-encrypt enable`), restarted with the flag, its key made and
  every Secret rewritten (`rotate-keys`, about five a second), and
  restarted again. That's two restarts of the API server, a minute or
  so each on a single server, during which workloads keep running and
  nothing can be changed. Running the bundle again after a step
  failed carries on from where it stopped.
- **It takes a K3s from March 2026 or later** (v1.34.6, v1.35.3) to
  turn on for a server that already holds Secrets. On an older one
  the bundle says so, leaves encryption off and upgrades K3s as
  usual; running it a second time turns it on.
- **Values a Secret held before** are still in the datastore file
  afterwards, as earlier revisions and in space not yet written over;
  they were on a test server ten minutes after the rewrite. Every
  Secret reads back encrypted and everything written from then on is,
  but the file isn't scrubbed. For anything that matters, change the
  value once encryption is on.
- **Not tried with more than one server.** K3s wants the two commands
  run on one server and every server restarted between them, which
  the bundle doesn't arrange.

The doctor asks each server (`k3s secrets-encrypt status`) and fails
one that doesn't encrypt, or whose rewrite stopped part way.

### `network`

Kernel networking settings sit at the top of this section; everything
else is a subsection.

| Key | Default | Meaning |
|---|---|---|
| `congestionControl` | `bbr` | TCP congestion control. BBR holds throughput up over links that lose the odd packet, which CUBIC reads as congestion. |
| `qdisc` | `fq` | The default queueing discipline. BBR wants a fair-queueing one underneath it. |
| `congestionModule` | `tcp_<algorithm>` | The kernel module, when it isn't named after the algorithm. |
| `tcpBufferBytes` | `33554432` (32 MiB) | The most a TCP connection may buffer each way (`tcp_rmem`, `tcp_wmem`, `rmem_max`, `wmem_max`). A connection can't go faster than its buffer over the round trip: Ubuntu's 4 MiB send buffer allows about 130 Mbit/s at 250 ms, and 32 MiB about a gigabit. |
| `meshMtu` | `1300` | The MTU of the mesh between nodes, which Cilium is told rather than left to detect. Cilium takes VXLAN's 50 bytes off it for pods (1250). Replaces `podMtu` from 0.9.0, which a configuration can no longer set. |

Most kernels ship BBR as a module that isn't loaded until something
asks for it, so a kernel only lists it as available once it is.
Preflight and the doctor count a module that's there as support, since
they load nothing. The `network` bundle loads it, loads it on every boot
from then on (`/etc/modules-load.d/community-cloud.conf`), and makes it
the default with sysctl (`/etc/sysctl.d/99-community-cloud-network.conf`).
Until it has run, the doctor reports the node still on its old
algorithm.

#### `network.cilium`

| Key | Default | Meaning |
|---|---|---|
| `version` | `1.20.1` | The Cilium release. |
| `cliVersion` | `v0.20.0` | The Cilium CLI. `"stable"` takes whatever is current instead. |
| `gatewayApiVersion` | `v1.6.1` | The Gateway API release. Pinned deliberately: a mismatched pair fails quietly. Its resources come from the standard channel, but HTTPRoute, which comes from the experimental one for the `ExternalAuth` filter that puts an [environment behind a sign-in](../operators/cirrus/README.md#who-can-open-an-environment). A cluster given the Gateway API's whole bundle by hand has its `safe-upgrades.gateway.networking.k8s.io` admission policy, which refuses that step; the `cilium` package says so and how to remove it. |
| `kubeProxyReplacement` | `true` | Whether Cilium takes over from kube-proxy. K3s reads this too. |
| `valuesFile` | the embedded one | Override the Cilium values. |

#### `network.gateway`

How the outside world reaches the cluster. The `gateway` bundle turns
this into a Cilium address pool, and on a home network an ARP
announcement policy as well.

The cluster Gateway, `cc-letsencrypt-web-gateway`, listens on every
address here and in `network.externalIPs` that is a single address
(`"203.0.113.10"`, a `/32` or `/128`, or a range that starts and stops
in the same place), so each gateway node with an address of its own is
another way in to the same applications. Give each one an A record.
A wider CIDR or range is left to Cilium: the Gateway takes one address
from it, and the rest go to any other LoadBalancer Service. With no
single address at all, the Gateway takes whichever Cilium gives it.

| Key | Meaning |
|---|---|
| `mode` | `floating` — the address is already on an interface of a gateway node, routed there by a provider. `port-forward` — a router maps ports to a LAN address nothing holds, and Cilium answers ARP for it. |
| `addresses` | What a LoadBalancer Service may be given: `"203.0.113.10"`, `"10.0.0.0/29"`, or `"192.168.1.240-192.168.1.250"`. |
| `interfaces` | `port-forward` only. Which interfaces to answer ARP on, as regular expressions. Defaults to every local interface. |
| `name` | What to call the pool and policy. Defaults to `community-cloud-gateway`. |

#### `network.externalIPs`

Addresses a particular node holds, as node name to address. This is
the floating case written per node, and the node must be a gateway.

```jsonc
"externalIPs": { "Brahma": "203.0.113.10" }
```

#### `network.nebula`

A Defined Networking mesh, for nodes that can't reach each other
directly.

| Key | Meaning |
|---|---|
| `apiKey` | A Defined Networking API key. Falls back to the `DEFINED_API_KEY` environment variable. |
| `network` / `networkID` | Which network, by name or by ID. |
| `defaultRole` | The role nodes enrol under. |
| `roles` | Roles to create: `name`, `description`, and `firewallRules` of `protocol` (`ANY`/`TCP`/`UDP`/`ICMP`), `allowedRole` or `allowedTags`, and `portRange`. |
| `clusterTag` | The tag every node is given, as `key:value` (a key of up to 20 characters, a value of up to 50). `community-cloud:cluster` by default. |
| `clusterAccess` | What machines outside the cluster may reach on its nodes: firewall rules (as in `roles`), each naming the `allowedRole` or `allowedTags` it lets in. |
| `relays` | Machines that relay for the mesh and aren't nodes of the cluster: `name`, `address`, and optionally `username`, `keyFile`, `port`, `listenPort` (4242 when left out) and `staticAddresses`. See [Relays](#relays). |
| `lighthouses` | Lighthouses of the cluster's own, which aren't nodes either: the same fields as `relays`. `staticAddresses` is where the others find it, and is its `address` on its `listenPort` when left out. See [Lighthouses](#lighthouses). |

The API key needs the `networks:list`, `roles:list`, `roles:read`,
`roles:create`, `hosts:list`, `hosts:create`, `hosts:enroll`,
`hosts:update`, `tags:create`, `tags:read` and `tags:update` scopes.

**Who reaches the nodes.** The cluster's tag (below) carries the
cluster's firewall, so every node has it whatever role it enrolled
under:

- the cluster's nodes reach each other on anything: Cilium's tunnel,
  the kubelet, the Kubernetes API and the rest;
- other machines on the network reach only what `clusterAccess` gives
  their role or tags.

```yaml
network:
  nebula:
    network: home
    roles:
      - name: Cluster Access     # the nodes' role: no rules of its own needed
      - name: Admins             # laptops that run kubectl
    clusterAccess:
      - { protocol: TCP, allowedRole: Admins, portRange: { from: 6443, to: 6443 }, description: kubectl }
      - { protocol: ICMP, allowedRole: Admins }
```

A `clusterAccess` rule has to name a role or tags; one that names
neither would let every machine on the network in, and the bundle
refuses it. The installer owns the tag, so
its rules are exactly the configuration's, and a rule added to the tag
in the admin panel is taken off (and said) the next time
`nebula-network` runs.

Nebula's rules add up: a host is let in if its role's rules or any of
its tags' rules allow it. So the role the nodes enrol under must not
let the whole network in, or the tag's care is undone. The installer
leaves that role's rules alone, since other machines may share it, but
`verify-nebula-node-role` (and so the doctor) fails while it has a rule
naming no role and no tags, other than ping (ICMP, which Defined
Networking's roles allow from everyone by default), and lists any
other rules it has.

#### Nodes across sites

Every node registers in the cluster on one address, and that address
is what the rest of the cluster reaches it on: Cilium tunnels pod
traffic between nodes' registered addresses. Left to itself, K3s picks
the address of the default route — on a machine behind a router at
home, its LAN address, which a node at another site can't reach. Pods
on the two would never meet.

A cluster uses Nebula when `network.nebula` names a network
(`network` or `networkID`); a Defined Networking key in the
environment isn't enough on its own. Then `install` and `add-node`
put every node on the mesh before K3s: `nebula-network` makes the
configured roles, once for the cluster (install only, since the roles
belong to it), and `nebula` enrols each node and waits for its mesh
address to come up.

The `k3s` bundle then finds each node's address on the mesh
(`find-node-ip`, on its `defined*` interface) and installs K3s with
`--node-ip` set to it. A node that isn't on the mesh by then stops the
install there rather than registering on its LAN address. `nodeIp` on
a node overrides the mesh address, and is checked to be one the node
has. Afterwards `verify-node-ip` asks the cluster which addresses it
actually has the node on — the doctor asks too, so a node registered
somewhere else is found.

**The cluster's tag.** `nebula-network` also keeps a tag on the
network, `clusterTag`, with the firewall above, and `nebula` gives it
to every node: new hosts
are created with it, and hosts registered before it existed get it
added, keeping their other tags and settings. The tag carries two
Nebula settings, which keep the mesh off the cluster's own addresses:

- `lighthouse.local_allow_list`: a node doesn't advertise its
  `cilium_*`, `lxc*`, `docker*`, `br-*` or `veth*` interfaces, or anything in the pod
  range (`k3s.clusterCidr`, `10.42.0.0/16` by default) or the Service
  range (`10.43.0.0/16`), as a way to reach it.
- `lighthouse.remote_allow_list`: a node doesn't try a peer at an
  address in those ranges.

Without them a node can advertise its `cilium_host` address, which is
in the pod range. A peer that tries it sends Nebula's traffic through
Cilium, whose traffic between nodes runs over Nebula, and the link
between those two nodes dies while every other pair is fine. Because
the settings are on a tag rather than the whole network, laptops and
other machines on the same network don't get them. Any other settings
on the tag, from the admin panel, are kept. The doctor checks the tag
has them and each node has the tag. dnclient picks a change up the
next time it fetches its configuration; restarting it
(`sudo systemctl restart dnclient`) makes that happen at once.

**Nodes at the same site.** Two nodes on one LAN should reach each
other over it, not out through the internet and back, which is slower
and varies with whatever else the line is doing. So `nebula` finds the
private networks each node is on, from its own network cards
(`192.168.1.0/24`, say, leaving out the mesh, Cilium, Docker and the
cluster's own ranges), and sets them as its host's `preferred_ranges`:
of the addresses a peer advertises, Nebula then picks one on a LAN the
two share. Nodes at other sites have no address there and are reached
as before. The host's other settings are kept. A node's
`nebula.preferredRanges` says which ranges instead, and `[]` none.

**Links between nodes.** Every node can be on the mesh and Ready
while one pair can't talk: the path between their two providers has
dropped, or a tunnel between them never comes up. Only what crosses
that link fails, and Kubernetes shows none of it. So on a node already
on the mesh, `nebula` (and so the doctor) checks two things on the node
itself:

- `verify-nebula-links` pings every other node of the cluster on its
  mesh address. For one that doesn't answer it says how often dnclient
  gave up on the tunnel in the last 15 minutes and whether handshakes
  came through a relay. When both nodes are up and reach the rest, the
  path between them is down: test it between their public addresses
  before restarting dnclient, which hides the evidence.
- `verify-nebula-underlay` reads the last day of dnclient's log for a
  handshake with an address in the pod or Service range. One means the
  tag's settings above aren't in effect on that node, whatever the API
  says about its tag.

#### Relays

Two nodes that can't reach each other directly can still talk through
a third machine both reach: a relay. Defined Networking's managed
lighthouse relays for every network, from one place. When the path
between two nodes fails and one of them can't reach that place either,
their link is down though both are up and reach everything else, and
only what crosses it fails. Relays of the cluster's own, elsewhere,
are the way round.

A relay is a machine apart from the cluster, not one of its nodes:

- a host is made a relay when it's created and can't be turned into
  one after;
- a relay doesn't use relays itself, so a node that relayed would lose
  its own way round a dead link.

So relays are listed under `network.nebula.relays`, and the
`nebula-relay` bundle runs on them in place of the nodes:

```yaml
network:
  nebula:
    network: home
    relays:
      - { name: relay-eu, address: relay-eu.example.org, username: root }
      - { name: relay-us, address: relay-us.example.org, username: root }
```

```bash
community-cloud run-bundle nebula-relay all cc.config.json            # every relay
community-cloud run-bundle nebula-relay relay-eu cc.config.json       # one
community-cloud run-bundle nebula-relay all cc.config.json --dry-run  # what it would do
```

It registers each as a relay on its `listenPort`, installs dnclient,
enrols it and checks it's on the mesh and listening. A relay gets no
role and not the cluster's tag, so the mesh's firewall lets it reach
nothing on the nodes; it only forwards traffic it can't read. Running
the bundle again on an enrolled relay changes nothing and repeats the
checks. It isn't part of `install`, and the doctor doesn't run it.

What each machine needs:

- a public address, and its `listenPort` open to the internet for UDP,
  in its own firewall and its provider's. The bundle checks dnclient
  is listening and can't see whether the port is open from outside;
- Debian or Ubuntu, and SSH with passwordless sudo, as for a node;
- very little else: the smallest machine a provider sells. It carries
  traffic only while a direct link is down.

Put them close to the nodes they serve, at providers other than the
nodes' own, since a fault on the route into one provider is what they
are for. The managed lighthouse goes on relaying alongside them unless
"Use lighthouses as relays" is switched off in the network's settings.

A host already registered under a relay's name has to be a relay on
the same port, or the bundle stops and says so: delete it in the admin
panel, or give the relay another name. A node's own `nebula.isRelay`
still exists for a mesh arranged by hand, and for the reason above it
shouldn't be set on a node of a cluster that has relays to fall back
on.

#### Lighthouses

A lighthouse is where hosts ask how to find each other. A node that
can't reach one keeps the links it has and can't make new ones, to a
relay included. Defined Networking's managed lighthouse is in one
place, so a node cut off from that place is cut off from every
lighthouse it has. Lighthouses of the cluster's own, elsewhere, run
alongside the managed one: adding them doesn't remove it.

They're listed and enrolled the same way as relays, by a bundle of
their own:

```yaml
network:
  nebula:
    network: home
    lighthouses:
      - { name: lighthouse-eu, address: 198.51.100.4, username: root }
      - { name: lighthouse-us, address: 203.0.113.9, username: root }
```

```bash
community-cloud run-bundle nebula-lighthouse all cc.config.json
community-cloud run-bundle nebula-lighthouse all cc.config.json --dry-run
```

What differs from a relay:

- **It says where it's found.** The others can't ask a lighthouse
  where a lighthouse is, so each is registered with a static address:
  its `address` on its `listenPort`, unless `staticAddresses` says
  otherwise (when the installer reaches it by a name or address the
  nodes shouldn't use). That address has to be public and lasting.
- **It relays too, by default.** A network's lighthouses also relay
  unless "Use lighthouses as relays" is switched off in its settings,
  so a lighthouse of the cluster's own covers both jobs. Defined
  Networking calls that a stopgap, for until there are relays enough
  to carry the traffic. A host can't be registered as both, so a
  machine is one or the other, and a name can be in only one list.

Everything else is as for a relay: no role and not the cluster's tag,
a host already registered under the name has to be a lighthouse on the
same port, the port has to be open to the internet for UDP, and the
bundle is neither part of `install` nor run by the doctor. The two
bundles can't share a pipeline, since each runs on its own machines.

On a cluster that names no network, both Nebula bundles have no steps
at all. Preflight stops a configuration that names a network with no
key to enrol nodes with, or has Nebula settings and no network.

The server is joined at its `apiAddress`, or its `address`, so on a
cluster across sites that should be an address on the mesh as well.

### `storage`

Which disks TopoLVM may carve volumes out of. Can also be set per
node, which is usually where it belongs — nodes differ in their disks
more than in anything else.

| Key | Meaning |
|---|---|
| `disks` | Consider only these, by path. This **narrows** what's considered; it never overrides a safety check. |
| `diskClasses` | Put a disk in a class other than the one its hardware suggests: `{"/dev/sdb": "hdd"}`. |
| `minimumSizeGb` | Ignore disks smaller than this. Defaults to 1. |
| `allocations` | How much each service claims, in whole GiB: `databaseGb` (default 30), `objectStorageGb` (default 50, per SeaweedFS volume server), `mariadbGb` (default 10), `clickhouseGb` (default 10), `projectsendGb` (default 50) and `forgejoGb` (default 20, for its repositories). Read from the cluster-wide section only. |
| `objectStorage` | SeaweedFS's shape: `masters` (odd), `volumeServers` (one per `storage-local` node) and `copies` (no more than `volumeServers`), one of each by default; `home`, the region it all runs in (needed with storage nodes in more than one region); and `hdd`, a tier on spinning disks (`volumeServers`, `copies`, `sizeGb`) that becomes where buckets go unless their placement asks for SSD. See [Object storage](../k8s/storage/README.md#object-storage-seaweedfs). |

Disks are sorted by what they are — NVMe to `ssd`, other solid state
to `ssd-sata`, spinning to `hdd` — and the volume group each class
lands in comes from the TopoLVM values file. A disk is only ever
touched if it is demonstrably unused: no partitions, no filesystem
signature, not mounted, nothing holding it, not removable, not
read-only. Anything else is reported and left alone.

A node doesn't have to have a disk of every class. What it ends up
serving is recorded on the node by `nodeLabels`, and the TopoLVM values
are rendered from those labels so that a node is never offered a volume
group it hasn't got — which lvmd treats as fatal. That means running
`lvm` and `nodeLabels` before `helm-charts`, and re-running
`helm-charts` when a node's disks change; `--packages topolvm` (see
[Running part of it](#running-part-of-it)) re-renders TopoLVM alone.
A volume group made by hand under one of TopoLVM's names is taken as
serving its class and tagged as the installer's own. See
[Nodes that can't serve every class](../k8s/storage/README.md#nodes-that-cant-serve-every-class).

`allocations` is about the volumes rather than the disks. The
database and SeaweedFS both claim space from the same volume groups,
so their sizes are set side by side, and together they have to fit.
A size can be raised later and the claim will grow. A size can't be
lowered. See
[How much each service gets](../k8s/storage/README.md#how-much-each-service-gets).

### `placement`

Which region each namespace's pods run in, and how firmly:

```json
"placement": {
  "cc-office": "sea",
  "team-shop": { "region": "sea", "affinity": "preferred" }
}
```

A cluster can span regions and stay one cluster, but workloads that
talk to each other belong together. An application in one region
querying its database in another pays the distance on every query —
an application's API in Germany, against cc-postgres in Thailand,
took six seconds for a simple request.

The `placement` bundle applies a MutatingAdmissionPolicy,
`community-cloud-placement`, and labels each namespace listed with
`placement.community-cloud.technology/region` and `/affinity`. Every
pod made in a labelled namespace then gets a node affinity for
`topology.kubernetes.io/region`, including the ones operators make —
Postgres, Redis, RabbitMQ — so nothing in an application's manifests
has to know. A region comes from each node's `region`, which
`nodeLabels` puts on the node. The policy is applied on every install,
placed or not, since Meteorologist can place a namespace too.

The affinity is `required` unless it says otherwise: with no node in
the region up, a pod waits rather than starting somewhere else.
`preferred` puts pods in the region when there's room and elsewhere
when there isn't.

A pod can be an exception to its namespace. One labelled
`placement.community-cloud.technology/exempt: "true"` is left alone,
and so is one whose `nodeSelector` names a region of its own — which is
how a Cirrus WebApplication's `spec.region` runs one application
somewhere else, in a namespace that only prefers its region. The label
has to be on the pod, so for one an operator makes it goes wherever
that operator takes pod labels from — a chart's `podLabels`,
CloudNativePG's `inheritedMetadata`.

An affinity is only given to pods as they're made, so placing a
namespace that already has workloads leaves them where they are until
they're restarted. The doctor lists any running outside a required
region, and mentions them for a preferred one.

Placement used to be done by the `PodNodeSelector` admission plugin,
which had no way to make exceptions. The bundle takes its annotation
off each namespace it places; running the `k3s` bundle again turns the
plugin off. On a cluster that's already running:

```bash
community-cloud run-bundle k3s <server> cc.config.json   # drops PodNodeSelector; restarts K3s
community-cloud run-bundle nodeLabels all cc.config.json
community-cloud run-bundle placement <server> cc.config.json
```

Preflight reports a namespace placed in a region no node is in, or
with an affinity that isn't `required` or `preferred`.

### `packages`

Which packages to install: Helm charts, or applications made of
manifests alone. `true` is shorthand for enabled, and
`"enabled": false` turns one off while keeping its settings.

```jsonc
"packages": {
  "cert-manager": true,
  "cloudnative-pg": true,
  "topolvm": { "enabled": true, "version": "15.5.2" }
}
```

In the catalogue: `cert-manager`, `cloudnative-pg`, `topolvm`,
`seaweedfs`, `redis-operator`, `rabbitmq-operator`,
`mariadb-operator-crds`, `mariadb-operator`, `clickhouse-operator`, `mattermost-operator`,
`headlamp`, `monitoring`, `twenty`, `lago`, `documenso`,
`mattermost`, `picoclaw`, `methods`, `projectsend`, `forgejo`,
`swetrix`, `cirrus`, `meteorologist`.
Dependencies
are worked out and installed first — TopoLVM needs cert-manager, so
enabling it enables that too. `cloudnative-pg`, `redis-operator` and
`seaweedfs` each need TopoLVM, so enabling any of them brings TopoLVM
and cert-manager; `rabbitmq-operator` needs both directly.

Applications go in `cc-office`, along with the Postgres, Redis and
RabbitMQ they share. What runs the cluster goes in `community-cloud`:
Headlamp, and operators, since one operator serves every namespace. The exception is an operator whose project gives it a
namespace of its own: cert-manager, `cnpg-system`, `rabbitmq-system`,
`topolvm-system` and `seaweedfs`.

`cert-manager` also applies `cc-lets-encrypt`, the ClusterIssuer every
application's certificate comes from, with `values.adminEmail` as the
Let's Encrypt account. The Gateway those certificates are for,
`cc-letsencrypt-web-gateway`, is made by the `gateway` bundle, which
runs before the charts.

`seaweedfs` installs the SeaweedFS operator and, through it, the
cluster's S3-compatible object storage. Applications get a bucket
each, and keys to only that bucket, which the operator writes into a
Secret in their namespace. They talk to it inside the cluster; it's
also on `values.domain.storage`, for the links Authentik hands
browsers to its icons and backgrounds. Those links aren't signed, so
Authentik's bucket can be read anonymously, by object name only; every
other bucket needs keys or a link signed with them. See
[Object storage](../k8s/storage/README.md#object-storage-seaweedfs).

`authentik` installs Authentik, which everything else signs people in
through, and gives it Community Cloud's name and look: a stylesheet
with GUI Mellow's colours and shapes, which are Meteorologist's, in
light and dark, and Meteorologist's clouds behind the dashboard of
applications. `values.branding` names the title, and a logo, favicon
and background if the cluster has its own; an image it doesn't name is
left as Authentik has it, so one chosen in Authentik's settings stays.
Each application the installer registers shows on that dashboard with
its own logo, fetched from the application, under "Office" or
"Cluster". Space Grotesk and IBM Plex are served by Authentik itself,
from a ConfigMap mounted among its static files
(`Authentik.config.yaml`), so everyone sees the same page and signing
in asks nothing of anyone outside the cluster. It's written against the Authentik the package pins, and
worth a look after an upgrade
(`k8s/apps/authentik/Authentik.blueprint.yaml`).

The package also sets how Authentik behaves where its defaults leave a
gap, with more blueprints applied after the branding. Where
`cc-office` has a mail server, people can reset a forgotten password
by email, through a flow that never mails a superuser or a member of
`values.clusterAdminGroup` and answers the same whoever is named;
without one there is no reset by email at all. And the cluster
administrators' group is told, in Authentik and by email, of a failed
administrator sign in, a reset asked for an administrator, a request
Authentik finds suspicious, a broken policy, and a burst of failures,
each once an hour at most. A third blueprint has an administrator
with no second factor set one up, an authenticator app or a security
key, the next time they sign in; nobody else is made to. An
administrator who is locked out gets back in from inside the cluster.
All of it is described in
[Authentik's section of the applications' README](../k8s/apps/README.md#authentik-authentik).
The check-up fails if Authentik has a recovery flow other than the
installer's, since one made by hand has none of its rules.

The chart's version is pinned, 2026.11.1, and is the Authentik it
runs. Authentik upgrades one release line at a time and can't migrate
its database back, so before installing it the package reads the
version that's running and stops when the pinned one can't be reached
from it: a cluster on 2026.5 pins the newest 2026.8 in its
configuration for one run first. Nothing takes a backup of its
database for you. The steps, the backup and the way back are under
[Upgrading Authentik](../k8s/apps/README.md#upgrading-authentik).

`redis-operator` installs the OpsTree Redis operator into
`community-cloud` and, through it, the one Redis the applications in
`cc-office` share, with its password
in the `cc-redis` Secret there.

`mariadb-operator` installs the MariaDB operator into `community-cloud`
and, through it, `cc-mariadb`, the one MariaDB the applications in
`cc-office` that need MySQL share, with its root password in the
`cc-mariadb` Secret there. The cluster's databases are Postgres; this
is for the ones that can't be, like ProjectSend. As with cc-postgres,
an application asks for its own `Database`, `User` and `Grant`, and
only the operator connects as root. Its resource types are a chart of
their own, `mariadb-operator-crds`, which the operator requires.
Removing that release removes every MariaDB with it, so nothing should.
The `mariadb` bundle installs both. There are no backups of
`cc-mariadb` yet.

`clickhouse-operator` installs Altinity's ClickHouse operator into
`community-cloud` and, through it, `cc-clickhouse`, the one ClickHouse
the applications in `cc-office` share when they're built on it, like
Swetrix. An application makes its own database and user as it starts
(see `k8s/apps/office/ClickHouse.provision.yaml`), and can't reach
another's. The `clickhouse` bundle installs it. There are no backups of
`cc-clickhouse` yet.

`rabbitmq-operator` installs the RabbitMQ team's Cluster Operator and
Messaging Topology Operator, vendored at pinned versions in
`k8s/mq/RabbitMQ/` and applied server-side, and through them the one
RabbitMQ the applications in `cc-office` share, `rabbitmq` on 5672. An
application asks for its own vhost and a user limited to it with
`Vhost`, `User` and `Permission` resources, and the operator writes
the user's credentials into `<user>-user-credentials` beside it.

`cirrus` installs Cirrus, Community Cloud's own operator, into
`community-cloud`, with the `WebApplication` resource it runs. A
WebApplication asks for a database, a bucket or a vhost by naming
them, and Cirrus makes them through CloudNativePG, SeaweedFS and the
RabbitMQ topology operator, so the package requires all three. It
also takes GitLab's pipeline webhooks on `values.domain.cirrus` and
rolls out each image a successful pipeline publishes, running the
application's migrations first. See
[operators/cirrus](../operators/cirrus/README.md).

`values.hostnameOwnership` says whether an application's hostnames have
to be under a domain its namespace holds: `report` (the default) serves
one that isn't and says so, `enforce` refuses it, and `off` checks
nothing. A cluster shared with other people's applications wants
`enforce`, once each namespace has been given or has proved its
domains. See "Whose hostname it is" in Cirrus's README.

`values.cirrusOutboundAllow` names the private addresses an
application's forge or image registry may be at: names, names with
everything under them, and networks, with commas between, such as
`"gitlab.lan, *.corp.example, 10.20.0.0/16"`. Without it Cirrus only
connects to public addresses on an application's say-so, so nobody can
have it call the cluster's own services for them. The cluster's own
Forgejo needs no entry. See "Where Cirrus will connect" in Cirrus's
README.

`values.buildCacheGib` is how much of a node's disk one image build may
take, as a whole number of GiB. Left out, it is 20. A build that goes
over is stopped by its node, which the forge shows as the job failing
with no error from the build itself; an image carrying a GPU's
libraries or model files can need 40 to 60. Every build running at once
on a node may take this much. See
[docs/builds.md](../docs/builds.md).

`meteorologist` installs Meteorologist, Community Cloud's web
interface, into `community-cloud` on `values.domain.meteorologist`. It
makes namespaces and WebApplications, and like Headlamp it signs people
in through Authentik and talks to the Kubernetes API as whoever signed
in, so it has no permissions of its own; its pod isn't even given a
ServiceAccount token. Its Authentik client is `meteorologist`, which
the API server trusts once the package is enabled and the
`cluster-sign-in` (or `k3s`) bundle has run; see
[signing in to the cluster](#signing-in-to-the-cluster). See
[ui/meteorologist](../ui/meteorologist/README.md).

`twenty`, `lago`, `documenso`, `mattermost`, `picoclaw`, `methods`,
`projectsend`, `forgejo` and `swetrix` are applications in `cc-office`, each with a ListenerSet of its own on the
cluster Gateway. Any of them can be installed on its own, into a
cluster that already has the rest:

```bash
community-cloud run-bundle lago server-1 cc.config.json
community-cloud run-bundle documenso server-1 cc.config.json
```

Twenty is a CRM, on `values.domain.crm`. Its database is in
cc-postgres, with the `twenty_crm` role CloudNativePG's package makes,
its queues in the shared Redis and its uploads in a SeaweedFS bucket.
The server sets up and migrates the database as it starts. It signs
sessions with the key in `twenty-crm-app-secret` and encrypts stored
credentials with the one in `twenty-crm-encryption-key`, so replacing
the first signs everybody out and loses nothing. To move from an older
encryption key, put it in a `twenty-crm-fallback-encryption-key`
Secret, under `password`: Twenty decrypts with it when the current key
doesn't fit. It sends mail through the namespace's server.

Lago is billing: plans, subscriptions, usage and invoices. Its web app
is on `values.domain.billing` and its API, which the web app calls
from the browser and anything billing through Lago calls too, on
`values.domain.billingApi`. It keeps its database in cc-postgres, its
queues in the shared Redis and its files — invoices, exports, logos —
in a bucket of its own in SeaweedFS, so it brings `cloudnative-pg`,
`redis-operator` and `seaweedfs` with it. Lago has no OpenID Connect,
so it isn't signed into through Authentik: sign up is off, the first
account is made with `values.adminEmail` and a generated password, in
the `lago-admin` Secret, and everyone else is invited from inside
Lago.

Mattermost is team chat, on `values.domain.mattermost`. The
`mattermost-operator` package installs the operator into
`community-cloud`, and enabling `mattermost` enables it too; the
`mattermost` bundle on its own expects the operator already there. It keeps its database in cc-postgres, with the
`mattermost` role CloudNativePG's package makes, and its files in a
bucket in SeaweedFS. The operator wants the database as one connection
string, which the installer builds from that role's credentials into
the `mattermost-db` Secret on every install. It runs one replica:
more needs an Enterprise licence. It isn't signed into through
Authentik, and sends no mail yet.

Documenso is on `values.domain.signing`, and signs people in through
Authentik over OpenID Connect. It needs Authentik running — from the
`authentik` package, or installed by hand as the release `authentik` —
which the install checks for before it starts on it. When the
Authentik package is being installed in the same run, it goes first.
Passwords are switched off, so Authentik is the only way in, and an
account is made for whoever Authentik sends. The people documents are sent to for signing use
their links, without an account. It signs completed documents with a
self-signed certificate the installer makes, in the `documenso-signing`
Secret. It sends email through the cluster's mail server — see
[`smtp`](#smtp) — and without one, signing links are shared by hand.
Making someone a Documenso administrator is done in its database —
add `ADMIN` to their `roles` in the `User` table.

Who may sign in to Documenso is decided in Authentik: the members of
`app-documenso`, and the cluster's administrators. See
[who may use each application](#who-may-use-each-application).

ProjectSend shares files with clients, on `values.domain.files`, and
signs people in through Authentik over OpenID Connect, waiting for it
as Documenso does. It only runs on MySQL, so its database is in
`cc-mariadb` and it brings `mariadb-operator` with it, as well as
`redis-operator` for its sessions, cache and queue. Its files are in
one of two places, chosen with `values.projectsend.storage`:

- `local`, the default: a volume on a node's disks, through TopoLVM.
- `s3`: a bucket in SeaweedFS. ProjectSend hands a download over as a
  link signed for the bucket, so it talks to SeaweedFS on
  `values.domain.storage`, where a browser can follow the link.

ProjectSend and Twenty each have an address where anyone can register
an OAuth client without signing in, for AI assistants to introduce
themselves at. The Gateway closes both, unless
`values.projectsend.oauthRegistration` or
`values.twenty.oauthRegistration` is `true`. `k8s/apps/README.md` says
what closing each leaves working.
  Preflight checks that `seaweedfs` is enabled and that hostname is
  set.

Either way the size is `storage.allocations.projectsendGb`. The choice
is made once: changing it later starts new uploads in the new place
and moves nothing. ProjectSend keeps its sign in and storage settings
in its database rather than its environment, so each time it starts,
a first container writes them there through its own models: the
Authentik client and, for `s3`, the bucket (see
`ProjectSend.provision.yaml`). The first administrator is made with
`values.adminEmail` and the password in the `projectsend-admin`
Secret; signing in through Authentik with the same address is the
same account. Anyone else Authentik lets through gets a client account
of their own, so as with Documenso, who may sign in is decided by what
is bound to the application in Authentik.

Methods is projects and work items, for people and their bots, on
`values.domain.methods`. It's one small process — the web app, its API
and the MCP endpoint bots connect to at `/mcp` — with its database in
cc-postgres and the files attached to work items in a bucket in
SeaweedFS, which it serves itself. People sign in through Authentik
only, waiting for it as Documenso does: passwords and sign up are
off, and an account is made the first time someone signs in, so who
may use it is what's bound to the application in Authentik. Whoever
makes a workspace owns it and adds the others. Bots don't sign in;
their owners make them access tokens under Settings → Bots & MCP.

Swetrix is web analytics without cookies, on `values.domain.analytics`.
What it keeps is in `cc-clickhouse`, accounts included, so it brings
`clickhouse-operator` with it, and `redis-operator` for its cache and
queues. People sign in through Authentik only, waiting for it as
Documenso does. An account is made the first time someone signs in, so
as with Methods who may use it is what's bound to the application in
Authentik. There's no administrator: whoever adds a site owns it, and
shares it with others who have signed in.

Two things to know when choosing the hostname and adding a site:

- Ad blockers look for names such as `analytics`, `stats` and
  `tracking`, so `insights` or something plainer counts more visits.
- The snippet Swetrix gives for a site loads its script from
  `swetrix.org`, and sends what it counts to your hostname. To load
  nothing from outside, build the `swetrix` npm package into the site.

Forgejo is source control — git repositories, issues, pull requests
and package registries, container images among them — on
`values.domain.git`. Its database is in cc-postgres, its repositories
on a volume of `storage.allocations.forgejoGb`, and everything else it
stores — LFS objects, attachments, avatars, packages — in a bucket in
SeaweedFS, which it serves itself. People sign in through Authentik,
which makes them an account the first time, so as with Methods who
may use it is what's bound to the application in Authentik. The
install makes its first administrator, `forgejo-admin`, with
`forgejo-admin@<values.domain.git>` for an address and the password in
the `forgejo-admin` Secret, as a way in when Authentik isn't, and
points its sign in at Authentik, each time it starts, from a first
container (see `Forgejo.provision.yaml`). Members of
`values.clusterAdminGroup` are Forgejo administrators when they sign in
through Authentik. Git goes over HTTPS with an
access token for a password, or over SSH on port 1337 of the cluster's
addresses, through a TCP listener on the cluster Gateway. Behind a
router, forward 1337 as well as 80 and 443. Forgejo Actions is on, with Cirrus running each namespace's runner
(see `docs/builds.md`).
Its settings are its app.ini, written from the environment on every
start onto its volume, which is also where it keeps the keys it
generates for itself, so a setting taken out of `Forgejo.config.yaml`
stays as it was rather than going back to Forgejo's default.

Headlamp, in `community-cloud` on `values.domain.headlamp`, signs in
through Authentik too, and then talks to the Kubernetes API as
whoever signed in; see [signing in to the cluster](#signing-in-to-the-cluster).
Like Documenso, it waits for Authentik. Headlamp's own account has no
permissions. It carries Community Cloud's plugins from
`headlamp/plugins/`, carried once they're built with
`bun run build:plugins` (see
[Embedded manifests](#embedded-manifests)) and mounted from a
ConfigMap applied before the chart; see
`installer/src/util/headlampPlugins.ts`. Headlamp has no bundle of its
own, so on an existing cluster it's installed or updated with
`run-bundle helm-charts`.

#### Signing in to the cluster

The API server trusts Authentik through an `AuthenticationConfiguration`
the `k3s` bundle writes to `/etc/rancher/k3s/authentication.yaml` on
each server, whenever there's a `values.domain.auth` and a client to
trust it for: Headlamp's, `headlamp`, and Meteorologist's,
`meteorologist`, when those packages are enabled, and any listed in
`k3s.signInClients`, such as one made in Authentik for kubectl. Each
Authentik application is its own issuer. The API server rereads the
file when it changes, so adding a client to a running cluster needs
only the `cluster-sign-in` bundle, which rewrites the file on each
server without reinstalling K3s. Only the first time does K3s have to
be started with the setting that points at the file, which the `k3s`
bundle does.

Both bundles check the API server really reads the file: that it's
current, and that K3s is given `authentication-config` pointing at it
and at nothing else. A cluster whose sign in was first set up by hand,
with the setting in a file of its own under
`/etc/rancher/k3s/config.yaml.d/`, fails that check until the file is
removed and the `k3s` bundle has restarted K3s with the installer's.

- People are `authentik:<username>` to the cluster, in
  `authentik:<group>` for each of their Authentik groups. The prefix
  keeps an Authentik group from being taken for one of the cluster's
  own.
- Since the username is who someone is, the `authentik` package keeps
  people from changing their own (Authentik's "Allow users to change
  username"), and the doctor checks it's still off: someone able to
  rename themselves could take a name a role was bound to. An
  administrator can still rename a person, and a binding left behind
  for a name nobody has is theirs to remove; binding groups avoids
  the question.
- Only members of a group whose name starts `k8s-` get in at all, so
  being in Authentik for some other application isn't enough.
- Members of `values.clusterAdminGroup`, `k8s-admins` by default, are
  cluster admins. Make the group in Authentik; nothing makes it for
  you. Anyone else gets in and sees nothing until a role is bound to
  `authentik:k8s-<their group>`.

See `installer/src/cli/commands/ClusterSignIn.ts`.

#### Organizations' people

Cirrus puts the people an `Organization` lists in their groups in
Authentik, and invites the ones with no account
([Organizations](../operators/cirrus/README.md#organizations)). The
`cirrus` package gives it an account there to do it with, kept to the
groups and invitations it makes itself, and the flow an invitation leads
to (`k8s/operators/cirrus/Cirrus.blueprint.yaml`). It also makes the
cluster admin group and every application's, empty, so that account
can't take one of those names first.

Where Cirrus has that account, the package also makes the one client
every environment's sign-in uses
(`k8s/operators/cirrus/Cirrus.environments.blueprint.yaml`, Secret
`cirrus-environments-oidc`), and gives Cirrus's account that one
provider to see and change, so it can keep the addresses Authentik
sends people back to
([Who can open an environment](../operators/cirrus/README.md#who-can-open-an-environment)).
Without it an environment that isn't public isn't served.

Someone in an organization lands in Meteorologist when they join, and
whenever they sign in to Authentik without having come from an
application. Everyone else gets Authentik's page of applications, as
does everyone on a cluster without Meteorologist. It's a last step added
to Authentik's own sign in flow, `default-authentication-flow`; a cluster
that signs people in through another has it only for joining.

None of it is made without Authentik, or with one older than 2026.5.9
(2026.8.7 in that line), where such an account could take Authentik
over. The install says so and carries on. Install or upgrade the
`authentik` package, then run `cirrus` again.

#### Who may use each application

Having an account in Authentik gets someone nothing by itself. Each
application the installer puts in Authentik lets in two sets of
people, and its blueprint says so:

| Application | Who Authentik lets in |
|---|---|
| Meteorologist | Anyone in a `k8s-` group, which is what a namespace's people are in. What they see there is what RBAC gives them. |
| Grafana, Headlamp, Forgejo, Methods, Documenso, ProjectSend, Swetrix, and anything behind a gate | The members of the application's own group, `app-<slug>` (`app-grafana`, `app-methods`, `app-picoclaw`), and of `values.clusterAdminGroup`. |

So someone added to a namespace gets Meteorologist and nothing else,
and each other application is given by adding them to its group. The
application's blueprint makes the group the first time it's applied,
empty, and never touches it again. Someone not let in to an
application doesn't see it among their applications in Authentik
either.

- The groups read are the ones a person is in directly, not those
  groups' parents.
- An application takes any one of its bindings passing. To let more
  people in to one, bind another group or policy to it in Authentik;
  applying the blueprint again leaves that alone.
- Headlamp also needs a `k8s-` group, since the API server turns away
  anyone without one.
- Authentik's own administrators aren't an exception: an `akadmin`
  who isn't in the cluster admin group is let in to none of them
  until added to a group.

Applying this to a cluster that already has people on it closes each
application to anyone not yet in its group. Add them to the groups
first: make `app-<slug>` by hand, and the blueprint will leave it as
it finds it.

A package for something with no sign in of its own can declare a
`gate` instead, and gets an oauth2-proxy in front of it signing in
through Authentik, with the proxy, its credentials and its Authentik
client all made by the installer. See
`installer/src/cli/commands/OAuth2Proxy.ts`. The `picoclaw` package is
the one that does.

Every package's install also leaves a record of it: a ConfigMap in
`community-cloud` called `cc-package-<name>`, labelled
`community-cloud.technology/package`, with what was installed, at
which version, what it waits for and, for an application, where it's
reached, how people sign in and how an administrator gets in, as JSON
under `record.json`. An administrator's password is named by the
Secret it's in, never copied into the record. Meteorologist's Office
page is made from these. The `package-records` bundle writes them for
every enabled package without installing anything, for a cluster
installed before there were records. See
`installer/src/cli/commands/PackageRecord.ts`.

A package not in the catalogue needs `repo` and `chart`. Any package
takes `version`, `namespace`, `releaseName`, `valuesFile` (relative to
the working directory), `requires`, `enabled` and `description`.

Applications can also come from plugins rather than the catalogue —
see [`plugins`](#plugins) below.

Some packages bring credentials with them — the database passwords the
applications connect with, for instance. Those aren't configured here;
they're made up during the install. See
[Generated credentials](#generated-credentials).

### `plugins`

Which plugins to load, from `~/.community-cloud/plugins/`. Being in that
directory is not enough: a plugin loads only when the configuration
names it, and only when its fingerprint matches.

```jsonc
"plugins": {
  "mastodon": {
    "enabled": true,
    "sha256": "481ec17bce6555d9ea01cb23ec1bdf6290bb0b7644be562a0fdc298b8bfbd4c2"
  }
}
```

Enable one without a `sha256` and the installer prints everything it
would add — the charts, the manifests, the credentials, and the actual
shell of every command — then refuses to run and gives you the line to
paste. It won't ask again until the plugin changes.

A plugin's packages and bundles are prefixed with its name, so a
plugin called `mastodon` adding a `media` bundle contributes
`mastodon:media`. A thing named after its own plugin isn't doubled:
its package is `mastodon`, not `mastodon:mastodon`. A plugin can't
add a package the installer ships, such as `authentik`.

Plugins are covered properly in [docs/plugins.md](../docs/plugins.md).

### `registries`

Credentials for private registries, keyed by hostname. These end up in
`/etc/rancher/k3s/registries.yaml`, owned by root and readable by
nobody else.

```jsonc
"registries": {
  "registry.gitlab.com": {
    "auth": { "username": "deploy-token", "password": "..." }
  }
}
```

`auth` takes either `username` and `password`, or one of the encoded
forms: `auth` (base64 of `username:password`) or `identityToken`.
`tls` takes `caFile`, `certFile`, `keyFile`, `insecureSkipVerify`.
`endpoint` and `rewrite` are for mirroring.

### `values`

What the manifests under `k8s/` render against. Anything in `values`
is available as `.Values.<path>`. The rest of the configuration is laid
underneath, so `.Values.nodes` is the node list. That works key for key
and doesn't flatten sections: `config.adminEmail` would be
`.Values.config.adminEmail`, which nothing reads. Older configurations
used a `config` section like that, and preflight warns about one, as it
does about the other deprecated keys: a top-level `domains`, and a
node's `sshHost`.

The manifests currently reference `adminEmail`, `domain.main`,
`domain.auth`, `domain.agent`, `domain.crm`, `domain.mattermost`,
`domain.billing`, `domain.billingApi`, `domain.signing`,
`domain.headlamp`, `domain.storage`, `domain.files`, `domain.git`, `domain.analytics`, `clusterAdminGroup`,
`projectsend.storage` and `authentik.secretKey`. `clusterAdminGroup` is the Authentik group whose
members are cluster admins through Headlamp or kubectl, and Forgejo administrators, `k8s-admins`
unless it's set; it has to start with `k8s-`, which preflight checks.
`authentik.secretKey` signs Authentik's sessions: keep it, since a new
one signs everybody out. Unlike
the rest of the configuration, `values` is open: plugins and your own
manifests can read anything put here, and preflight won't call it
unknown.

Some values are derived rather than written. Setting one replaces what
would have been worked out:

| Key | Derived from |
|---|---|
| `k8sApiServer`, `k8sApiPort` | The control-plane node's `apiAddress` or `address`, and `6443`. |
| `l2Announcements` | The gateway mode: on for `port-forward`. |
| `networkDevices` | The shared interface list. |
| `storageControllerReplicas` | How many TopoLVM controllers run: one per `storage-local` node, at least 1 and at most 2. They insist on separate nodes, so a replica with no node of its own never schedules and the install waits for it forever. Set it to run more on a larger cluster. |
| `mail` | [`smtp`](#smtp), for the namespace being rendered. |
| `databaseVolumeSize`, `objectStorageVolumeSize`, `mariadbVolumeSize`, `clickhouseVolumeSize`, `projectsendVolumeSize`, `forgejoVolumeSize` | `storage.allocations`: `databaseGb` (30 by default), `objectStorageGb` (50), `mariadbGb` (10), `clickhouseGb` (10), `projectsendGb` (50) and `forgejoGb` (20). |
| `projectsend` | `projectsend.storage`, `local` unless it's `s3`, and `projectsend.s3` for the manifests to test. `projectsend.oauthRegistration`, `false` unless it's `true`: whether ProjectSend's `/oauth/mcp/register` is left open to anyone, and `projectsend.registrationClosed`, its opposite. |
| `twenty` | `twenty.oauthRegistration`, `false` unless it's `true`: whether Twenty's `/oauth/register` is left open to anyone, and `twenty.registrationClosed`, its opposite, for the manifests to test. |
| `objectStorage` | The cluster's S3 gateway: `endpoint`, `host` (`seaweed-s3.seaweedfs.svc:8333`) and `region`. |
| `clusterAdminGroup` | `k8s-admins`, unless `values.clusterAdminGroup` names another `k8s-` group. |
| `headlampPlugins`, `headlampPluginsRevision` | The Headlamp plugins built into the installer, and a revision that changes with them so Headlamp restarts for a new build. |
| `lvmdBaseSelector`, `lvmdAdditionalConfigs` | The storage node shapes found, one lvmd configuration for each. |

### `smtp`

The mail servers applications send through — invoices, signing
requests, password resets — and which namespaces may send at all.
The servers are assumed to be somewhere else: a provider, or a relay on
your network. Running one well is mostly a matter of reputation, which
a cluster in an office isn't placed to build.

Mail is configured per namespace, each with credentials of its own:

```jsonc
"smtp": {
  // What namespaces share. Never credentials.
  "defaults": {
    "host": "smtp.example.com",
    "port": 587,                 // defaults to the usual port for "security"
    "security": "starttls",      // starttls (587), tls (465) or none (25)
    "fromDomain": "example.com"  // defaults to values.domain.main
  },
  "namespaces": {
    "cc-office": { "username": "office@example.com", "password": "…" },
    "client-acme": {
      "host": "smtp.acme.example", "security": "tls",
      "username": "…", "password": "…"
    }
  }
}
```

The reason is containment. Something that gets into a namespace — a
compromised application, say — finds that namespace's mail credentials
and can start sending. With credentials per namespace, the provider's
rate limits and logs are per namespace, one namespace can be cut off
without touching the rest, and a namespace that isn't listed has
nothing to send with. Taking a namespace out of `namespaces` and running
the install removes the credentials it had; the doctor reports a
namespace still holding credentials it's no longer given. Preflight
reports two namespaces sharing one login, and credentials put in
`defaults`.

It's a little protection rather than a wall: a namespace's credentials
are readable by anything running in it, and nothing here stops a pod
connecting to a mail server of its own.

A namespace naming its own `host` is using a different server, so it
takes nothing from `defaults` but `fromDomain`. Leave out `username`
and `password` for a relay that takes mail without them. Applications
send as an address at `fromDomain` — `billing@`, `documents@`,
`auth@` — so most providers will want that domain verified first.
Lago can only upgrade a connection with STARTTLS, so its namespace's
server can't be one that wants TLS from the start; preflight says so.

Each application is told about its own namespace's server in its own
terms: manifests read it as `.Values.mail`, rendered for the namespace
of the package being installed (`run-template --namespace` says which
for a manifest applied by hand). The username and password go into a
`cc-smtp` Secret in that namespace rather than into any manifest. It's
applied, or removed, on every install, in the namespace of each enabled
package that sends mail — so a changed password lands by changing the
file and running the install again, and a namespace with nothing in it
that sends mail gets no Secret even when it's listed. Applications restart for a new
server on their own; for a new password alone, restart them with
`kubectl rollout restart`.

`community-cloud` is the cluster's own: its mailer sends invitations to
[organizations](../operators/cirrus/README.md#the-mailer), and
Alertmanager sends alerts to `values.adminEmail`. Without mail, Authentik
sends invitations in its own words, and alerts stay in Grafana.

A namespace without mail keeps it to itself — Twenty, Lago
and Documenso send nothing. `community-cloud configure --section mail`
asks for all of this, and the doctor checks each namespace's server
can be reached from the cluster.

### `dns`

Publishes the hostnames applications are routed on, through
[ExternalDNS](https://kubernetes-sigs.github.io/external-dns/latest/),
so a name resolves as soon as its route exists — and the Let's Encrypt
challenge after it finds the name already there.

Different domains can live with different providers, and each is
tied to the namespaces allowed to use it: the office applications in
`cc-office` publish the office's domain, and a client or team given a
namespace of their own publishes theirs, with their own provider
account.

```jsonc
"dns": {
  // What records point at. Needed behind a router forwarding ports,
  // where the Gateway's own address is a private one.
  "target": "203.0.113.10",

  "providers": [
    {
      "name": "office",
      "provider": "cloudflare",
      "domains": ["example.com"],
      "excludeDomains": ["clients.example.com"],
      "namespaces": ["cc-office"],
      "credentials": { "CF_API_TOKEN": "…" }
    },
    {
      "name": "acme",
      "provider": "aws",
      "domains": ["acme.clients.example.com"],
      "namespaces": ["client-acme"],
      "credentials": { "AWS_ACCESS_KEY_ID": "…", "AWS_SECRET_ACCESS_KEY": "…" },
      "args": ["--aws-zone-type=public"]
    }
  ]
}
```

Each provider runs one ExternalDNS for each namespace it lists, in
the `external-dns` namespace. Each instance reads only its own
namespace's routes and writes only its own `domains`, so a route in
`client-acme` naming `example.com` is ignored rather than published.
`credentials` are environment variables, named as the provider's
ExternalDNS documentation names them; they go into a Secret beside
the instances, out of reach of anyone with access to the namespaces
being published. `args` passes provider settings through. `target`
can be set per provider too, and `policy` is `sync` (records go when
their route does) or `upsert-only` (nothing is ever removed).

DigitalOcean is no longer part of ExternalDNS (it left in 0.21).
`"provider": "digitalocean"` still works: the instance runs
[its webhook](https://github.com/amoniacou/external-dns-digitalocean-webhook)
beside ExternalDNS, which gets the credentials — `DO_TOKEN` — in its
place and is held to the provider's `domains` as well. The in-tree
provider's `--digitalocean-…` flags went with it, so don't put them in
`args`.

Records are marked with an owner ID per instance, so instances sharing
a zone — or records made by hand, or another cluster's — are left
alone.

Preflight checks that no two sets of namespaces can write the same
names: a domain inside another provider's has to be in that provider's
`excludeDomains`, as `clients.example.com` is above. It also insists on
`target` when the cluster is reached through port forwarding.

The `dns` bundle installs it as part of `install`, after the charts,
and can be run again on its own after changing this section:

```bash
community-cloud run-bundle dns server-1 cc.config.json
```

A namespace publishing through ExternalDNS still needs its routes
attached to the cluster Gateway, which means the
`whereWereGoing: weDontNeedRoads` label on the namespace — see
`k8s/apps/office/Office.namespace.yaml`.

### `pipelines`

Named sequences of bundles, for `run-pipeline`:

```jsonc
"pipelines": {
  "new-node": ["base", "network", "gpu", "k3s", "nodeLabels"]
}
```

### `helm`

`version` pins the Helm release. That's all it takes.

### Checking a configuration

`preflight` reads it and says what would stop an install — no server,
two servers, a missing token, a node that can't be reached, a gateway
with no addresses — before anything is changed. That includes what the
[schema](cc.config.schema.json) rules out, such as a value of the wrong
type, or a node type, role or region that isn't one of those allowed:

```bash
community-cloud preflight cc.config.json
community-cloud preflight cc.config.json --config-only   # the file alone, no SSH
community-cloud preflight cc.config.json -n phoenix      # one node
community-cloud preflight cc.config.json --timeout 20    # wait longer for slow nodes (default 8s)
```

Without `--config-only` it goes on to connect to every node. That's
where sudo, the kernel and the network are checked, and it happens
even when the file has problems, so you see everything at once.

A key nothing reads doesn't stop anything. It gets a warning instead,
naming the key it was probably meant to be when one is close.

Once a cluster exists, its configuration is recorded in the cluster
itself as a ConfigMap in `kube-system`, with the secrets stripped.
`doctor` compares that against your file and reports anywhere they've
drifted apart.

### Asking a cluster how it is

```bash
community-cloud doctor cc.config.json                  # everything, every node
community-cloud doctor cc.config.json --verifications  # only what asserts
community-cloud doctor cc.config.json -n phoenix       # one node
community-cloud doctor cc.config.json -b lvm           # one bundle
community-cloud doctor cc.config.json --wait           # and the checks that wait
```

Some checks exist to wait for something to settle after an install,
and other checks give what they ask about a moment to catch up. On a
healthy cluster that costs nothing; when anything is wrong each one
waits out its whole timeout before saying so, which turns a report
into a long wait. So by default the waiting checks are skipped and the
others answer with what is true now. `--wait` puts both back.

Every command in every bundle says what it's for, and `doctor` runs
only the purposes that change nothing. That is what makes it safe to
point at a cluster people depend on.

It runs on the same machinery as an install, and asks every node at
once. A cluster is several machines: asking them one after another
makes the report a description of six different moments, and the first
slow node delays every answer behind it.

Two things are relaxed, because the questions are read-only. A node
that can't be reached doesn't stop the others being asked — a cluster
with a machine down is exactly the case you'd run this for — and one
failure doesn't stop the run, because one thing being broken is the
most likely reason to want to know what else is.

`preflight` goes first, even with `-b`, and a node has to pass it
before anything else is asked of it. A node that can't sudo, or can't
reach the outside world, would otherwise fail most of what follows for
that one reason, with the reason one line among fifty. Its other
bundles are reported as not asked, rather than failed. When the node
that fails is the control plane, nothing run from it is asked either,
which includes every check of what's inside the cluster.

Bundles are asked in the order an install runs them and numbered that
way, live and in the report, so the first failure is usually the lowest
broken layer and what follows it is likely its consequence.

When several checks fail with the same message — a refused Defined
Networking key fails every call to its API — the report says it once,
near the top, listing each check it took down, and counts it as one
problem. Those checks point back to it from their own places in the
report.

Under each problem is the command that would put it right, and the
commands are listed again at the end, deduplicated and in install
order, with one for `all` when every node needs the same one:

```
━━ To Put It Right ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  community-cloud run-bundle lvm guandi cc.config.json --dry-run
  community-cloud run-bundle nodeLabels guandi cc.config.json
  community-cloud run-bundle cluster cleverswing cc.config.json
```

A failed check is usually fixed by running its own bundle again, since
bundles are safe to re-run and exist to make true what their checks
look for. So that's the suggestion unless the check names other
bundles in its `remedy`, or says there's nothing to run with
`remedy: false`. A bundle that only looks (`preflight`, `node-joined`)
gets no suggestion, because running it again would find the same
thing. Neither does a failure the check explains by its status code,
such as a refused API key, because the explanation already says what
to do and no bundle can do it. A bundle marked `destructive`, such as
`lvm`, which formats free disks, is suggested with `--dry-run`, so the
first thing you type shows what it would do.

Each enabled package is first asked whether it's installed at all. One
that isn't fails that one check, which says so, and its other checks
are skipped instead of each failing in turn. The other way round,
`helm-charts` reports packages that are on the cluster without being
enabled, and `dns` reports ExternalDNS instances still running for
providers taken out of the configuration. Both are reported as
warnings, since either can be intended.

## Installing a cluster

```bash
community-cloud install cc.config.json            # every node
community-cloud install cc.config.json --dry-run  # every step, nothing run
community-cloud install cc.config.json -n node-4  # one node only
```

To add a machine to a cluster that's already running, use
[`add-node`](#adding-a-node) rather than `-n`.

On a cluster that uses Nebula, the install puts every node on the mesh
before K3s, and K3s registers each on its mesh address. See
[Nodes across sites](#nodes-across-sites).

These flags work the same on `install`, `add-node`, `uninstall`,
`clean`, `run-bundle` and `run-pipeline`:

| Flag | |
|---|---|
| `--dry-run` | Work out every step and print it, changing nothing. |
| `--keep-going` | Carry on past a failed step rather than stopping there. |
| `--timeout <seconds>` | How long to give a node to answer when connecting. |
| `--verbose` | Print each command's output as well as the report. Not on `install`. |

Set `CC_DEBUG` in the environment to have a failure print its stack
trace as well as its message.

Everything happens in lock step: **every node finishes a step before any
node starts the next.** Within a step the nodes work at once, so
installing K3s on six agents takes about as long as installing it on
one.

The barrier is the point. Without it a failure leaves the cluster
smeared across the install — one machine with storage and a CNI,
another three steps behind with half a package list. With it, a failure
means every node is at the same place, which is a state you can look
at, reason about, and resume from by fixing the cause and running the
install again.

### Which nodes a step runs on

Two different questions, which look like one on a single node:

| | |
|---|---|
| `runOn` | Which machine executes the shell — the node itself, or a server with kubectl. |
| `scope` | How many times, and for which nodes. |

Labelling a node shows they're separate: the shell is kubectl so it has
to run on a server, and it is nevertheless one command per node.

| Scope | Runs | For |
|---|---|---|
| `cluster` | Once | Anything addressing Kubernetes rather than a machine. The API is shared, so doing it per node would be doing it again. |
| `each-node` | Once per node | System configuration, hardware, storage. |
| `each-server` | Once per server | The K3s server install. |
| `each-agent` | Once per agent | The K3s agent install, which needs a server to join. |

A command that says nothing gets `cluster` if it runs on the control
plane and `each-node` otherwise, which is right for almost everything
already written.

### Running part of it

```bash
community-cloud run-pipeline base,network all cc.config.json
community-cloud run-pipeline lvm phoenix cc.config.json
community-cloud run-bundle nodeLabels all cc.config.json
community-cloud run-bundle k3s phoenix cc.config.json --dry-run
community-cloud run-pipeline new-node node-4 cc.config.json   # one named in "pipelines"
community-cloud run-bundle helm-charts server-1 cc.config.json --packages topolvm
community-cloud list-bundles                                  # every bundle there is
community-cloud list-bundles k3s -c cc.config.json            # the commands in one
```

A pipeline is a comma-separated list of bundles, or the name of one
defined under [`pipelines`](#pipelines). `list-bundles` is where the
names come from; given a bundle, it lists that bundle's commands, which
needs the configuration for bundles whose commands are built from it.

`all` is every node in the configuration; a name is one node. A single
node is a cluster of one rather than a separate code path — the
interesting multi-node bugs are the ones that only appear with more
than one machine, and a separate path is how those hide.

`--packages` narrows `helm-charts` to some of the configured
packages, comma separated, for upgrading a few at a time. They're
installed in their usual order whatever order they're named in, after
the steps every package relies on (finding Helm, reading the storage
shapes). What they need isn't installed with them: it's checked for,
and the run stops if it's missing. A name the configuration doesn't
install is refused, as is `--packages` on a pipeline without
`helm-charts` in it.

`run-bundle` is `run-pipeline` with one bundle in it, and it is the
same code: the barrier between steps, the refusal to start when two
nodes turn out to be one machine, and the per-node reporting are all
there whichever you ask for.

Running a bundle against a single agent still works when something in
it needs kubectl. The agent has no kubeconfig, so the run borrows a
server from the configuration to talk to the cluster with. The borrowed
node is reachable and is not one of the nodes being worked on — no step
runs on its behalf.

The kubeconfig stays as K3s writes it, readable by root alone, since
anyone who can read it has cluster-admin. Commands that talk to the
cluster run `kubectl`, `helm` and `cilium` through `sudo -n` instead,
which is one reason the SSH user needs passwordless sudo. A cluster
installed by an earlier version of this installer has its kubeconfig
readable by every user (`644`); to tighten it, remove
`K3S_KUBECONFIG_MODE` from `/etc/systemd/system/k3s.service.env` on the
server and restart K3s.

### Hubble UI

Cilium's values install Hubble UI with no replicas. It's a tool for
looking into a problem, its backend holds several hundred megabytes
while it runs, and nothing depends on it: Meteorologist's network map
and `hubble observe` both use Hubble Relay, which stays running.

```bash
community-cloud hubble-ui cc.config.json          # start it, and say how to reach it
community-cloud hubble-ui cc.config.json --stop   # stop it again
```

Starting it scales its Deployment to one and prints the
`kubectl port-forward` that reaches it. It has no sign-in of its own
and shows every connection in the cluster, so it isn't given a route.

It stays up until it's stopped, or until the `cilium` bundle is next
run, which puts it back to none. It doesn't stop itself on a timer.

### DNS inside the cluster

K3s runs one CoreDNS pod, wherever it lands. In a cluster across
regions every lookup from another region pays the distance, and four
times over for a name outside the cluster, since a pod tries the
cluster's three search suffixes first. With the pod 200 ms away,
looking up an outside name took over 800 ms.

So the installer starts K3s without its CoreDNS and the `cluster-dns`
bundle applies its own (`k8s/networking/coredns/CoreDNS.yaml`):

- **A CoreDNS in every zone.** As many replicas as the nodes have
  zones, held to one a zone. A zone whose only node has the `build`
  role isn't counted, since nothing but builds runs there. Nodes with
  no `zone` get a single CoreDNS, as before.
- **Lookups answered in their own zone.** The `kube-dns` Service asks
  for the asker's zone first (`trafficDistribution`), and Cilium is
  set to follow that (`loadBalancer.serviceTopology`). It takes both:
  with either alone, a lookup goes to any CoreDNS. When a zone's
  CoreDNS is away, its lookups go to the others.
- **The nodes' names.** K3s kept a list of every node's name and
  address for CoreDNS, and stops once its CoreDNS is disabled. The
  `node-names` bundle writes it instead, to the ConfigMap
  `coredns-nodes`, as part of `cluster-dns` and whenever `add-node` or
  `uninstall` changes which nodes there are.

It keeps K3s's names and address, so nothing that asks for `kube-dns`
changes, and a `coredns-custom` ConfigMap is still read.

Two values can be set under `values` where the defaults don't fit:
`dnsReplicas`, and `dnsTrafficDistribution`, which is `PreferSameZone`
and wants Kubernetes 1.34 or later (`PreferClose` is the older name).
The address and domain are taken from `--cluster-dns` and
`--cluster-domain` in `k3s.extraServerArgs` when they're there.

**A node in a new zone.** `add-node` lists the node's name but leaves
the number of CoreDNS pods alone, so the new zone's lookups go to
another zone until `run-bundle cluster-dns` is run. `doctor` says so.

**A cluster that has K3s's CoreDNS.** K3s deletes its CoreDNS when it's
restarted with it disabled, which on a running cluster is every pod
without DNS. The `k3s` bundle prevents that on the server: before the
restart, `release-k3s-coredns` takes K3s's marks off the Deployment,
Service and the rest, so K3s finds nothing of its own to delete and
they go on running until `cluster-dns` applies the installer's over
them. So move a cluster across with the bundles in this order, which
is the order `install` runs them in:

```bash
community-cloud run-bundle k3s server-1 cc.config.json     # releases, then restarts K3s without it
community-cloud run-bundle cluster-dns server-1 cc.config.json
community-cloud run-bundle cilium server-1 cc.config.json  # turns on routing by zone
```

`cluster-dns` refuses to run while K3s still manages CoreDNS, since
K3s would undo it at its next upgrade. If K3s isn't answering when the
`k3s` bundle runs, there's nothing to release and K3s's CoreDNS is
deleted by the restart; `cluster-dns` then makes the installer's from
nothing, and the cluster has no DNS in between.

### NVIDIA GPUs

The `nvidia` bundle is everything NVIDIA hardware needs, and it's part
of `install`. Nodes the `gpu` bundle found no NVIDIA hardware on are
left alone, and a cluster with no working card gets nothing at all.

`add-node` runs `nvidia-node` instead: the runtime, the label and a
check that the node offers its cards, without the device plugin's
chart. The chart belongs to the cluster, and its DaemonSet reaches a
new node by the label. Installing it again waits for the plugin on
every node, so a driver that has stopped loading somewhere else would
hold up a node that has nothing to do with it. When the node being
added has the cluster's first working NVIDIA card, there's no plugin
yet, the check says so, and running `nvidia` once installs it.

To bring an existing cluster or node up to date:

```sh
community-cloud run-bundle nvidia <node> cc.config.json
```

On a node with NVIDIA hardware it:

1. Installs the NVIDIA Container Toolkit.
2. Restarts K3s if it hasn't seen the runtime, because K3s only looks
   for it as it starts. That's every new node, since the device plugin
   needs a cluster and so this comes after K3s. Containers keep running.
3. Labels the node `gpu.community-cloud.technology/nvidia-driver=ready`
   if `nvidia-smi` works, and takes the label off if it doesn't.

Then it installs the device plugin, which runs on the labelled nodes and
tells Kubernetes what cards they have.

The driver isn't installed for you, because changing one can mean a
reboot. A node without one gets a warning and is left out of the device
plugin. Install the driver and run the bundle again to bring it in.

A pod needs both of these. K3s adds the `nvidia` RuntimeClass, which
isn't the node's default runtime, so nothing else is affected. The limit
is what gets it scheduled, and without the RuntimeClass the pod is given
a card and can't see it:

```yaml
spec:
  runtimeClassName: nvidia
  containers:
    - name: app
      resources:
        limits:
          nvidia.com/gpu: 1
```

A Cirrus WebApplication asks for one with `spec.gpu`, and Cirrus sets
both (operators/cirrus/README.md, "GPUs").

Cards are shared by time-slicing, so each one counts as four
`nvidia.com/gpu`, set in `NvidiaDevicePlugin.values.yaml`. Pods take
turns on the card and share its memory with no limits between them, so
one that uses it all can make the others fail. A pod can't ask for more
than one.

### AMD GPUs

The `amd` bundle does the same for AMD hardware, and it's part of
`install` too, after `nvidia`. Nodes the `gpu` bundle found no AMD
hardware on are left alone, and a cluster with no working card gets
nothing at all. `add-node` runs `amd-node`, which leaves the chart
alone for the same reason `nvidia-node` does. To bring an existing
cluster or node up to date:

```sh
community-cloud run-bundle amd <node> cc.config.json
```

There's much less to it than NVIDIA's. Nothing is installed on the node
and K3s isn't restarted: a container reaches an AMD card through
`/dev/kfd` and the card's `/dev/dri` nodes, which containerd can already
pass in, and ROCm comes in the workload's image. On a node with AMD
hardware it:

1. Checks the kernel's `amdgpu` driver has the card, that there's a
   `/dev/kfd`, and that KFD lists a card it can compute on.
2. Labels the node `gpu.community-cloud.technology/amd-driver=ready` if
   so, and takes the label off if not.
3. On an APU, says how its memory is split and warns about a split
   that wastes it; see [below](#ryzen-ai-max-strix-halo-and-other-apus).

Then it installs AMD's device plugin (the `amd-gpu` chart, in
`community-cloud`) on the labelled nodes, and checks each of them offers
its cards as `amd.com/gpu`.

The driver isn't installed for you. The kernel's own `amdgpu` is
enough, with `linux-firmware`, and Ubuntu's and Debian's kernels have
it. AMD's `amdgpu-dkms` is newer and what they test Instinct cards
with, but it's built only for the kernels they support and changing it
can mean a reboot. A node whose driver doesn't work gets a warning
saying why, and is left out of the device plugin. Fix the driver and run
the bundle again to bring it in. The `gpu` bundle says whether a node
has `/dev/kfd`; `rocm-smi` and `amd-smi` on the node aren't needed.

A pod only needs the limit. The plugin passes the card's device nodes
in, so it doesn't need to be privileged or on the host's network:

```yaml
spec:
  containers:
    - name: app
      image: rocm/pytorch
      resources:
        limits:
          amd.com/gpu: 1
```

The device nodes belong to the host's `render` group. A container
running as root can use them; one that doesn't needs that group's ID on
the node in `supplementalGroups`.

AMD cards aren't shared: each `amd.com/gpu` is a whole card, given to
one pod. AMD's plugin has nothing like NVIDIA's time-slicing. Instinct
MI300 cards can be split into partitions in hardware, with
`amd-smi set --compute-partition`, and the plugin then offers each
partition as an `amd.com/gpu`, with memory and compute kept apart. That
is set on the node, needs the cards idle, and nothing here does it;
it's only for MI300-class cards, and every card on a node should be
split the same way.

The node labeller, which labels nodes with each card's memory, compute
units and family, is left off. It needs to be able to change every Node
in the cluster, and is only worth that with different AMD cards to
choose between. Turn it on with `labeller.enabled` in
`AmdDevicePlugin.values.yaml`.

#### Ryzen AI Max (Strix Halo) and other APUs

A Ryzen AI Max (gfx1151) is an APU: one GPU, with no memory of its own,
using the machine's RAM. To this bundle it's a card like any other. KFD
lists it, it has its own render node, and the device plugin offers it
as one whole `amd.com/gpu`, with no partitions. What's different is
memory, which the `amd` bundle reports on as
`verify-amd-unified-memory`, on install and in `doctor`. It also checks
the kernel: gfx1151 needs 6.18.4 or later, or Ubuntu 24.04's HWE kernel
6.17.0-19 or OEM kernel 6.14.0-1018 or later, which have the fixes
backported. Ubuntu 26.04's own kernel has them.

The GPU gets RAM two ways:

- **VRAM**, a share the BIOS sets aside at boot. Linux never sees it,
  so it's lost to everything else even while the GPU is idle.
- **GTT**, RAM the GPU borrows as it needs it and gives back. How much
  it may borrow is the kernel parameter `ttm.pages_limit`, in 4 KiB
  pages, which defaults to half of RAM.

AMD recommend a small BIOS share, about 0.5 GB, and a raised GTT limit,
so the memory is shared rather than split for good. A large BIOS share
with GTT left at its default is warned about, with the fix: on a
128 GB machine with 96 GB set aside, Linux and Kubernetes see 32 GB,
and the GPU can only ever use its 96. Nothing here changes it, since it
takes the BIOS and a reboot. On the node:

1. Drain it first, with `community-cloud run-bundle drain <node>
   cc.config.json`, since it's going to reboot.
2. Add `ttm.pages_limit=<pages>` to `GRUB_CMDLINE_LINUX_DEFAULT` in
   `/etc/default/grub` and run `sudo update-grub`. Pages are GiB ×
   262144. AMD's own tool, `amd-ttm --set <GB>`, sets the same limit
   in `/etc/modprobe.d/ttm.conf` instead.
3. Reboot into the BIOS, and set the GPU's dedicated memory (often
   "UMA frame buffer size") to its minimum, about 0.5 GB.
4. Boot, check `cat /sys/module/ttm/parameters/pages_limit` says what
   you set, let the node back into use with `kubectl uncordon <node>`,
   and run the `amd` bundle again to see the new split.

For a 128 GB machine:

| GPU may use | `ttm.pages_limit` | Leaves |
|---|---|---|
| 96 GiB, about today's split | `25165824` | about 32 GiB the GPU never takes |
| 108 GiB, which people report working | `28311552` | about 20 GiB: little for the OS and the pods on the node |

(The figure often quoted for "108 GB", 27648000 pages, is 105.5 GiB.)

Then the memory is shared, and that matters to Kubernetes. With a small
BIOS share the node shows nearly all 128 GB as allocatable, but what
the GPU borrows comes out of the same RAM, and isn't counted against
any pod. Without a reservation the scheduler would hand that RAM to
other pods and the node would run short. There are two places to
reserve it:

- **The memory request of the pod using the GPU.** It holds the only
  `amd.com/gpu` on the node, since cards aren't shared, so it's the only
  thing borrowing GTT. Ask for its own memory plus what it will have
  the GPU take: the capacity pool in `k8s/ai/Models/Models.config.yaml`,
  which `Models.yaml` says how to size it from. The reservation lasts as long as
  the workload does, and moves with it.
- **kubelet's `system-reserved`**, which takes memory off the node's
  allocatable for good, whether the GPU is used or not. This installer
  has no setting for it per node: `k3s.extraServerArgs` and
  `extraAgentArgs` apply to every server or every agent. It could be
  put on one node by hand, as `kubelet-arg:
  ["system-reserved=memory=96Gi"]` in a file in
  `/etc/rancher/k3s/config.yaml.d/`, and K3s restarted.

The pod's request is the better fit here: it needs no per-node
configuration nobody can see from `cc.config.json`, it's freed when the
GPU isn't in use, and the card can't be shared, so there's no second
GPU pod for it to miss.

None of this has run on AMD hardware yet.

#### Local models

The `local-ai` bundle serves language models from the cluster's GPUs:
llama-swap in front of llama.cpp's servers on each node with a card,
and one more llama-swap, the router, in front of those, in `cc-ai`, as
one OpenAI-compatible endpoint that `cc-office`'s applications find as
the `models` ServiceOffering. What it runs is `k8s/ai/Models/`. Run it
against each node with a card:

```sh
community-cloud run-bundle local-ai <gpu-node> cc.config.json
```

It looks at that node's GPU, as the `gpu` bundle does, and chooses the
models for it:

| The node's GPU | Runs | Model list |
|---|---|---|
| AMD Ryzen AI Max, or an AMD GPU with 64 GB or more to use | llama.cpp for Vulkan, and Gufo for Qwen4 (`Models.yaml`) | `Models.config.yaml`: Qwen4 35B-A3B by default, on Gufo (also answering to `qwen3.8-flash` and `qwen3.6`), gpt-oss 120B and others. Gufo runs only on the Ryzen AI Max: on another AMD GPU, ask for `qwen4-llamacpp` |
| NVIDIA, 16 GB or more | llama.cpp for CUDA (`Models.nvidia.yaml`) | `Models.config.nvidia-16gb.yaml`: Qwen3.8 27B at 3 bits by default, or gpt-oss 20B, taking turns |
| NVIDIA, 8 GB, or anything from 7.5 GB to under 15 | llama.cpp for CUDA (`Models.nvidia.yaml`) | `Models.config.nvidia-8gb.yaml`: Qwen3.5 9B |

Anything else is refused, with why. On a node with several NVIDIA
cards the pod gets one of them, so the smallest decides. On the NVIDIA
cards the embedding and reranking models run on the CPU, leaving the
card to the chat models. The NVIDIA model lists are sized from the
files, not measured: none of them has run on a card yet.

It's no part of an install. It needs the card offered to pods, by the
`amd` or the `nvidia` bundle, and Cirrus for the ServiceOffering, and
checks for both before applying anything. Each node gets its own
`models-<node>`: a llama-swap pinned to it, its model list, a volume
on that node for the weights, and a Service. Running the bundle against
one node leaves every other node's alone. It labels the node
`ai.community-cloud.technology/local-ai`, to show which nodes serve
models.

The router, `models`, runs no models. It runs on the node whose
llama-swap was made first, and stays there as nodes are added: every
request crosses the network from it to a node, so it's kept on one
known to be serving rather than wherever the scheduler puts it. It
sends each request on to the node whose llama-swap has the model
(llama-swap's peers), and the
`models` Service and ServiceOffering are in front of it, so
applications connect to one address however many nodes there are. Each
run writes its list of nodes afresh, from every node's Service, each
with the model IDs and aliases on that node. So:

- A model is asked for by its own name, as with one node, and
  `GET /v1/models` lists everything as `<node>/<model>`. llama-swap
  only routes a plain name to one node, so a model on several, like
  the embedding and reranking models every card's list has, is routed
  to the node that's had a llama-swap longest. Its plain name keeps
  working as nodes are added; the other nodes' copies go unused.
- A model added to a node's list is reachable through the router once
  the bundle has run against that node again.
- A node that's down answers 502 for its own models; the others carry
  on.

The bundle then waits for the node's llama-swap and the router to be
running, and asks the router which of the node's models it has. A
model is fetched the first time it's asked for, or as llama-swap
starts for the ones it preloads, so the bundle doesn't wait for any.

Running it again is how a change to any of them reaches the cluster. A
change to a node's model list is picked up without a restart; anything
else in its Deployment restarts the pod. A node's volume is node-local,
so its llama-swap stays on that node. It's sized for the card's list:
250 GiB for the AMD one, 50 GiB for 16 GB NVIDIA cards and 25 GiB for
8 GB ones. The bundle checks the node's disks have that much free
before applying anything, rather than leaving a claim that never
binds. A volume made before at a size the card doesn't ask for, and
still waiting for room, holds nothing, so the bundle replaces it.

Before each node had its own, there was one llama-swap, `models`, with
its weights on the volume `models`. Running the bundle against the node
it's on moves it over: the old Deployment is removed, and the node's
own llama-swap keeps that volume, so nothing is fetched again. Run
against another node first, the bundle stops and says which node to
run it against.

Most clusters don't have it, so a check-up of everything leaves it out:
`community-cloud doctor cc.config.json --bundle local-ai -n <gpu-node>`
asks about it.

On an NVIDIA card, other pods can share it: the `nvidia` bundle offers
each card as four `nvidia.com/gpu`, and nothing divides its memory. The
model lists leave a little of it free, and no more.

## Adding a node

```bash
community-cloud add-node node-4 cc.config.json
community-cloud add-node node-4 cc.config.json --dry-run
```

Add the node to `nodes` in the configuration first: that file is the
record of what the cluster is, and a node added without being written
down is one that vanishes from the next install.

This is the install with the cluster-wide half taken out. Cilium, the
Gateway, Helm and the charts have already happened and would either be
re-applied for nothing or re-applied differently, because the
configuration has moved on since. What's left is everything that makes
one machine a member:

```
cluster-online → preflight → base → network → nebula → gpu
              → registries → lvm → k3s → nodeLabels → node-names
              → build-node → gateway-addresses → nvidia → amd
              → node-joined
```

`node-names` lists the cluster's nodes for CoreDNS again, so the new
one can be found by name
([DNS inside the cluster](#dns-inside-the-cluster)).

`build-node` does nothing unless the node has the `build` role, and
then gives it the AppArmor profile builds run under, straight after
`nodeLabels` has kept everything else off it
([Builds](../docs/builds.md)).

`gateway-addresses` is the one exception, because a gateway node
usually comes with an address of its own and nothing reaches the
cluster through it until it's in the address pool and on the cluster
Gateway. It's the `gateway` bundle without the steps about nodes —
the interface check is in `preflight`, and `nodeLabels` gives the node
its gateway role — and it applies whatever the configuration says, so
it changes nothing when no address was added.

`nebula` puts the node on the cluster's mesh when it has one, so K3s
registers it on its mesh address (see
[Nodes across sites](#nodes-across-sites)); on a cluster without one
it has nothing to do. The mesh's roles were made when the cluster was
installed, so `nebula-network` isn't run again.

`cluster-online` fails first if there is no cluster to join, which is
worth catching early — every step after it would fail in a way that
blames the new node for a problem the cluster already had.
`node-joined` is the cluster's own word that it worked: the node is
registered and its kubelet reports `Ready`, which it doesn't do until
the CNI has set the node up.

Agents only, for now. Growing the control plane means bringing the
cluster's datastore from one member to several, which isn't something
to do halfway, so `add-node` refuses a node whose type is `server`
rather than half-doing it.

### Before it connects to anything

The whole plan is worked out first, so a misspelled bundle at the end
of a pipeline fails now rather than twenty minutes in. `--dry-run`
never opens a connection at all, so it works against a cluster that
doesn't exist yet.

Two nodes that turn out to be the same machine stop the run before it
starts. That is an easy configuration mistake — a copied block with the
address changed and the port left alone, a `username` that overrides
what `~/.ssh/config` would have resolved — and without the check the
first sign of it is a cluster missing a node nobody can account for.

## Upgrading the operating system

```bash
community-cloud upgrade-os node-4 cc.config.json            # one node
community-cloud upgrade-os all cc.config.json               # every node in turn, servers last
community-cloud upgrade-os node-4 cc.config.json --dry-run  # every step, nothing run
```

Security fixes to ordinary packages install themselves. The `os-updates`
bundle, part of an install, sets up Ubuntu's `unattended-upgrades` for
that and holds back the kernel, NVIDIA's drivers, containerd and Nebula:
those take effect at a restart, or break something until there is one.
On a cluster from before it was added, run it once:

```bash
community-cloud run-bundle os-updates all cc.config.json
```

Everything held back waits for `upgrade-os`. `doctor` says what each node
runs, how many updates are waiting and whether it needs a restart.

One node goes through all of this before the next is touched:

1. **Can it be spared?** Every other node has to be Ready and not
   cordoned, and SeaweedFS whole. What already isn't working is noted.
2. **Download** the updates, while the node is still working.
3. **Drain** it. Postgres clusters with a single instance go into
   CloudNativePG's maintenance first, since their disruption budget
   otherwise never lets them be moved.
4. **Install and restart.** It's always restarted, so a node that can't
   come back is found out now. On a node with NVIDIA's driver, the new
   kernel is given its module first; see below.
5. **Back into service, and checked:** everything that was working is
   again, Cilium reaches every node, each Postgres on it takes a write,
   the NVIDIA driver still works if it did, and AppArmor isn't denying
   containers anything new.

The first node to fail stops the run, so with `all` the first one tries
a new kernel for the rest. To choose which that is, upgrade it by name
first. A node with nothing to install and no restart due is left alone,
unless its kernel has no module for its NVIDIA card.

**NVIDIA's driver is built for one kernel.** Ubuntu ships its module
for each kernel as a package of its own
(`linux-modules-nvidia-<driver>-<kernel>`), and a new kernel only brings
its module along when the package that follows the kernels
(`linux-modules-nvidia-<driver>-generic`) is installed, which
installing a driver by name doesn't always do. Without it a node
restarts into the new kernel, goes Ready and offers no GPU. So before
the restart, a node with the driver gets, in this order: that following
package, so later kernels look after themselves; failing that, the one
package for the new kernel; and where the driver is DKMS's, the
kernel's headers and a build. The driver stays the one it was, at the
same version. A node no module can be found for isn't restarted: it
stays drained, on the kernel its card works with, and says so.

`doctor` reports a node whose kernel has no NVIDIA module, and running
`upgrade-os` on it puts that right, restart included.

**Something on the node is down while it restarts.** A volume on a
node's disks can't go elsewhere, so whatever has one waits for its node:
minutes, with its databases' applications. While a lone server restarts
the Kubernetes API is away too, and what runs on other nodes keeps
running.

### When one stops partway

It says what failed and what state the node is in. Put it right and run
the same command again: the node carries a note of where it had got to
(the annotation `community-cloud.technology/os-upgrade`), so it carries
on, from any machine. Until then the node may be cordoned and its
databases in maintenance.

- **The drain didn't finish.** It names what stayed. `--skip-drain`
  stops the workloads with the node, and `--drain-timeout <seconds>`
  gives them longer.
- **No NVIDIA module for the new kernel.** The node is drained and
  hasn't restarted. Install a driver that has one for that kernel
  (`sudo ubuntu-drivers install` puts in Ubuntu's choice, which may be
  a newer driver), then run the command again.
- **It didn't come back.** Look at its console. An earlier kernel is
  under "Advanced options" in GRUB's menu. `--restart-timeout <seconds>`
  is for a machine that's slow to start.
- **AppArmor denies something new.** Look at what before going on. If
  it's harmless, running the command again takes that as your answer.
- **A kernel is no good.** Start the node on the earlier one, then hold
  it there and on the nodes not yet upgraded:
  `sudo apt-mark hold linux-image-generic linux-headers-generic linux-generic`.
  `upgrade-os` leaves held packages alone, and it and `doctor` list them.

### Ubuntu kernels from 7.0.0-41

On these, with a K3s older than 1.36.8 or 1.37.4, AppArmor stops the
processes in a container signalling each other
([containerd#14485](https://github.com/containerd/containerd/issues/14485)).
Postgres hangs: its pod says Running and it answers "too many clients".
`upgrade-os` won't move a node onto one until that's dealt with, and
`doctor` says when a node is on one already.

Upgrade K3s first: set `k3s.version` to `v1.36.8+k3s1`, `v1.37.4+k3s1`
or later (or leave it out, for the stable channel) and run the `k3s`
bundle on the servers, then the agents. The check is the last step of
that bundle, so `install` and `add-node` get as far as upgrading K3s on
a node that has the problem, and stop there if it still does.

A node with a corrected profile of its own at
`/etc/apparmor.d/cri-containerd.apparmor.d` is let through, and should
have that file removed once its K3s is upgraded, or it goes on being used
in place of containerd's. `doctor` and the `k3s` bundle say so when they
find one on a node whose containerd has the fix, without failing on it.
Removing the file is enough: containerd's own profile takes over the
next time the node restarts.

### What it doesn't do

Moving a node between Ubuntu releases, such as 24.04 to 26.04: drain it
and use `do-release-upgrade`, or take it out and add it back. Nor does it
upgrade K3s, which the `k3s` bundle does. It won't restart the machine
it's run from.

## A certificate that won't issue

A certificate is asked for as soon as an application's route exists,
which is usually before its hostname's DNS record does. cert-manager
looks the name up itself before it asks Let's Encrypt for anything, and
that first lookup is told the name doesn't exist. Resolvers remember a
"no" for as long as the zone says to, often half an hour, so the
certificate can sit unissued long after the record is there, its
challenge saying `no such host`.

Once the record resolves, start the certificate again:

```bash
community-cloud reissue-certificate methods-tls cc.config.json --namespace cc-office
community-cloud reissue-certificate methods-tls cc.config.json -n cc-office --dry-run  # every step, nothing run
```

It prints what the certificate was waiting on, deletes its unfinished
requests, and waits for cert-manager to make a new one and issue it,
five minutes unless `--wait` says otherwise. The certificate itself and
its Secret aren't touched, and one that is already issued is left
alone.

If it ends with the challenge still saying `no such host`, the
resolvers cert-manager asks (`1.1.1.1` and `8.8.8.8`; see
`k8s/certs/CertManager.values.yaml`) are still remembering the earlier
answer. Check with `dig +short <hostname> @1.1.1.1`, and run it again
once that answers.

A certificate that failed outright, with Let's Encrypt having refused
it, is a different case: cert-manager holds it back for a while before
trying again, and deleting its request doesn't shorten that.
`cmctl renew <certificate> -n <namespace>` asks for it now.

## Taking a node out

```bash
community-cloud uninstall node-4 cc.config.json
community-cloud uninstall node-4 cc.config.json --dry-run
community-cloud uninstall node-4 cc.config.json --skip-drain
```

This is the install read backwards, and only the part of it that
belongs to one machine:

```
cluster-online → drain → k3s-uninstall → node-removed → node-names
```

`node-names` lists the remaining nodes for CoreDNS again, so the one
that's gone stops being answered for. Nothing else here touches what
the cluster shares: Cilium, the Gateway, Helm and the charts. Those
are the cluster rather than the node, and removing them because one
machine is leaving would take the cluster down in order to shrink it.

**It keeps the data.** That is the whole distinction between this and
`clean`, and it is why the K3s install's own uninstall scripts aren't
used: `k3s-uninstall.sh` ends with `rm -rf /etc/rancher/k3s
/var/lib/rancher/k3s /var/lib/kubelet`, which on a server is the
cluster's datastore and its certificate authority. Removing the
software and removing what it was looking after are two decisions, and
running them as one means the careful version doesn't exist.

So what is left behind is:

| | |
|---|---|
| `/etc/rancher/k3s` | Configuration, registry credentials, the kubeconfig |
| `/var/lib/rancher/k3s` | The server's datastore and CA, an agent's certificates, the image cache |
| `/var/lib/kubelet` | Pod state, and the mount points node local volumes were attached at |
| every volume group | Where the data actually is — TopoLVM carves its volumes out of them |

A node uninstalled this way can be put back with `add-node` and finds
its images, its certificates and its volumes where it left them.

What *is* used from K3s's own scripts is `k3s-killall.sh`, which is
the half that changes no data: it stops the service, kills every
container and shim, and unmounts everything under `/run/k3s` and
`/var/lib/kubelet`. The unmounting matters more than it sounds, and
the clean section below says why.

### Draining first

Stopping K3s on a node kills whatever is running there. The pods come
back somewhere else a minute or two later, once the cluster notices —
which is fine for something stateless and is not fine for a database
being killed mid-write. Draining moves the work first and waits for it
to land.

Two flags are deliberately not passed to `kubectl drain`. `--force`
deletes pods belonging to no controller, and since nothing recreates
those it turns "move this workload" into "delete this workload"
without saying so. `--disable-eviction` ignores every disruption
budget in the cluster, which is the thing draining exists to respect.
So a drain that can't finish stops and says what held it up, and
`--skip-drain` is how you decide to stop the workloads instead.

`--drain-timeout <seconds>` bounds the wait, which matters because a
pod held by a disruption budget that can't be satisfied is never
evicted at all.

### Servers

```bash
community-cloud uninstall node-1 cc.config.json --server
```

A server is refused without `--server`, because uninstalling one
destroys the cluster: the datastore, the certificate authority and the
token all live on it, nothing here can put them back, and every agent
loses its control plane at once. It is the one operation in this tool
that no other command can undo.

`--server` on an agent is refused too: it agrees to destroying the
cluster, which uninstalling an agent isn't going to do, so it's more
likely a mistake about which node this is.

With the flag, the pipeline is just `k3s-uninstall`. There is nothing
to drain to — draining a control plane means evicting the pods that
would carry out the eviction — and nothing to be removed from.

Agents are taken out one at a time; `all` is refused, since draining
every node at once would mean waiting out every timeout and then
failing, having cordoned the whole cluster on the way. Take the agents
out one by one and the server last.

### When the cluster is already gone

Everything above needs a reachable control plane, to drain to and to
remove the node from. If the cluster isn't there any more, the
node-local half is a bundle like any other:

```bash
community-cloud run-bundle k3s-uninstall node-4 cc.config.json
```

## Cleaning up

```bash
community-cloud clean node-4 cc.config.json
community-cloud clean all cc.config.json
community-cloud clean node-4 cc.config.json --full          # cleans, then lists the volume groups
community-cloud clean node-4 cc.config.json --full --yes    # and destroys them
```

The other half of the decision: removing what the uninstall kept. Two
levels, because there are two sizes of loss.

By default it removes the K3s directories — the datastore, the
kubeconfig, the registry credentials, the image cache, and what is
left of the pod network. Painful, and all of it rebuildable by
installing again.

`--full` also destroys the volume groups this installer created, which
is where the data is: TopoLVM carves every persistent volume out of
them, so this is the contents of every database and every upload on
the node. Nothing here can put that back, so `--full` on its own does
the default clean — the K3s directories still go — then lists the
volume groups it would destroy and stops there:

```
cc-ssd-vg           931GB  4 logical volumes
    pvc-8f2a…         30GB
    …
Nothing was destroyed. The volume groups listed above hold what the
cluster stored on this node — run the same command again with --yes to
remove them.
```

Ownership comes from an LVM tag this installer wrote rather than from
the group's name. A group called `cc-ssd-vg` is *probably* one of
ours, and "probably" is not the standard to apply to something about
to be destroyed.

The `--yes` gate lives in the `storage-remove` bundle rather than in
the command, so that reaching it another way — `run-bundle`, a
pipeline in the configuration — is no shorter a path. `--keep-going`
doesn't get past it either: the step that does the removing checks for
approval as well as the step that asks for it, because a run told to
carry on past failures would otherwise note the refusal and walk
straight past it.

### Why it won't clean a running node

Cleaning refuses while K3s is running, and refuses while anything is
still mounted under `/var/lib/kubelet`, `/var/lib/rancher` or
`/run/k3s`. The second is
the one worth the trouble: `rm -rf /var/lib/kubelet` with a volume
still mounted underneath descends through the mount point and deletes
what is *in* the volume, which is exactly the data every other
decision here is arranged to protect. An uninstall unmounts those, so
the usual answer is to run one first.

### What is left alone

Cilium's datapath is removed by `clean` and reported by
`k3s-uninstall` rather than removed — the `cilium_*` interfaces, the
veth pairs and the eBPF programs attached to them belong to Cilium
rather than to K3s, and a node that is going back into a cluster may
well want them. A reboot clears them either way.

A node's mesh membership — Nebula or Tailscale — is left alone by
both. It is usually how you are reaching the machine.

## Tests

```bash
bun run test           # everything
bun run test:watch     # on change
bun test src/test/plugins.test.ts
```

They live in `src/test`, use the `node:test` API with `node:assert`,
and reach nothing outside the repository — no live node, no cluster, no
`cc.config.json`. The configuration they work against is the fixture in
`src/test/fixtures`, which sets every value the manifests reference and
holds no real credentials.

Nothing under `src/test` reaches a shipped binary: the build compiles
from `src/cli/installer.ts` and the bundler only follows imports, so a
file nothing imports is never seen.

**On the runner.** The tests are written against Node's own test API,
and `node --test` cannot currently run them:

- the codebase uses `enum` in nine modules, and Node's type stripping
  refuses non-erasable syntax — `--experimental-transform-types` used
  to handle it and is gone as of Node 26
- `src/util/embedded.ts` needs `bun:sqlite` to read the manifests
  compiled into the binary

So `bun test` is the runner, and it implements `node:test` faithfully.
Writing against the standard API rather than `bun:test` costs nothing
today and means the tests move if the runtime ever does.

### Scripts that need a real node

`src/test/manual` holds two that talk to a live machine, so they are
run by hand rather than by `bun test`:

```bash
bun src/test/manual/cliInstall.ts cc.config.json phoenix
bun src/test/manual/K3sInstall.ts cc.config.json phoenix
```

## Building

The installer ships as a single executable. It needs nothing on the
machine it runs on: no Bun, no Node, and no checkout of this
repository, because the manifests and values files under `k8s/` are
embedded in the binary.

```bash
cd installer
bun install
bun run build            # every platform
bun run build linux      # or a filter: linux, macos, windows, arm64, musl
bun run build linux-x64  # or one target by its exact name
```

Executables land in `installer/build/`:

| Target | File |
| --- | --- |
| Linux x64 (glibc) | `community-cloud-linux-x64` |
| Linux arm64 (glibc) | `community-cloud-linux-arm64` |
| Linux x64 (musl/Alpine) | `community-cloud-linux-x64-musl` |
| Linux arm64 (musl/Alpine) | `community-cloud-linux-arm64-musl` |
| macOS Apple silicon | `community-cloud-macos-arm64` |
| macOS Intel | `community-cloud-macos-x64` |
| Windows x64 | `community-cloud-windows-x64.exe` |
| Windows arm64 | `community-cloud-windows-arm64.exe` |

Every target cross-compiles from whatever machine you build on, so a
release can be cut from a laptop.

### Releases

`.github/workflows/installer.yml` builds every target on each pull
request and push to `main`, after the tests, and packs each into its
archive. It then unpacks each archive on its own operating system and
runs the executable from it: `--version`, the embedded
manifests and Headlamp plugins, and a template rendered with
`--dry-run`. The executables are kept as workflow artifacts for a week.

Pushing a tag `installer-v<version>` does the same and then publishes a
GitHub release with every executable, an archive of each (`.tar.gz`,
or `.zip` for Windows) and a `SHA256SUMS` file. The archives are what
Homebrew installs from and what most people should download: an
executable is nearly all Bun's runtime, and packs to under half its
size. The release script pushes the tag, from the repository's root:

```bash
bun scripts/release/installer.ts set 0.2.0   # package.json's version; commit and merge it
bun scripts/release/installer.ts --dry-run   # the checks alone
bun scripts/release/installer.ts             # the checks, then the tag, pushed
```

It tags only what's on `origin/main`, with nothing uncommitted, and
only a version newer than the last one released. The installer carries
manifests that pin images of ours, so it also refuses while one of
them names a release that isn't out yet: after Cirrus's version is set,
release Cirrus before the installer.

The tag's version is what the executables report with `--version`.
Builds that aren't releases report `package.json`'s version with the
commit on it, e.g. `0.1.0-dev.dcf704b`. A version with a hyphen in it,
like `0.2.0-rc.1`, is published as a pre-release.

The workflow then writes the Homebrew formula for the release, from
`scripts/release/homebrew/community-cloud.rb` and the release's
checksums. It installs and tests that with Homebrew on Linux and pushes it to
[Mellow-Technology/homebrew-tap](https://github.com/Mellow-Technology/homebrew-tap),
with a deploy key of the tap's in the secret `HOMEBREW_TAP_KEY`.
Pre-releases don't go there. If only this step fails, the release is
still out, and the job can be run again by itself.

### Embedded manifests

The manifests and values files under `k8s/` are compiled into the
binary as a SQLite database, so a released executable can apply them on
a machine that has never seen this repository.

They're referred to with an `embed://` URL, and the paths have no
`k8s/` prefix:

```bash
community-cloud run-template embed://ai/Models/Models.yaml cc.config.json --dry-run
community-cloud run-template embed://ai/Models/Models.yaml cc.config.json
community-cloud run-template ./ops/my-template.yaml cc.config.json -o delete
community-cloud list-embedded              # everything it carries
community-cloud list-embedded authentik    # filtered
```

**`run-template` applies what it renders** with `kubectl apply`, using
whatever kubeconfig this machine has, unless it's given `--dry-run`,
which prints the rendered manifest and stops. `-o delete` deletes
instead, `-n <node>` runs kubectl on that node over SSH, and
`--namespace` scopes the operation and says which namespace's
`.Values.mail` to render.

Where they come from depends on how the installer is run:

- **A compiled executable** carries `src/generated/embedded.sqlite`,
  which `bun run build` rebuilds before compiling, so anything added
  under `k8s/` is picked up automatically.
- **A run from a checkout** (`bun run cc`, the tests) builds the same
  database in memory from `k8s/` every time, and ignores the file. An
  edit to a manifest applies on the next run, with nothing to rebuild.

The file isn't committed; it's in `.gitignore`. A committed copy made
any two pull requests touching `k8s/` conflict over it. It only has to
exist for the import in `src/util/embedded.ts` to resolve, so
`bun install` writes it, and it can be written on its own with:

```bash
bun run build:embedded
```

The Headlamp plugins in `headlamp/plugins/` go into the same database,
built: each one's `dist/main.js` and `package.json`, stored as
`headlamp-plugins/<name>/`. Nothing here builds them, and a plugin
with no build is left out with a warning, so after changing one,
build it:

```bash
bun run build:plugins     # npm ci where needed, then npm run build, in each plugin
```

The database has one table, `files`, with `path` and `contents`
columns and a unique index on `path`. Building it is
`src/util/embeddedDatabase.ts`, shared by both.

From `k8s/`, only `.yaml` and `.yml` files are embedded — the READMEs
there are for people reading the repository, and nothing reads them at
runtime.

### Other scripts

```bash
bun run cc <args>        # run from source without building
bun run typecheck        # tsc --noEmit
bun run build:linux      # one platform's executables (also :macos, :windows)
bun run build:plugins    # the Headlamp plugins, which the installer carries
```

## Writing commands

A command is a string, an array of strings, or a function returning
either. Nearly all of them are several lines of shell, so the array
form is the usual one and the lines are joined for you:

```ts
{
  name: "wait-for-service",
  description: "Wait for the service to come up",
  command: [
    `for attempt in $(seq 60); do systemctl is-active --quiet ${SERVICE} && break; sleep 1; done`,
    `systemctl is-active --quiet ${SERVICE} || { echo "${SERVICE} never came up" >&2; exit 1; }`,
  ],
}
```

The lines are joined with a newline rather than `"; "`, which is what
the shell words taking a body straight after them require — `for x in
y; do; echo $x; done` is a syntax error, and an easy one to write when
a join is putting the separators in.

## Secrets in commands

Anything a command is given on its command line is readable by every
user on that node through a process listing, and gets quoted back in
error messages and logs besides. Credentials go over standard input
instead, which only the process reading it ever sees.

A command spec has two ways to do that:

```ts
{
  name: "write-config",
  description: "Write a config file that holds a password",
  command: [
    `sudo install -o root -g root -m 0600 /dev/null ${FILE}`,
    `sudo tee ${FILE} > /dev/null`,
  ],
  // A payload for the command to read
  stdin: (config) => buildFile(config),
}
```

```ts
{
  name: "install-something",
  description: "Run an installer that reads a token from its environment",
  env: { INSTALL_VERSION: "1.2.3" },
  // Read and exported by a preamble on the far side, so the value
  // never appears in an argument list
  secretEnv: (config) => ({ TOKEN: config.getToken() }),
  command: "sh ./install.sh",
}
```

Both accept a plain value or a function taking the same arguments a
command builder does. A few rules follow from a command having only
one standard input:

- `stdin` and `secretEnv` can't both be set on one command
- `secretEnv` values have to be single lines; a document belongs on
  `stdin`
- `secretEnv` can't be combined with `sudo`, which clears the
  environment it was given — the only way to put a value back is to
  name it in sudo's own arguments, which is the command line these are
  meant to stay off

Where a tool only accepts a secret as a flag, read it into a shell
variable and hand it over from there:

```ts
command: [
  "code=$(cat)",
  '[ -n "$code" ] || { echo "nothing on standard input" >&2; exit 1; }',
  'sudo dnclient enroll -code "$code"',
],
stdin: (config, context) => context.enrollmentCode,
```

That keeps the value out of the command this installer builds and out
of what SSH carries, though it still reaches the tool's own arguments
while it runs.

## Generated credentials

Some of what the cluster needs is a password that nothing outside the
cluster has any reason to know. The database roles under
`k8s/apps/office/Office.roles.yaml` are the case that drives this:
each reads its password from a Secret, and the Secret can't be checked
into the repository next to the manifest that names it.

So the installer invents them. A package declares what it needs and
the credentials are created between its chart and the manifests that
refer to them:

```ts
{
  name: "cloudnative-pg",
  // ...
  secrets: [
    {
      name: "twenty-crm",
      description: "the Twenty CRM database role",
      namespace: "cc-office",
      username: "twenty_crm",
      labels: { "cnpg.io/reload": "true" },
    },
  ],
}
```

By default each becomes a `kubernetes.io/basic-auth` Secret with a
three-word username and a five-word password, hyphen separated, drawn
from a word list seeded out of `node:crypto` — five words is about
fifty-five bits, and a phrase survives being read down a telephone in a
way a string of punctuation doesn't. `username` is only needed where
something downstream insists on a particular one; left out, it's
generated too. CloudNativePG is why it's set on every database role,
those in `Office.roles.yaml` and the ones Lago and Documenso
bring: a
role's Secret has to carry the role's own Postgres name, underscores
and all, and the role is refused outright if it doesn't.

Not everything a package needs is a login, so a definition can ask for
something else instead (see `SecretDefinition` in
`src/cli/commands/Secrets.ts`):

| Field | Makes |
|---|---|
| `keyBytes` | A random key of that many bytes, in hex, for the encryption keys that refuse a phrase for being the wrong length. |
| `certificate` | A self-signed certificate, as a PKCS#12 bundle and the passphrase sealing it — Documenso signs documents with one. |
| `privateKey` | An RSA private key in PEM — Lago signs its sessions with one. |
| `connectionString` | A URL for cc-postgres built from a role's credentials, for something that wants one string — Mattermost's operator. |

`type` sets a different Secret type, and `labels` adds labels some
operators find their Secrets by.

**A password is created once and never rewritten.** The command looks
first and does nothing if the Secret is there, so running an install
again doesn't rotate the credentials half the cluster is already using.
Nothing records what was generated, either — it exists in the cluster
and nowhere else:

```bash
kubectl -n cc-office get secret twenty-crm \
  -o jsonpath='{.data.password}' | base64 -d
```

To rotate one deliberately, change it in the Secret — or delete the
Secret and install again for a fresh one. The role's password follows
within a few seconds, so anything holding a live connection will need
restarting.

That last part is what the `cnpg.io/reload` label above buys. The part
of CloudNativePG that talks to Postgres can't read Secrets on purpose,
since the permission to read one is the permission to read all of them
in the namespace; the operator watches them instead and pokes the role
when one changes. It only watches Secrets carrying that label. Without
it the first password is applied — the role is retried until its Secret
appears — and no later one ever is.

## Contributing

Contributions are welcome. The one thing worth knowing before writing a command: see [Writing commands](#writing-commands) and [Secrets in commands](#secrets-in-commands) above.

## License

The installer is licensed under the **GNU Lesser General Public
License, version 3 or later** (LGPL-3.0-or-later). See
[LICENSE.md](./LICENSE.md), with the licence texts themselves in
[COPYING.LESSER](./COPYING.LESSER) and [COPYING](./COPYING).

The rest of the repository is [MIT](../LICENSE.md).
