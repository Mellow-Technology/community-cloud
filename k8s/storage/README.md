# Community Cloud — Storage

Local block storage, the classes that expose it, and object storage.

## Local storage: TopoLVM

TopoLVM is a CSI driver that hands a pod a logical volume from a
volume group on the node it's scheduled to. Local storage rather than
distributed: it's simpler, it's faster, and most applications would
rather have speed than the ability to move a volume between machines.
Anything that needs its data in more than one place — a database with
replicas, object storage — handles that itself.

| File | What it is |
|---|---|
| `TopoLVM/TopoLVM.values.yaml` | TopoLVM's Helm values, and where the device classes are defined. |

### Device classes

Storage performance should be predictable rather than a lottery. A
database asking for fast storage shouldn't land on a spinning disk
because that's what had room. So volumes are carved out of a volume
group chosen for what the disks in it actually are:

| Device class | Volume group | For |
|---|---|---|
| `ssd` | `cc-ssd-vg` | NVMe. The fastest, and the default. |
| `ssd-sata` | `cc-ssd-sata-vg` | Solid state behind a SATA controller. |
| `ssd-cache` | `cc-ssd-cache-vg` | An SSD fronting spinning disks. **Not yet implemented — see below.** |
| `hdd` | `cc-hdd-vg` | Spinning disks. The slowest and the largest. |

This file is the source of truth. The installer reads the device
classes out of it and creates exactly those volume groups, so adding a
class here is all it takes — the names aren't written down anywhere
else.

### How the volume groups get made

`community-cloud run-bundle lvm <node> cc.config.json` looks at every
block device on a node, works out which are free, sorts them by what
they are, and builds the groups.

A disk is only touched if it is demonstrably unused: no partitions, no
filesystem signature, not mounted, nothing holding it, not removable,
not read-only. Anything else is reported with the reason and left
alone. There is no flag to override that — if you meant to reuse a
disk, wipe it yourself first.

Everything the installer creates carries LVM tags: `community-cloud`
on both the physical volumes and the volume groups, plus
`cc-class-<name>` saying which device class it serves. So ownership is
a property of the object rather than a guess from its name:

```bash
sudo vgs @community-cloud     # only ours
sudo pvs @cc-class-hdd        # only the bulk storage
```

Which disks to use can be narrowed per node — see `storage` in the
[installer README](../../installer/README.md#storage).

### On `ssd-cache`

LVM can put an SSD in front of a spinning disk, and the device class
is reserved for that. It isn't implemented, because TopoLVM can't
deliver it: a device class supports only `name`, `volume-group`,
`spare-gb`, `default`, `stripe`, `stripe-size` and `lvcreate-options`,
with no cache support of any kind. An LVM cachevol or cachepool
attaches to exactly one logical volume, so it can't serve a class that
creates volumes on demand.

Doing it properly means caching *below* LVM, where TopoLVM can't see
it — `bcache` or `dm-writecache` over the spinning disk, `pvcreate` on
the result, volume group on top. Every volume in the group is then
transparently cached. That's a kernel module and a device format, so
it's a decision rather than a detail.

## Storage classes

| File | Class | Device class |
|---|---|---|
| `StorageClass/cc-local-ssd-fast.yaml` | `cc-local-ssd-fast` | `ssd` |
| `StorageClass/cc-local-ssd-sata.yaml` | `cc-local-ssd-sata` | `ssd-sata` |
| `StorageClass/cc-local-hdd.yaml` | `cc-local-hdd` | `hdd` |

All three use XFS, `Retain`, `allowVolumeExpansion`, and
`WaitForFirstConsumer` — which matters for local storage, since the
volume can only be made once the pod's node is known.

`cc-local-ssd-fast` is the cluster default, so a PVC that doesn't ask
for a class gets fast local storage.

A class only gets volumes on nodes that have its volume group, and a
claim on one no node has waits forever. `ssd-cache` has no class
until it's implemented (see above).

These are what a WebApplication's `volumes` mean by their `type`:
`fast` is `cc-local-ssd-fast`, `sata` is `cc-local-ssd-sata`, and `hdd`
is `cc-local-hdd` (see operators/cirrus/README.md).

`Retain` means deleting a PVC leaves the volume behind. Reclaiming it
is a manual step, on the grounds that losing data is worse than
tidying up by hand.

## Object storage: SeaweedFS

| File | What it is |
|---|---|
| `SeaweedFS/SeaweedFSOperator.values.yaml` | The operator's Helm values: it prefers a node with an API server. |
| `SeaweedFS/SeaweedFS.namespace.yaml` | Its namespace, labelled so the cluster Gateway takes its listeners. |
| `SeaweedFS/SeaweedFS.yaml` | The cluster, as a `Seaweed` resource, and the grant saying which namespaces may keep buckets in it. |
| `SeaweedFS/SeaweedFS.network.yaml` | S3 on `values.domain.storage`, through the cluster Gateway. |

[SeaweedFS](https://github.com/seaweedfs/seaweedfs) provides
S3-compatible object storage. It's run by the
[SeaweedFS operator](https://github.com/seaweedfs/seaweedfs-operator),
which the `seaweedfs` package installs into the `seaweedfs` namespace
(chart 0.1.43, pinned), and the cluster is the `Seaweed` resource
`seaweed` in the same namespace.

By default it's the smallest cluster the operator makes: one master,
one volume server, one filer and one S3 gateway, keeping one copy of
everything. That's a single point of failure on purpose, as a starting
point that's easy to verify before anything is spread across machines.
A cluster with the nodes for more asks for it in the configuration:

```json
"storage": {
  "objectStorage": { "masters": 3, "volumeServers": 3, "copies": 2 }
}
```

| Key | Meaning | Default |
|---|---|---|
| `masters` | How many masters. Odd, so they can agree on a leader: 1, 3 or 5. | 1 |
| `volumeServers` | How many volume servers. Each is on a `storage-local` node of its own, with a claim of `objectStorageGb`. | 1 |
| `copies` | How many copies of each object, each on a different volume server, and so a different node. No more than `volumeServers`. | 1 |

Preflight refuses more volume servers than there are `storage-local`
nodes, since the extra one would wait for a node forever. It warns of
as many copies as servers (above one): every copy has to be written,
so with one server down writes stop until it's back.

### A home site

SeaweedFS writes every copy of a chunk before it answers, and asks its
master leader for room for every chunk. With storage nodes in more
than one region, a copy or the leader can be a continent away, and
every write waits on that distance. (Prime's did: every write waited on
a copy in Germany, and uploads ran at about 4 MB/s.) `home` puts
everything in one region:

```json
"storage": {
  "objectStorage": {
    "home": "sea",
    "masters": 3,
    "volumeServers": 3,
    "copies": 2,
    "hdd": { "volumeServers": 1, "copies": 1 }
  }
}
```

| Key | Meaning | Default |
|---|---|---|
| `home` | The region, as the nodes' `region`, that SeaweedFS runs in. Needed with storage nodes in more than one region (preflight warns without it). | none: the old layout |
| `hdd.volumeServers` | A second tier on spinning disks, at home, each on a node of its own. | none |
| `hdd.copies` | How many copies a bucket on HDD keeps, and so the cluster's default replication. No more than `hdd.volumeServers`. | 1 |
| `hdd.sizeGb` | Each HDD server's claim. | `objectStorageGb` |

With a home:

- **Volume servers** are groups in the resource's `volumeTopology`, one
  per tier, `ssd` (on `cc-local-ssd-fast`) and `hdd` (on
  `cc-local-hdd`), kept to the home region and one to a node within a
  group. Each is told it's in the home data center and rack, so copies
  stay on other servers there, on one LAN. TopoLVM only places a
  claim where its class has room, so the HDD group lands on the nodes
  with spinning disks.
- **Masters** run at home, one to a node, so the leader always does.
- **The filer and S3** run at home, S3 beside the filer, and the filer
  writes to volumes there: on HDD when there's an HDD tier, on SSD when
  there isn't.
- **Preflight** refuses a home no storage node is in, and more masters
  or volume servers of either tier than home has storage nodes.

Without a home (or an `hdd` tier, which needs one: a cluster whose
storage is all in one region has that region as its home by itself),
the resource is the one it always was: one StatefulSet of volume
servers wherever there are storage nodes. Single-node and one-site
clusters need nothing new.

### SSD or HDD, per bucket

SeaweedFS sorts volumes by a disk type. The SSD group says it's `ssd`
and the HDD group keeps SeaweedFS's default, `hdd`.

Object storage is mostly cold: uploads, attachments, archives, media.
So with an HDD tier, **HDD is where a bucket goes unless it says
otherwise**: the filer writes to SeaweedFS's default type, and the
cluster's default replication is the HDD tier's (`hdd.copies`). A bucket
that's read and written a lot, such as a build cache, asks for SSD in
its `placement`, which the operator applies as an `fs.configure` rule
for the bucket's path:

```yaml
apiVersion: seaweed.seaweedfs.com/v1
kind: Bucket
metadata: { name: build-cache, namespace: cc-office }
spec:
  clusterRef: { name: seaweed, namespace: seaweedfs }
  placement:
    diskType: ssd
    replication: "001"   # 00<copies - 1>: the SSD tier's copies, not the default
```

Give a hot bucket the SSD tier's replication: the cluster default is
the HDD tier's. Without an HDD tier there's only SSD, and every bucket
is on it as before. (Checked on SeaweedFS 4.48, with a filer and a
separate S3 gateway: with no rule, writes go to the filer's default; a
bucket rule of `ssd` or `hdd` sends them to that group.)

Moving data from SSD to HDD as it cools, and copies kept elsewhere, are
Community Cloud Pro's (CC-105).

### Moving an existing cluster to a home

Setting `home` on a cluster that already has data changes where its
volume servers are, so it's a step of its own. With the operator here
(0.1.43), once `volumeTopology` has groups the old `seaweed-volume`
StatefulSet is no longer managed, but it isn't deleted either: its
servers keep serving what they hold while the data moves.

1. **Make room at home.** The new groups make new claims of
   `objectStorageGb` on home nodes alongside the old ones until those
   are emptied.
2. **Set `home`** (and `hdd` if wanted) and run the `seaweedfs`
   package. The `ssd` group comes up; the masters, filer and S3 are
   rescheduled at home.
   - With an `hdd` tier, buckets with no `placement` write new data to
     HDD from here on, with the HDD tier's copies. Give the hot ones an
     SSD placement first (above).
   - A master whose claim is on a node outside home can't move with
     it: delete that master's pod and claim (`seaweed-master-<n>`), and
     it comes back at home and rejoins. Its state is the highest volume
     ID and the file ID counter, which the others have.
3. **Move the volumes** off the old servers, with `weed shell` against
   the master:
   ```
   volume.fix.replication          # without -apply first: what it would do
   volume.move -source <old> -target <new> -volumeId <n>   # per volume
   volume.list                     # until the old servers hold nothing
   ```
4. **Remove the old servers**: delete the `seaweed-volume` StatefulSet,
   then its claims (`mount0-seaweed-volume-<n>`) once their volumes
   are gone. The classes are `Retain`, so the volumes underneath need
   deleting too.

Rehearse it with `-apply` off, and on a quiet afternoon.

- **Storage**: claims on `cc-local-ssd-fast`. Each volume
  server's holds the data and is sized from
  `storage.allocations.objectStorageGb` (see below). The master's
  (1 GiB) and the filer's (5 GiB) hold the cluster's state and the
  names of everything stored, and are fixed. Because the volumes are
  local, each pod stays on the node where its claim was first made.
- **Access**: S3 on `seaweed-s3.seaweedfs.svc:8333` inside the
  cluster, which is what applications talk to. Buckets are addressed
  by path, and SeaweedFS accepts whatever region a request is signed
  for, so clients can leave theirs at `us-east-1`. The manifests read
  both from `.Values.objectStorage`.
- **From outside**: the same S3 on `values.domain.storage`, with a
  certificate from cert-manager. It's there for links applications
  hand to browsers — Authentik's web interface loads icons and
  backgrounds straight from its bucket. Authentik's links on that
  domain aren't signed, so its bucket allows anonymous reads of an
  object by name (`anonymousRead`), though not listing. Every other
  bucket needs keys, or a link signed with them. Lago and Twenty send
  their files on themselves instead, and never hand out a link to
  SeaweedFS.
- **Version**: SeaweedFS itself is pinned in the resource, since the
  operator doesn't choose one.

### Buckets

An application doesn't use any cluster-wide key. It asks for its own
bucket and keys to only that bucket, with three of the operator's
resources in its own namespace:

- a `Bucket`, naming who may do what with it;
- an `S3Identity`, the user those keys belong to;
- an `S3Credentials`, which has the operator make a key pair and
  write it into a Secret beside it, under `accessKey` and
  `secretKey`.

`k8s/apps/lago/Lago.bucket.yaml` is the example, and Twenty's,
Mattermost's and Authentik's `*.storage.yaml` are the same shape. The package lists
the bucket and the credentials under `ready`, so the install waits for
the operator to finish before it waits for the application.

These point at a cluster in another namespace, which the operator
refuses unless a `ResourceReferenceGrant` in `seaweedfs` allows it.
The grant in `SeaweedFS.yaml` lets in any namespace labelled
`storage.community-cloud.technology/buckets: "true"`, which `cc-office`
is. Another namespace gets buckets by carrying the label too.

A bucket outlives its resource: the operator's default is to keep it
and everything in it. The user and its keys don't, so removing an
application's resources revokes its access and keeps its files.

Two settings in `SeaweedFS.yaml` are less obvious than they look.
Every bucket is a collection of volume files of its own, and the
volume server sizes how many it can hold from its disk. At
SeaweedFS's default of 30 GB a volume, a 50 GiB disk would have room
for one bucket, so the limit is 1 GiB. And a new bucket is given seven
volumes at a time by default, which with one copy of everything fills
those slots after about seven buckets, so it's two.

### Not yet

- **Signing in through Authentik.** The operator has an
  `S3OIDCProvider` resource for handing out S3 keys to people signed
  in elsewhere, but in this release it isn't wired up and is switched
  off. The other way SeaweedFS can do it, a fixed IAM file, freezes the
  store the per-application keys live in. Its admin UI has a password
  of its own and isn't installed.
- **Backups and copies off-site.** The operator can snapshot the
  filer's metadata on a schedule, and mirror the data elsewhere.
  Neither is set up; they're Community Cloud Pro's (CC-105).
- **Moving cold data to HDD.** Buckets pick a tier (above), but
  nothing moves volumes between them as they cool (`volume.tier.move`
  on a schedule). Pro's too.
- **More than one filer.** That needs a filer store shared between
  them; one filer, on its own leveldb, is still a single point of
  failure.

## How much each service gets

The services that claim local storage share the same volume groups,
so their sizes are set together in the installer configuration
rather than in each manifest:

```json
"storage": {
  "allocations": { "databaseGb": 30, "objectStorageGb": 50 }
}
```

| Key | For | Default |
|---|---|---|
| `databaseGb` | The shared Postgres cluster, `cc-postgres` | 30 |
| `objectStorageGb` | Each of SeaweedFS's volume servers | 50 |
| `mariadbGb` | The shared MariaDB, `cc-mariadb`, with the `mariadb-operator` package | 10 |
| `clickhouseGb` | The shared ClickHouse, `cc-clickhouse`, with the `clickhouse-operator` package | 10 |
| `projectsendGb` | ProjectSend's files: its volume, or with `values.projectsend.storage` `s3`, its bucket's quota instead | 50 |

The manifests read these back as `.Values.databaseVolumeSize`,
`.Values.objectStorageVolumeSize`, `.Values.mariadbVolumeSize`,
`.Values.clickhouseVolumeSize` and
`.Values.projectsendVolumeSize`. SeaweedFS claims `objectStorageGb`
once per volume server. The classes allow expansion, so a
size can be raised and the claim grows to match on the next install.
A size can't be lowered. The sum has to fit on the storage nodes,
along with the fixed claims on `cc-local-ssd-fast`: the 6 GiB
SeaweedFS's master and filer claim, Redis's 5 GiB, RabbitMQ's 5 GiB
with the `rabbitmq-operator` package, and Picoclaw's 10 GiB with
`picoclaw`. A
claim bigger than the volume group behind it doesn't fail. It waits,
with its pod stuck in Pending.

## Where nodes come into it

TopoLVM's controller, lvmd and node components all schedule only onto
nodes labelled `node-role.kubernetes.io/storage-local=storage-local`,
which the installer applies from the `roles` on a node. A node without
that role isn't running out of storage — it simply doesn't offer any,
and TopoLVM won't schedule volumes there.

### Nodes that can't serve every class

Not every machine has one of each kind of disk in it, and a Community
Cloud is usually built out of whatever hardware people have. A node
with SSDs and nothing spinning is a perfectly good node for the classes
it does have.

lvmd disagrees. It's handed a list of device classes and refuses to
start unless every volume group in that list is on the node it landed
on, so one missing group means the node serves none of them and
CrashLoopBackOffs:

```
"msg":"volume group not found","volume_group":"cc-hdd-vg","error":"not found"
```

This is stricter than the rest of lvmd needs — its capacity reporting
already iterates the volume groups that exist and skips device classes
it can't place, so a class with no group would simply never be offered.
Only the startup check objects. The exact lines are cited in
`TopoLVM/TopoLVM.values.yaml`, and the real fix is upstream.

Until then the installer works around it. Once a node's volume groups
exist, the `lvm` bundle records which device classes it can serve and
`nodeLabels` puts them on the node as a single label:

```
storage.community-cloud.technology/classes=hdd.ssd
```

Installing the charts then reads those labels back and renders one lvmd
configuration per distinct combination — TopoLVM's `additionalConfigs`
— each offering only the classes those nodes actually have. One per
combination rather than one per class, because a node can only use one
lvmd: `topolvm-node` is given a single socket path. A single label
holding the whole set, rather than one per class, is what keeps the
selectors non-overlapping, which the chart requires.

So run the bundles in that order, and re-run `helm-charts` after the
storage on a node changes:

```bash
community-cloud run-pipeline lvm,nodeLabels <node> cc.config.json
community-cloud run-bundle helm-charts <node> cc.config.json
```

A cluster where nothing has been labelled yet — a first install —
offers every node every class, which is the behaviour from before this
existed. So does a node nothing has labelled in a cluster where others
have been: it stays on the lvmd that names every class until the
bundles above are run against it, so labelling one node never takes
lvmd, and the volumes it serves, away from the rest. When a node's shape does change it moves between lvmd
DaemonSets, and `topolvm-node` will crash once or twice while the
socket is absent before reconnecting on its own.
