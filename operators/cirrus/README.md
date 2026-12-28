# Cirrus

Cirrus runs web applications on Community Cloud. A `WebApplication`
says what an application needs, and Cirrus builds it out of the
services the cluster already runs:

| Asked for | What Cirrus makes | Through |
|---|---|---|
| always | a Deployment and a Service | Kubernetes |
| `hostnames` | a ListenerSet on `cc-letsencrypt-web-gateway`, a route, an HTTP→HTTPS redirect, and a certificate, for each hostname its namespace [holds](#whose-hostname-it-is) | the Gateway API, cert-manager |
| `postgres: {}` | a role and a database in the namespace's own Postgres, `cirrus-postgres` | CloudNativePG |
| `bucket: {}` | a bucket, an S3 user limited to it, and its keys | the SeaweedFS operator |
| `rabbitmq: {}` | a vhost, and a user limited to it | RabbitMQ's topology operator |
| `volumes` | a PersistentVolumeClaim for each, on one of Community Cloud's storage types, mounted into every copy; or a RAM disk | TopoLVM, Kubernetes |
| `connections` | environment variables for each ServiceOffering it uses: `<NAME>_HOST`, `_PORT`, `_URL`… | ServiceOfferings |
| `offers` | a ServiceOffering for its own Service, so others can connect to it | ServiceOfferings |
| `migrations` | a Job, run with each new image before the rollout | Kubernetes |
| `secrets` | a variable for each, read from the application's Secret `<app>-secrets` | Kubernetes |
| `shared` | a variable for each of the namespace's shared values, from `community-cloud-env` | Kubernetes |
| `source.gitlab` | a project webhook; each successful pipeline on `ref` rolls out | GitLab's API |
| `source.forgejo` | a hook for images pushed to Forgejo's registry; each one for a commit on `ref` rolls out | Forgejo's API |
| `source.github` | a repository webhook; each image pushed for a commit on `ref` rolls out | GitHub's API |

It runs in `community-cloud`, and the installer's `cirrus` package
installs it along with everything above.

It also runs ExternalDNS for each `DnsProvider`, so a namespace's
hostnames are put in DNS without anyone editing records; see
[Publishing DNS](#publishing-dns).

And it looks after each `Organization`: a customer's or a team's
namespaces, the limits they share, who's let in, and the agents its
owners make; see [Organizations](#organizations).

## A WebApplication

```yaml
apiVersion: community-cloud.technology/v1alpha1
kind: WebApplication
metadata:
  name: shop
  namespace: acme
spec:
  image:
    repository: registry.gitlab.com/acme/shop
    tag: main
  healthCheck:
    path: /up
  hostnames: [shop.acme.example]
  postgres: {}
  bucket:
    quota: 5Gi
  rabbitmq: {}
  migrations:
    command: ["bin/rails", "db:migrate"]
  source:
    gitlab:
      project: acme/shop
      ref: main
      tokenSecret:
        name: gitlab-token     # key "token" by default
      # imageTag: "{ref}-{short_sha}"  # only if CI doesn't tag by commit
```

More in [examples/](./examples):

| Example | Shows |
|---|---|
| [`static-site.yaml`](./examples/static-site.yaml) | The least there is: an image on two hostnames, no source |
| [`rails-app.yaml`](./examples/rails-app.yaml) | Everything at once — Postgres, a bucket, RabbitMQ, migrations, GitLab — with the labelled namespace and token Secret it needs |
| [`forgejo-app.yaml`](./examples/forgejo-app.yaml) | Deployed from the cluster's own Forgejo, with the namespace's Forgejo capability and no token to give |
| [`github-app.yaml`](./examples/github-app.yaml) | Deployed from a repository on GitHub, with its image in GitHub's registry |
| [`internal-api.yaml`](./examples/internal-api.yaml) | No hostname, a self-managed GitLab, a release branch and a custom image tag |
| [`uploads-app.yaml`](./examples/uploads-app.yaml) | Volumes: uploads on spinning disks and a cache on NVMe |
| [`connected-apps.yaml`](./examples/connected-apps.yaml) | Connections: one application offering itself to another namespace, another connecting to it, and an offering written by hand for a Redis |
| [`domain.yaml`](./examples/domain.yaml) | A namespace proving a domain is its own, and an application served under it |
| [`dns-provider.yaml`](./examples/dns-provider.yaml) | A DnsProvider publishing one namespace's hostnames in Cloudflare, and its credentials |

`tests/examples.rs` reads every WebApplication and DnsProvider in there with the
operator's own types, so a field the operator doesn't know as typed
fails the build — though an unknown field is ignored, as the API
server's pruning would.

`kubectl get webapp` shows the deployed image, readiness and address.
`kubectl describe webapp shop` shows the conditions — `Provisioned`,
`RolledOut`, `Healthy`, `WebhookRegistered`, `ReleaseChecked` and
`Ready` — and what each is waiting on. One that waits for its releases
to be promoted has `Promoted` too (see "Waiting to be promoted").

`Ready` means Cirrus has done its part: everything is provisioned and
the newest image rolled out. `Healthy` is how the pods are doing
since then, read from the pods themselves, which Cirrus watches:

| Reason | When |
|---|---|
| `PodsReady` | every pod asked for is ready |
| `PodsStarting` | fewer are ready than asked for, with nothing wrong yet |
| `PodsDegraded` | something is serving, but a pod is stuck, or a container restarted in the last 15 minutes |
| `PodsFailing` | nothing is serving, and a pod is stuck |
| `NotDeployed` | there's no Deployment yet |

A pod is stuck when a container is in `CrashLoopBackOff`,
`ImagePullBackOff` or another state that waiting won't fix, when it
can't be scheduled, or when it's been running for five minutes
without passing its readiness check. The message names the pods and
why, such as the last exit of a crash looping container. `ReleaseChecked` is false when Cirrus couldn't
ask GitLab for the newest release (reason `CheckFailed`); it tries
again within a couple of minutes, and until then runs the last release
it found, or `spec.image.tag` if it never found one. When GitLab
refuses, the message says whether the token's scope or its user's role
is what's missing.

Two refusals are about the token rather than the project, and Cirrus
waits them out for every application that uses the token instead of
asking again for each:

- **GitLab is limiting the token (429).** GitLab says when the limit
  resets, and the message gives that time: "GitLab is limiting
  requests made with this token (throttle_authenticated_api) until
  02:14 UTC". Nothing is asked with the token until then. Some of
  GitLab's limits don't say, and for those Cirrus waits a minute, then
  two, doubling up to an hour, and the message says when it asks next.
- **The token expired or was revoked (401).** Asking again won't
  change the answer, and a token that keeps being refused gets the
  cluster's address limited as well. Cirrus asks once more after five
  minutes, then ten, doubling up to an hour. Put a new token in the
  Secret and it's used on the next pass, with no wait.

GitLab.com's limits are per user, so a personal token shares its
allowance with everything else that person's account does, and they
are per minute and per hour:
[its rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/)
lists them. The waits are kept in memory, so a restarted Cirrus asks
once per token and is told again.

The same is published for Prometheus on port 9090, at `/metrics`
(`CIRRUS_METRICS_ADDRESS`), which no Service or route leads to:

| Metric | What it says |
|---|---|
| `cirrus_forge_check_failing{namespace, name, forge, reason}` | 1 while the last attempt to ask the forge failed. `reason` is `rate_limited`, `token_refused`, `forbidden` or `other`; only GitLab's failures are told apart, the others are `other` |
| `cirrus_forge_last_checked_timestamp_seconds{namespace, name, forge}` | when the forge last answered |
| `cirrus_forge_tokens_waiting{url, reason}` | how many tokens Cirrus is making no requests with, for a forge |
| `cirrus_webhook_deliveries_total{address, forge}` | webhook deliveries that proved they were from their forge, since Cirrus started. `address` is `new` or `old`: see [Webhook addresses and answers](#webhook-addresses-and-answers) |

The installer's monitoring package scrapes it and alerts when a
namespace's applications have been failing for an hour
(`ApplicationsCannotCheckForge`, in `k8s/monitoring`), with a "Forge
checks" dashboard in Grafana.

It's also false, with reason `NoImage`, when the newest successful
pipeline's image can't be found (see [Finding the image](#finding-the-image)).
That isn't retried, since asking again won't change it. Cirrus looks
back through the last few pipelines for one that did publish an image
and rolls that out, and the message lists the tags the registry does
have, with the `imageTag` that matches them when one of the usual ones
does.

### Its port

Left out, `port` is read from the image: the one TCP port its
Dockerfile `EXPOSE`s, from the image's config in its registry. Cirrus
reads it once per image, with the pull Secrets the pods use
(`imagePullSecrets`, or the namespace's defaults), and records it in
`status.imagePorts`. `status.port` is the port the Service is on.

An image that declares no port, or several, isn't guessed at:
`RolledOut` is False with reason `PortUnknown`, names the ports it
found, and asks for `spec.port`. So is one whose registry can't be
read, which is retried. Either way the image isn't migrated for or
rolled out, and what's running keeps running. Setting `port` skips all
of this.

A new image that declares a different port is rolled out on it. The
Service and route move to the new port with it, and other
applications reaching it by `<app>:<port>` have to follow.

### How its pods are locked down

Every container Cirrus runs for an application (its Deployment, its
migration Job and the Jobs that move a volume) is set up like this:
- `allowPrivilegeEscalation: false`;
- no service account token mounted, since an application has no
  business with the cluster's API.

An image whose `USER` is a number other than 0, such as `1000` or
`65532:65532`, also gets `runAsNonRoot` and drops every capability.
That's only done when the image says so. Images like nginx start as
root and drop to another user themselves, which needs root's
capabilities. And the kubelet refuses `runAsNonRoot` for a user given
by name, since it can't check one. The user is read from the image's
config once per image and recorded in `status.imageUsers`. A registry
that can't be read leaves the pod as it would otherwise be, rather
than holding the rollout up.

The namespace itself is held to Pod Security's `baseline` by the
installer, so nothing in it can be privileged whatever its manifest
says.

### What the image asks for

An image can say what it needs with labels in its Dockerfile, so its
WebApplication needn't:

```dockerfile
LABEL technology.community-cloud.postgres="true" \
      technology.community-cloud.migrate="[\"bin/rails\",\"db:migrate\"]" \
      technology.community-cloud.health="/up"
```

| Label | Fills in |
|---|---|
| `technology.community-cloud.postgres="true"` | `postgres: {}` |
| `technology.community-cloud.rabbitmq="true"` | `rabbitmq: {}` |
| `technology.community-cloud.bucket="true"` | `bucket: {}` |
| `technology.community-cloud.migrate` | `migrations.command`: a JSON array, or a string run with `/bin/sh -c` |
| `technology.community-cloud.health` | `healthCheck.path` |
| `technology.community-cloud.connects` | `connections`, to offerings found by the APIs they speak (below) |

Cirrus reads them from the image being rolled out, from its config in
the registry as it reads `EXPOSE`, once per image, before anything is
provisioned for it, so a new image's database is there before its
migrations run (`src/reconcile/labels.rs`). Meteorologist's MCP tools
hand an agent the same labels to write into a project's Dockerfile.

- The spec wins: a field it sets is used as it is, and the label for it
  is ignored. `detect: false` ignores every label.
- A service an image asked for stays once a later image stops asking:
  taking a database away is for the spec, not a side effect of editing
  a Dockerfile. The migration command and the health check follow the
  image.
- What was filled in is in `status.detected.applied`, each with its
  field, its value, `evidence: image label` and the image it came from.
  The labels themselves are kept beside it, so the registry is asked
  once per image.
- `LabelsRead` says what was used. It's False with `UnknownLabels` for
  a `technology.community-cloud.*` label it doesn't know, such as a
  typo, or one with a value it can't use, and `NotRead` when the
  registry couldn't be read, when what was filled in before stands.
  It's False with `NoOffering` when a connection `connects` asks for
  has no offering to be made to (below). None of these stops a rollout.

**Connections by what they speak.** `connects` lists the connections
an image needs by the APIs the service has to speak (a
ServiceOffering's `apis`, under "Connecting to services"), rather than
by an offering's name, which differs between clusters:

```dockerfile
LABEL technology.community-cloud.connects="llm=openai.chat-completions+openai.embeddings, files=s3"
```

Each entry is `name=api`, or `name=api+api` for one service speaking
both; an API alone is its own name (`s3` gives `S3_URL`). The name is
the connection's, so the variables are known in advance: here
`LLM_URL`, `LLM_HOST` and the rest, and `FILES_URL`.

- The offering is one the application may connect to, its own
  namespace's or one shared with it, and exactly one has to speak
  every API asked for. When several do, exactly one of them in its own
  namespace will also do. With none, or several, nothing's connected
  and `LabelsRead` (`NoOffering`) says which, for a person to connect
  one in the spec; a new or changed offering has it looked for again.
- A connection the spec has by that name wins, whichever offering it's
  to.
- Once chosen, an offering stays chosen while it's there and speaks
  the APIs, even when another that does comes along: an application
  doesn't move between services by itself. Like a service, a
  connection stays once an image has asked for it.
- It's in `status.detected.applied` as `connections.<name>`, with the
  offering as `<namespace>/<name>` and the APIs, and the offering
  lists the application among its consumers.

A connection in the spec can say the same with `apis`, the APIs the
application uses through it. Cirrus doesn't act on it; it's what
Meteorologist writes into the `connects` label.

Reading them means asking the image's registry even when `port` is set,
with the same pull Secrets. `detect: false` skips that too.

### What the application is given

- **Postgres:** the Secret `<app>-postgres`, loaded whole, with
  `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and
  `PGPASSWORD`. The role and the database are both called `<app>`,
  with any `-` as `_`.
- **Bucket:** `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`,
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and the `AWS_*`
  equivalents AWS's SDKs read on their own. The bucket is called
  `<namespace>-<app>-<hash>`, the hash being of the namespace and the
  name together, so `a-shop` in `team` and `shop` in `team-a` can't
  share one. Read the name from `S3_BUCKET` rather than working it out.
  A bucket made before names carried the hash keeps its name. Address
  it by path, not by virtual host.
  `S3_ENDPOINT` is SeaweedFS inside the cluster. Where the cluster also
  serves S3 outside (the installer's `domain.storage`),
  `S3_PUBLIC_ENDPOINT` is that address, for links handed to browsers:
  a signed URL covers the host it's for, so one signed for
  `S3_ENDPOINT` can't be fetched from outside. Sign those with a
  client pointed at `S3_PUBLIC_ENDPOINT` instead. Objects aren't
  readable without keys or a signed link.
- **RabbitMQ:** the Secret `<app>-rabbitmq`, loaded whole, with
  `AMQP_URL` and `RABBITMQ_HOST`, `_PORT`, `_USERNAME`, `_PASSWORD`
  and `_VHOST`. The vhost and user are named like the bucket. Cirrus
  never takes over a vhost, user or permission that's labelled as
  another application's, or that it didn't make: the application is
  Blocked instead, saying whose it is. It also refuses a bucket name
  that a Bucket in another namespace already uses.

Anything in `spec.env` comes after these, so it wins.

`status.variables` lists every variable the application is actually
given, in the container's order (`src/reconcile/variables.rs`): each
one's name, what gives it (`postgres`, `bucket`, `rabbitmq`,
`connections`, `secrets`, `shared` or `env`), and a plain one's value.
One read from a Secret is listed by name with `secret: true`, never its
value; a Secret loaded whole, as Postgres's and RabbitMQ's are, is
listed by its keys. It's what's true of this application on this
cluster, `S3_PUBLIC_ENDPOINT` included or not, so whoever configures the
application can map its settings onto real names.

### Secrets and shared values

```yaml
  secrets:
    - name: STRIPE_SECRET_KEY
      description: Stripe's secret key, from the dashboard's API keys page
  shared:
    - name: SMTP_HOST
    - name: SENDGRID_API_KEY
      as: MAIL_KEY       # the variable it's set as; its own name unless said
```

`secrets` are the application's own: only their names are in the
resource, and their values are in the Secret `<app>-secrets` under the
same names, which Meteorologist writes and the WebApplication owns.
`shared` are values the namespace keeps once for all its applications,
plain ones in the ConfigMap `community-cloud-env` and secret ones in the
Secret of the same name; whether one is plain or secret is the
namespace's to say, so Cirrus looks it up. Each becomes a variable that
refers to its value, so nothing secret is written into the Deployment,
and they come after what Cirrus provides and before `spec.env`
(`src/reconcile/environment.rs`).

A secret without a value, or a shared value the namespace doesn't have,
holds the rollout: `Provisioned` is False, `Blocked`, saying which and
where to set it. That's how an application can ask for a secret nobody
has given it yet, such as one an agent found it needs, and wait for a
person. `status.environment` says which have a value (`set`), and for
shared ones whether they're plain or secret, never what the value is,
for whoever can read the application but not its Secrets.

A container only reads its environment when it starts, so Cirrus hashes
the values the application reads, from these and from any
`secretKeyRef` or `configMapKeyRef` in `spec.env`, into the pod
template's `community-cloud.technology/config-hash` annotation
(`src/reconcile/config_hash.rs`). It looks again whenever one of those
Secrets or ConfigMaps changes, so a changed value is a rollout, as a new
image is. Only the keys it reads count: changing one shared value
restarts only the applications reading it. An application reading
nothing from Secrets or ConfigMaps has no annotation.

### Postgres

Each namespace has a Postgres of its own rather than a share of
`cc-postgres`: a CloudNativePG Cluster, `cirrus-postgres`, that Cirrus
makes when the first application in the namespace asks for a database
and that every later one shares. Keeping it in the namespace keeps it
with the application. A namespace given a region under the installer's
`placement` has every pod in it, Postgres's included, pinned there,
so an application never queries a database in another region.

Cirrus makes the Cluster once, from the `CIRRUS_POSTGRES_*` settings
below, and after that leaves it alone. Grow its volume, add instances
or set up backups on it as on any CloudNativePG Cluster, and Cirrus
won't put them back. It isn't owned by any application, so it and its
data outlive the last one; delete it by hand when the namespace is
done with it.

A namespace already placed elsewhere when its Postgres was made keeps
it where it is until it's restarted, as for any pod.

### GPUs

`spec.gpu` gives each copy a GPU, from the nodes the installer's
`nvidia` and `amd` bundles set up:

```yaml
spec:
  gpu:
    vendor: nvidia   # or amd
    count: 1         # 1 unless said; only ever 1 for nvidia
```

Cirrus adds the vendor's resource, `nvidia.com/gpu` or `amd.com/gpu`, to
the container's limits, which is what gets a pod scheduled onto a node
with a card free. NVIDIA's pods also get `runtimeClassName: nvidia`,
since K3s doesn't make it the default runtime, and without it a pod is
given a card it can't see. AMD's need nothing more: the device plugin
passes the card's `/dev/kfd` and `/dev/dri` in. CUDA or ROCm comes in
the image. Nothing keeps other pods off GPU nodes, so nothing needs
tolerating (`src/reconcile/gpu.rs`).

- NVIDIA cards are time-sliced, each offered as four, so a copy shares
  its card with up to three other pods, and their memory isn't kept
  apart. A second `nvidia.com/gpu` would only be another turn on the
  same card, so the device plugin refuses more than one, and Cirrus
  holds back an application asking for more, with `Provisioned` saying
  why.
- AMD cards are whole, one pod each. The device nodes belong to the
  node's `render` group, so an image that doesn't run as root can't use
  them without that group's ID in `supplementalGroups`, which Cirrus
  doesn't set: it differs from node to node.

A copy holds its card for as long as it runs, so an application with a
GPU is rolled out by replacing its copies (`Recreate`), as one with a
disk volume is. A rolling update's extra copy would wait for a card the
old ones hold, and a cluster may have only the one. Migrations don't
get a card, for the same reason. When every card is taken, a copy
can't be scheduled, and `Healthy` says so, explaining that every card
is held: for AMD, that a card is one pod's at a time, so the copy waits
until a pod holding one stops.

A disk volume holds the application to the node it was made on, so a
card on any other node is no use to it. Asking for a card while a
volume is on a node without that kind is held back, with `Provisioned`
naming the volume, its node and the nodes that have the cards, and
nothing is changed: the copies running keep running, rather than being
stopped for ones that could never be scheduled. Where each volume is
goes in `status.volumes`, and which nodes have each vendor's cards in
the namespace's capabilities report.

A namespace's share of the cards is capped with a ResourceQuota on
`requests.nvidia.com/gpu` or `requests.amd.com/gpu`, which
Meteorologist's namespace settings set.

### When one of its pods can't be reached

An application with `replicas` of two or more has its reads tried
again on another pod when one can't be reached: `GET`, `HEAD` and
`OPTIONS` requests, up to two more times, when the Gateway can't
connect or the connection is cut. A broken link between two nodes
leaves a pod on the far side "ready" as far as Kubernetes knows, so
the Gateway keeps choosing it; with retries those requests are slow
(each failed try waits five seconds to connect) and answered, where
before about half failed.

Other methods aren't retried. Cilium retries a connection that's cut
part-way as well as one that can't be made, and a `POST` cut part-way
may already have been acted on. Those requests keep failing while the
pod is unreachable.

An application with one pod gets no retries, since there's nowhere
else to try, and neither does an [environment](#environments) behind a
sign-in. The route's `retry` is in the Gateway API's experimental
channel, which the installer installs; a cluster without it serves the
route as before, with no retries.

### Its region

`spec.region` runs one application's pods in a region of its own, as a
node's `topology.kubernetes.io/region`:

```yaml
spec:
  region: eur
```

Cirrus gives the Deployment's pods, and the migration Job's, a
`nodeSelector` on the region. The installer's placement policy leaves
a pod alone when its `nodeSelector` already names a region, so the
application's region takes the place of its namespace's rather than
being added to it. Left out, the application runs wherever its
namespace places it, which is anywhere for a namespace with no region.

It's for a namespace with no region, or one that only `prefers` its
region. A namespace that `requires` its region has promised that every
pod in it runs there, so an application there asking for another
isn't rolled out: `Provisioned` is False and says why. Asking for the
region the namespace requires changes nothing, so that's allowed
(`src/reconcile/region.rs`).

Only the application moves. Its Postgres, queue and bucket stay where
they are, so a region far from them slows every request that uses
them. A disk volume stays on the node it was made on, so moving an
application that has one leaves its pods unschedulable, which
`Healthy` reports.

### Volumes

```yaml
  volumes:
    - name: uploads
      mountPath: /app/public/uploads
      size: 200Gi
      type: hdd          # fast (the default), sata, hdd, or ram
    - name: scratch
      mountPath: /tmp/scratch
      size: 512Mi
      type: ram          # a RAM disk
```

Each volume is a PersistentVolumeClaim, `<application>-<name>`, on one
of Community Cloud's storage types. Those are TopoLVM device classes,
each a volume group of one kind of disk, with a StorageClass of its own
(`k8s/storage/StorageClass`):

| `type` | StorageClass | Disks |
|---|---|---|
| `fast` | `cc-local-ssd-fast` | NVMe |
| `sata` | `cc-local-ssd-sata` | SSDs behind a SATA controller |
| `hdd` | `cc-local-hdd` | spinning disks |
| `ram` | none: a RAM disk | memory |

A RAM disk (`ram`) isn't a claim: it's a memory-backed `emptyDir` no
bigger than its `size`, each pod's own, and emptied whenever the pod
restarts. For caches and scratch space, never for anything to keep.
What's in it counts against the container's memory, so Cirrus adds
each RAM disk's size to the container's memory request, and to its
limit when there is one (the default 256Mi is both); a full RAM disk
can't then get the application killed. On its own it doesn't tie the
pods to a node or change how they're rolled out.

The disk types are local to a node. A volume is made on the node its first pod is
scheduled to, and a type no node has a volume group for waits forever,
so check which nodes have which (`storage.community-cloud.technology/classes`
on the nodes) before asking for `sata` or `hdd`.

So each volume on disk is shared by every copy of the application,
which all run on that node, and an application with one is rolled out by
stopping the old copies before starting the new (`Recreate`) rather
than side by side: a rolling update's extra copy could wait forever for
a node it can't have. There's a moment with nothing running.

A volume can grow, by raising its `size`, but not shrink, and its
`type` can't change; asking for either leaves the volume as it is and
says so in `Provisioned`. Names, mount paths and sizes are checked the
same way: lower-case names, unique; absolute mount paths that don't
overlap; sizes as quantities such as `10Gi`.

The claims count against the namespace's storage quota, like any
other.

Migrations don't mount the volumes: a migration Job runs while the
application is still up on the old image, and could be scheduled on
another node.

#### Moving a volume

A volume on disk can't leave its node, so its application can only run
there. `node` says which node a volume is to be on:

```yaml
  volumes:
    - name: data
      mountPath: /data
      size: 20Gi
      node: guandi
```

Before the volume is made, its pods are kept to that node
(`kubernetes.io/hostname`), so it's made there. Once it's on another
node, Cirrus moves it (`src/reconcile/moves.rs`), step by step, with
each step recorded in `status.volumes[].moving` and said in the
`VolumesPlaced` condition:

1. **Stopping**: the application is scaled to no copies, so nothing
   writes to the volume while it's copied. Its migrations and new
   images wait.
2. **Copying**: a new claim, `<app>-<volume>-2` (or `-1` for one that's
   been moved before), is made on the new node by the pod copying into
   it. A Job on the old node serves the old volume, read only, with an
   rsync daemon behind a password made for the move; a Job on the new
   node pulls from it with `rsync -aH --numeric-ids --partial --delete`,
   trying again from where it stopped if it's interrupted, then makes
   a second, checksummed pass that has to find nothing left to copy.
   Both run as root, so owners and modes come across as they were.
3. The application's claim becomes the new one, its copies are started
   again, and they go where the claim is. `status.volumes[].claim` is
   the claim it's on now.

The old claim is kept, and named in `status.volumes[].previous`:
Cirrus never deletes a volume's data. Once the moved copy is known to
be right, an admin removes the old one (its claim, and with the
StorageClasses' `Retain`, its PersistentVolume and TopoLVM
LogicalVolume).

A copy that fails leaves the application on the old volume, started
again, with the move marked `Failed` and why. Changing the
application's `cirrus.community-cloud.technology/move-attempt`
annotation tries it again (Meteorologist's **Try again**); taking
`node` off, or setting it to where the volume is, gives it up.

- The application is down for the whole copy. Across regions a full
  20Gi takes minutes to tens of minutes.
- The node has to have the volume's kind of disk, by its
  `storage.community-cloud.technology/classes` label; the namespace's
  capabilities report lists each type's nodes. A namespace limited to
  a region can't be moved out of it.
- All of an application's volumes on disk are on one node with its
  pods, so they have to ask for the same one.
- The copy Jobs use `ghcr.io/mellow-technology/cirrus-rsync`, at
  Cirrus's version, built with Cirrus (`rsync/Dockerfile`).
  `CIRRUS_RSYNC_IMAGE` names another.

A GPU and a volume meet here: a card on a node other than the volume's
is no use, so asking for one while a volume is on a node without that
kind is held back (see [GPUs](#gpus)). Setting the volume's `node` to a
node with the card moves it there, and the card can be had.

### Connecting to services

A **ServiceOffering** is a service saying what it is and how to reach
it, so applications connect to it by name instead of by copying
addresses and passwords around:

```yaml
apiVersion: community-cloud.technology/v1alpha1
kind: ServiceOffering
metadata: { name: search, namespace: catalogue }
spec:
  title: Product search
  description: 'Full-text search over the catalogue. POST /query with {"q": "..."}.'
  protocol: http          # http (default), https, grpc, postgres, mysql, redis, amqp, tcp
  service:
    name: search          # a Service in this namespace
    port: http            # name or number; its only port, or "http", when left out
  path: /v1               # added to the URL: a path, a database, a vhost
  apis:                   # the well-known APIs it speaks, if any
    - name: openapi
      schema: https://search.example/openapi.json
  shareWith: [shop]       # other namespaces that may connect
  secret: search-api      # a Secret here whose keys go to connections from here
  values: { region: sea } # more for every connection
  backends:               # pods here that only this offering's pods may reach
    - selector: { app: search-worker }   # by label, or service: <a Service here>
```

An application then connects to it:

```yaml
  connections:
    - offering: search
      namespace: catalogue   # when it isn't this application's
      name: search           # what the variables start with; the offering's name by default
      apis: [openapi]        # what it uses it for, of what the offering speaks; a record
```

and gets `SEARCH_HOST` (`search.catalogue.svc.cluster.local`),
`SEARCH_PORT`, `SEARCH_URL` (`http://search.catalogue.svc.cluster.local:8080/v1`),
`SEARCH_TYPE` (`http`), `SEARCH_APIS` (`openapi`) and `SEARCH_REGION`. The naming follows Radius's
connections (`CONNECTION_<NAME>_<PROPERTY>`), less the first word. An
application can offer itself without writing one:

```yaml
  offers:
    title: Shop API
    description: Orders and baskets. Bearer tokens from Authentik.
    path: /api
    shareWith: [web]
```

makes an offering named for the application, for its Service's `http`
port, owned by it, and removed with it or when `offers` goes.

**What it speaks.** `protocol` is how it's reached; `apis` says
what it speaks there, so whatever's choosing what to connect to, a
person in Meteorologist or an agent, can find one by what it does
rather than by its name. The names Cirrus and Meteorologist know:

| API | What it is |
|---|---|
| `s3` | Amazon S3's object storage API, path-style |
| `openai.chat-completions` | OpenAI's chat completions, `POST /chat/completions` |
| `openai.responses` | OpenAI's responses, `POST /responses` |
| `openai.embeddings` | OpenAI's embeddings, `POST /embeddings` |
| `rerank` | Reranking documents by relevance to a query, `POST /rerank`, as Jina and Cohere have it |
| `openapi` | An HTTP API described by an OpenAPI document, at `schema` |
| `mcp` | A Model Context Protocol server, over streamable HTTP |

Any other name is taken as given (lower case, dotted, such as
`example.inventory`), with `schema` as the URL of an OpenAPI document
or JSON Schema describing it. Nothing is checked against a schema:
it's passed on, in the offering and the namespace's capabilities, for
whoever's connecting to read. An OpenAI-style API is at the offering's
URL, so its `path` is usually `/v1`. A connection gets the names,
comma separated, as `<NAME>_APIS`, and the binding Secret as `apis`.
An application's `offers` takes `apis` too.

**Who may connect.** Namespaces are tenants, so an offering is usable
from its own namespace and the ones in `shareWith`, and nowhere else;
a connection from another namespace is refused in `Provisioned`. An
offering's status lists every application connected to it, and whether
each may.

**Who can reach it.** The network keeps to `shareWith` too. Cirrus
gives each offering a CiliumNetworkPolicy, `cirrus-offering-<name>`,
owned by it, on the pods its Service picks. Those pods then take
connections only from:

| From | On |
|---|---|
| Its own namespace | any port |
| The namespaces in `shareWith` | the offering's port |
| The Gateway, for an application that's routed publicly | any port |
| The nodes: the pod's own for the kubelet's probes, and the others for the API server's proxy (`kubectl get --raw …/services/<name>:<port>/proxy/…`, `kubectl proxy`), which arrives as the node it runs on | any port |
| The cluster's Prometheus (`CIRRUS_PROMETHEUS_NAMESPACE`) | any port |

and nothing else, on any port: a policy closes the pods it covers to
everything it doesn't list. A namespace's builder (`cirrus-builder`)
is left out of both namespace rules, since it runs whatever a
repository's Dockerfile says. `kubectl port-forward` and `kubectl exec`
keep working: they reach the pod inside its own network namespace,
which no policy sees. Several offerings of the same pods let in
what any of them does. What the pods connect out to is left alone.

**Backends.** Pods an offering keeps to itself, such as the workers
behind a router, go in `backends`, by a Service in its namespace or by
label (which also covers pods added later). Each gets a policy of its
own, `cirrus-offering-<name>-backend-<hash>`, that lets in only the
offering's own pods, on any port, plus the node, the API server's
proxy and Prometheus. Not
their namespace, and not the Gateway: a backend is for what's never
reached any other way. Several offerings may name the same pods, and
each of their pods may then reach them. A backend the offering stops
naming has its policy removed.

In a namespace that's [closed to the others](#closed-to-other-namespaces),
label a backend's pods `network.community-cloud.technology/policy: own`.
Policies add up, and the namespace's own lets the whole namespace and
the Gateway in to every pod it covers; the label leaves the backend out
of that one, so the backend's policy is the only one that speaks for
it.

The offering's `NetworkPolicy` condition says whether Cilium has the
policy in force (`Enforced`), or why not: `Pending` until Cilium has
taken it, `NoCilium` on a cluster without Cilium, `NoSelector` for a
Service that doesn't pick its pods by label, `NoBackend` for a backend
whose pods can't be found, and `Off` when
`CIRRUS_OFFERING_POLICIES` is `false`. None of them stop the offering
working; without the policy, any pod in the cluster can reach it, as
before.

**Credentials** go only as far as the namespace. A pod can only read
Secrets in its own, so `secret`'s keys (`username` and `password`
become `SEARCH_USERNAME` and `SEARCH_PASSWORD`) reach connections from
the offering's namespace, as references to its binding Secret, and
connections from elsewhere get the address alone.

**The binding Secret.** Each offering gets `<name>-binding`, named in
`status.binding`, holding the
[Service Binding Specification](https://servicebinding.io/spec/core/1.1.0/)'s
well-known entries (`type`, `provider`, `host`, `port`, `uri`) and the
offering's values and Secret's keys, which can't replace those. That's
the specification's "provisioned service", so anything implementing it
can bind to an offering too.

A connection waits, under `Provisioned`, while its offering isn't
there or hasn't found its Service. Changes to an offering reach its
applications when it's next reconciled, and an offering looks at its
Service again every minute, which is when it notices pods behind it
becoming ready.

### The namespace

Two of Community Cloud's capabilities are labels on a namespace, and
Cirrus checks for them rather than adding them itself:

- `whereWereGoing: "weDontNeedRoads"`, for `hostnames`. The cluster
  Gateway refuses listeners from any other namespace.
- `storage.community-cloud.technology/buckets: "true"`, for `bucket`.
  SeaweedFS refuses buckets from any other namespace.

Without the label, `Provisioned` is False and says which label is
missing.

### Whose hostname it is

An application is served on a hostname only when its namespace holds a
domain the hostname is under (`src/domains/`). Without that, any
namespace could name any hostname, and Cirrus would make the listener
and ask for the certificate: one tenant could take a name another
serves, or get a certificate for any name that points at the cluster.

A namespace holds a domain in one of three ways:

| How | Who can | For |
|---|---|---|
| A `Domain` in the namespace, proved by a TXT record | anyone who can deploy there | people bringing a domain of their own |
| The Namespace's annotation, `network.community-cloud.technology/domains: "acme.example, shop.example"` | whoever can change the Namespace, so cluster admins | the cluster's own names, and domains its owner vouches for |
| A `DnsProvider` listing the namespace | cluster admins | domains whose records Cirrus already publishes |

**Proving a domain.** A Domain says which one:

```yaml
apiVersion: community-cloud.technology/v1alpha1
kind: Domain
metadata:
  name: acme.example
  namespace: team-a
spec:
  domain: acme.example
```

Cirrus answers in its status with the record to publish:

```
$ kubectl -n team-a get domain acme.example -o jsonpath='{.status.record} {.status.value}'
_community-cloud.acme.example community-cloud-verification=01e5cb65722417811930b4b40a1210ae
```

Once that TXT record is in the domain's DNS, `status.verified` turns
true and the domain is the namespace's, along with every name under it.
It's looked for every 20 seconds for a Domain's first quarter of an
hour, then every five minutes.

- The value is made from the namespace's UID and the domain. It's
  nothing secret: it's no use without the domain's DNS, and since it
  differs per namespace, one tenant's record proves nothing for
  another, or for a namespace made later under the same name.
- `status.verified` is the only thing that grants, and only Cirrus
  writes it. The roles a tenant is bound to cover `domains` and not
  `domains/status`; `installer/src/test/cirrus.test.ts` keeps it so.
- The record is checked again every six hours. One that has gone
  starts a week's grace, said in the `Verified` condition
  (`RecordMissing`), before the domain lapses. Only the DNS answering
  that it isn't there counts: a resolver that can't be reached changes
  nothing, however long it goes on.
- A domain can be proved for a single name, `shop.acme.example`, by
  someone who controls only that. The record goes at
  `_community-cloud.shop.acme.example`.

**Which namespace a hostname belongs to.** Whoever holds the narrowest
domain it's under. A namespace holding `acme.example` holds
`shop.acme.example` too, until another holds `shop.acme.example`
itself. Two namespaces can hold the same domain, when its owner proved
it for both or a cluster admin said so, and then either may serve under
it.

**One hostname, one application.** Whatever the domains say, a
hostname something already serves is refused to anyone else: whoever
serves it keeps it, and of two that both do, the older. What isn't a
WebApplication's (the cluster's own services, a ListenerSet made by
hand) is never given up.

**What happens to a hostname that's refused.** It gets no listener, no
route and no certificate. The application's other hostnames are served
as usual, and its rollout isn't held up. `HostnamesAccepted` is False
and says which and why, and the application isn't `Ready`.

`CIRRUS_HOSTNAME_OWNERSHIP` (`values.hostnameOwnership` in the
installer's configuration) says how strict this is:

| | A hostname its namespace doesn't hold | A hostname something else serves |
|---|---|---|
| `report` (the default) | served; `HostnamesAccepted` is True with the reason `NotHeld` and says which | refused |
| `enforce` | refused | refused |
| `off` | served | served |

`report` is the default so that a cluster whose applications had
hostnames before this isn't taken off the air by an upgrade. On a
cluster other people's applications share, give each namespace its
domains, wait until no application says `NotHeld`, and switch to
`enforce`.

The namespace's capabilities report lists what it holds, under
`domains`, with the parts of each that another namespace holds.

Not checked: a hostname served by something that isn't a
WebApplication. A tenant bound to `edit` can't make ListenerSets or
HTTPRoutes, so that's the cluster's owner's to decide.

### Closed to other namespaces

A namespace is a tenant, and Cirrus makes the network agree, for each
namespace labelled for it:

```yaml
metadata:
  labels:
    network.community-cloud.technology/isolation: "on"
```

Meteorologist puts the label on every namespace it makes, and the
installer on `cc-office`. Such a namespace gets a
CiliumNetworkPolicy, `cirrus-namespace` (`src/isolation.rs`), on its
pods, which then take connections only from:

| From | Why |
|---|---|
| The namespace's own pods | a namespace is one tenant |
| The Gateway | so routed applications stay reachable from outside. A route can only name a Service in its own namespace |
| The nodes | the kubelet's probes, and the API server calling a webhook or proxying to a pod |
| `community-cloud`, `cnpg-system`, `rabbitmq-system` (`CIRRUS_TRUSTED_NAMESPACES`) | Prometheus and the platform's operators, and CloudNativePG's and RabbitMQ's operators. Nobody but the cluster's administrators has a role in them |
| Any namespace labelled `network.community-cloud.technology/trusted: "true"` | other software that has to reach into tenants' namespaces, as an operator does the workloads it runs |

on any port. Nothing else in the cluster gets in: not another
namespace's applications, and not a build. Only what comes in is
limited; what a namespace's pods connect out to is left alone.

**Which namespaces.** Only labelled ones, unless the cluster says
otherwise:

| `CIRRUS_NAMESPACE_POLICIES` | Closes |
|---|---|
| `labelled` (the default) | namespaces labelled `isolation: "on"` |
| `all` | every namespace that isn't the cluster's own, or labelled `isolation: "off"` |
| `false` | none |

It's a label because Cirrus can't know what a namespace is for.
Software installed beside the platform often takes a namespace of its
own and is reached from everywhere, a storage system for one, and
closing that on sight would break whatever uses it. So the default
closes what someone has said is a tenant's, and the installer's
`doctor` lists the namespaces nobody has said anything about. A
namespace made by hand for a tenant is in that list, and open, until
it's labelled:

```bash
kubectl label namespace shop network.community-cloud.technology/isolation=on
```

Meteorologist has the same as a switch on the namespace's page, and
says who has been connecting to it before closing it.

Both labels are on the Namespace itself, which nobody with a role
inside a namespace can change.

**The cluster's own namespaces are never closed this way,** whatever
the setting or their labels: Kubernetes's, those labelled
`community-cloud.technology/platform: "true"`, and wherever the
Gateway, Prometheus, SeaweedFS and ExternalDNS are set to be. The
installer puts that label on each namespace it installs the platform
into. What has to reach them differs for each, and the shared services
that need closing have policies from the installer
(`k8s/networking/policies`). `cc-office` is not one of them: it's
closed like any other tenant's.

The platform's namespaces are closed by the installer instead
(`k8s/networking/policies/Platform.policy.yaml`): they reach one
another, and the Gateway, the nodes and the API server reach them, and
no tenant's pod does. Prometheus has no sign in and holds every
namespace's pods, images and Secret names, and Hubble's relay answers
with every connection on the cluster, so until those policies any pod
could read both. `kube-system` is closed the same way apart from DNS.

For other software in a namespace of its own:

- **Nothing to do,** in the default mode, if it only needs to be
  reached.
- **Label its namespace `trusted`** if its pods reach into tenants'
  namespaces.
- **Label its namespace `platform`** before setting
  `CIRRUS_NAMESPACE_POLICIES=all`, or it's closed with everything else.

**Policies add up,** so:

- **What's opened on purpose stays open.** An offering's `shareWith`
  still lets those namespaces in, on its port.
- **A tighter policy is loosened by this one.** Pods that should be
  reached by one neighbour alone would be let in to by their whole
  namespace again. Label such pods
  `network.community-cloud.technology/policy: own` and they're left
  out of the namespace's policy, to be closed by their own. With the
  label and no policy of its own, a pod is open to the whole cluster.

When a namespace stops being one to close — the label comes off or
changes, or the setting does — Cirrus removes the `cirrus-namespace`
policy it wrote. A namespace is looked at when it's made or changed
and every three minutes, or every fifteen seconds while closing it
hasn't worked, so a new one is closed within moments. On a
cluster without Cilium there's no policy to write, and every namespace
is reported open.

One thing to know before relying on it: a Service of type LoadBalancer
or NodePort in a closed namespace is refused when reached from outside
the cluster, since that traffic is neither a pod's nor the Gateway's.
Give its pods a policy for that port, or leave the namespace open.

The installer's `doctor` fails on any namespace that's meant to be
closed and isn't.

### What's available

Installs differ, and so do namespaces, so Cirrus writes down what it can
give applications in each one before any of them asks. Every namespace
but Kubernetes's own gets a ConfigMap, `cirrus-capabilities`, with a
report as JSON under `capabilities.json` (`src/capabilities/`):

- `services`: `postgres`, `rabbitmq` and `bucket`, each `available` or
  not, with a `reason`. A service is missing when its operator's CRD
  isn't installed or, for RabbitMQ, its shared cluster isn't there.
  Buckets also need the namespace's label. The first database also
  needs room under the storage quota for the namespace's Postgres
  volume.
- `storage`: each storage type, and whether its StorageClass exists.
  `ram` always does.
- `ingress`: whether applications here can have public hostnames, which
  is the Gateway label.
- `egress`: whether a NetworkPolicy or CiliumNetworkPolicy in the
  namespace limits egress, naming them. Cluster-wide Cilium policies
  that limit egress are listed apart, since whether they select this
  namespace's pods isn't worked out.
- `isolation`: whether the namespace is
  [closed to the others](#closed-to-other-namespaces): `state` is
  `closed`, `open` (not labelled to be closed, or one of the cluster's
  own, with the `reason`) or `failed` (meant to be closed and isn't,
  or the other way round).
- `offerings`: the ServiceOfferings applications here may connect to,
  their own namespace's and those shared with it, and whether each is
  ready.
- `shared`: the namespace's shared values, plain ones with their
  values and secret ones by name alone.
- `gpus`: NVIDIA's and AMD's cards, as `nvidia.com/gpu` and
  `amd.com/gpu`: how many the nodes' device plugins offer between them
  (`cards`), how many running pods in any namespace hold (`inUse`),
  and the regions those nodes are in. With every card held, the
  `reason` says a new copy will wait, which matters most for AMD: a
  card is one pod's at a time, and a Strix Halo node has only the one.
  They're the same for every namespace, so they're read once a minute
  for all of them, from the nodes and the pods on the GPU nodes alone.
  Reading nodes needs the `nodes` rule in the ClusterRole; without it,
  both are reported as unknown.

It's looked at again when the namespace or its shared values change,
when an offering it lists does (in its own namespace, or one it's
shared with), and every three minutes. `view`, `edit` and `admin` may read it, through the aggregated
roles in `k8s/operators/cirrus/Cirrus.rbac.yaml`, and so may an agent's
token, which has nothing else beyond applications (an organization's
agent's also reads its own OrganizationAgent). Meteorologist's MCP
tools use it to say what an application can ask for and to refuse what
it can't. Cirrus's own checks when provisioning are unchanged: the
report is advice ahead of time, not a gate.

## Rollouts

This is how GitLab works; Forgejo, below, is simpler.

GitLab has no webhook for an image being pushed, so Cirrus listens for
**successful pipelines** on the tracked ref instead. When one arrives:

1. Cirrus checks the hook's token, which is the application's own and
   is kept in `<app>-cirrus-webhook`, beside the hook's address
   ([Webhook addresses and answers](#webhook-addresses-and-answers)).
2. It finds the pipeline's image in the project's registry, as below,
   and records it, by digest, as `status.release`.
3. The reconciler sees that the release differs from `deployedImage`
   and runs the migration Job, `<app>-migrate-<hash>`, with the new
   image. The old version keeps serving while the Job runs.
4. Once the Job completes, the Deployment gets the new image, by
   digest.

`status.deployedAt` is when the Deployment was last given a different
image, whichever way it came: a release, or a changed `spec.image`. A
restart isn't one, and neither is a tag pushed again under the same
name when the application runs by tag. An application deployed before
Cirrus kept this shows when its Deployment last rolled out, until its
image next changes.

### What happened

A condition holds only how things stand now. For how they got there,
Cirrus writes a Kubernetes Event on the WebApplication each time one
of its conditions changes (`src/reconcile/events.rs`):

```
$ kubectl describe webapplication shop
Events:
  Type     Reason           Age   From    Message
  Normal   Migrating        4m    cirrus  running shop-migrate-1f0c for registry.example/shop@sha256:9d2e
  Normal   Progressing      3m    cirrus  rolling out registry.example/shop@sha256:9d2e
  Normal   RolledOut        2m    cirrus  rolled out registry.example/shop@sha256:9d2e
  Warning  PodsDegraded     30s   cirrus  1 of 2 pods ready. shop-7c9f: CrashLoopBackOff
```

- The Event's reason is the condition's reason, its `action` is the
  condition's type, and its message is the condition's message. A
  finished rollout names the image.
- It's a `Warning` when the condition is false because something went
  wrong, and `Normal` when it's false because something is under way
  (`Migrating`, `Progressing`, `Waiting`) or was chosen (`Public`).
- One is written on a change of status or reason. For `RolledOut`,
  `Promoted`, `Provisioned` and `VolumesPlaced` a new message counts
  too, since it names the image, release or volume. Pods restarting
  again while already `PodsDegraded` aren't news.
- `Ready` gets none, being only the sum of others, and nor do the
  reasons that mean nothing has happened yet.

The API server keeps an Event for as long as its `--event-ttl` says:
an hour by default, and a day on a cluster the installer set up. They
are a recent history, not a record. Meteorologist shows them on the
application's page. An Event that can't be written is logged and
dropped, and never holds up a reconcile.

### Waiting to be promoted

An application takes each new image as soon as Cirrus finds it, unless
it's told to wait:

```yaml
spec:
  release:
    policy: promote
    promoted:
      repository: registry.gitlab.com/acme/shop
      commit: 4f2a9c1e
      tag: 4f2a9c1e
      digest: sha256:9b1c…
```

With `policy: promote`, new images are still found and recorded in
`status.release`, and nothing is rolled out for them. The application
runs the release in `promoted`, and promoting is changing it: to the
application's own `status.release`, or to the one another application
built from the same repository has been running, such as a copy that
follows the same branch and is looked at first. Meteorologist's
**Promote** does either. Migrations run for a promoted image as for
any other.

- **Turning it on moves nothing.** With no `promoted`, the application
  stays on the image it's running. Only one that has run nothing yet
  starts from the newest.
- **`promoted` has to be an image from `spec.image.repository`.** One
  from elsewhere is left alone, and the `Promoted` condition says so
  (`WrongRepository`).
- **Going back is promoting an older release.** Its migrations run
  again, and whatever a newer one's did to the database isn't undone.
- **Anyone who can change the WebApplication can promote**, since it's
  a change to its spec.
- Back on `automatic`, or with `release` left out, `promoted` is
  ignored and the newest image rolls out.

The `Promoted` condition says where it stands, and isn't part of
`Ready`:

| Reason | When |
|---|---|
| `Promoted` | it runs what was promoted; the message names the newest image found, when that's another |
| `Held` | nothing has been promoted, so it stays on the image it has |
| `Starting` | nothing has been promoted and nothing has run, so it starts from the newest |
| `WrongRepository` | `promoted` is from another repository, so it stays on the image it has |

### Environments

An environment is a copy of an application where a change is looked at
before the application gets it: a WebApplication of its own, in the
same namespace, that names the one it's an environment of.

```yaml
apiVersion: community-cloud.technology/v1alpha1
kind: WebApplication
metadata:
  name: shop-staging
  namespace: team-a
spec:
  environment:
    of: shop
    name: staging
  image:
    repository: registry.gitlab.com/acme/shop
  # ...and the rest, as for any application
```

It rolls out, migrates and is watched like any other, and has a
database, bucket and queue of its own, since those are named after the
application. Set `shop` to wait for promotion (above) and what
`shop-staging` has been running is what's promoted to it. Being an
environment adds four things:

- **Its pods are labelled** `community-cloud.technology/environment:
  staging`, its migrations' too.
- **The network keeps it apart.** A CiliumNetworkPolicy,
  `cirrus-environment-shop-staging`, refuses connections into the
  environment from every other pod in the namespace and from other
  namespaces (but the ones Cirrus trusts everywhere), and out of it to
  the namespace's other applications. So `shop-staging` can't call
  `shop`, nor the other way round.
- **`shop` owns it**, so deleting `shop` deletes its environments and
  what was made for them.
- **People sign in to see it**, at every hostname it has; see
  [who can open one](#who-can-open-an-environment).

Applications whose environments share a name are in the same
environment and reach each other: `shop-staging` calls `api-staging`,
and not `api`.

What isn't kept apart: the namespace's Postgres server and RabbitMQ
broker are shared, and an environment is told from production there by
its credentials alone. It reaches the internet as before, and so
anything public, production's own address included. The Gateway isn't
a pod, so the policy does nothing about who reaches an environment's
hostnames; the sign-in below does.

The policy is made of deny rules only, so it takes nothing away from
what the namespace's own policy or an offering's allows the pods
otherwise, and wins where they'd allow what it refuses.

`spec.environment.of` has to name an application in the namespace that
isn't an environment itself, and `name` is lowercase letters, digits
and hyphens. One that doesn't is held back, with `Provisioned` saying
why. The `Separated` condition says whether it's kept apart, and isn't
part of `Ready`:

| Reason | When |
|---|---|
| `Separated` | Cilium has taken the policy |
| `Pending` | the policy is written and Cilium hasn't answered yet |
| `Refused` | Cilium won't take the policy; the message says why |
| `NoCilium` | the cluster has no Cilium, so nothing keeps it apart |
| `NotWritten` | the policy couldn't be written |
| `NotAnEnvironment` | `spec.environment` can't be acted on |

#### Who can open an environment

An environment's hostnames answer only to people who've signed in to
Authentik and are let in. Its route asks first: Cilium's Envoy sends
each request's cookie to an oauth2-proxy (Gateway API's `ExternalAuth`
filter), and only a request the proxy answers 200 to reaches the
environment. Everyone else is sent to Authentik to sign in and comes
back to the address they asked for. `/oauth2` on each hostname is the
proxy's own. The application is told who's asking in
`X-Auth-Request-Email`, `X-Auth-Request-User` and
`X-Auth-Request-Groups`, and whatever a browser sends under those
names is replaced.

There's one proxy for each namespace that has environments,
`environments-<namespace>`, and it runs beside Cirrus, not in the
namespace: the proxies all sign in as one Authentik client, whose
secret a tenant shouldn't hold, and a tenant can't then edit their own
proxy. A ReferenceGrant beside it lets that namespace's routes, and no
other's, name it. Each has a session key of its own, so a session at
one namespace's environments is none at another's, and since the
cookie belongs to the hostname, each hostname is signed in to
separately. It goes when the namespace's last environment behind it
does.

Who's let in, by group:

- the groups in the namespace's
  `community-cloud.technology/environment-groups` annotation, with
  commas between, when a cluster admin has set it;
- otherwise the namespace's organization's people, in any role;
- otherwise the cluster's admins (`CIRRUS_ADMIN_GROUP`). Never
  everyone with an account.

Authentik only sends people back to addresses it's been given. Cirrus
keeps that list on the client's provider as each environment's
`https://<hostname>/oauth2/callback`, exactly, and takes one away with
its environment.

```yaml
spec:
  environment:
    of: shop
    name: demo
    public: true   # anyone with the address; no sign-in
```

`public: true` leaves the sign-in off, for a copy someone without an
account has to see or another service calls: a webhook can't sign in.

It fails closed. An environment that's meant to be behind the sign-in
and can't be gets no route at all, and the `SignInRequired` condition,
which isn't part of `Ready`, says why:

| Status | Reason | When |
|---|---|---|
| True | `Required` | its route asks the namespace's proxy; the message names the groups |
| False | `Public` | `public: true` |
| False | `NoHostnames` | it has no hostname, so there's nothing to open |
| False | `NotSetUp` | the cluster has no client for it: the Secret `cirrus-environments-oidc` isn't beside Cirrus. Not served |
| False | `Failed` | the proxy couldn't be made, or Authentik told. Not served |

What it needs of the cluster, all of which the installer does: the
client and its Secret (the `cirrus` package, once Authentik is
installed and Cirrus has its account there), and an HTTPRoute
definition with the `ExternalAuth` filter, which Gateway API 1.6 has
only in its experimental channel (the `cilium` package). On a cluster
without the field the route is refused, not written without it, and
`Provisioned` says so. A proxy that's down has the Gateway answer 403.

### Where Cirrus will connect

An application names its own forge (`source.gitlab.url` and the like)
and its own image registry, and a namespace's Secret names the GitLab
its runner registers with. Cirrus makes requests to all of them from
its own pod, inside the cluster. So it only connects to public
addresses for an application (`src/outbound.rs`): otherwise anyone who
can save a WebApplication could have Cirrus call the cluster's own
services, a node, or a cloud provider's metadata address, and read the
answer in a condition.

- A name is checked by what it resolves to, as the connection is made,
  so a name can't answer one way when checked and another when used.
- An address written out is checked before anything is sent, and every
  redirect is checked again. So is the token service a registry points
  to.
- Refused: private networks (which is where a cluster's services and
  pods are), this machine, link-local addresses including
  169.254.169.254, the range mesh networks use (100.64.0.0/10), and
  their IPv6 equivalents.
- The application's condition says which address was refused and why.

The cluster's own Forgejo is inside the cluster and isn't held to
this, since the cluster chose its address. A forge or registry on a
private address, such as a GitLab on the same LAN, is allowed by name
or network with `CIRRUS_OUTBOUND_ALLOW` (`values.cirrusOutboundAllow`
in the installer's configuration):

```
CIRRUS_OUTBOUND_ALLOW="gitlab.lan, *.corp.example, 10.20.0.0/16"
```

Not covered: what an application's own pods, its builds or its runner
connect to. Those are the namespace's network, which
[namespace isolation](#closed-to-other-namespaces) and the builder's
policies are for.

### Who connects to Cirrus

Cirrus listens on three ports, and a network policy on its pod
(`k8s/operators/cirrus/Cirrus.network.yaml`) says who reaches each:

| Port | What | From |
|---|---|---|
| 8080 | Forge webhooks, and the health checks | The Gateway, the cluster's own Forgejo, and the node for probes |
| 9443 | Admission reviews | The API server |
| 9090 | Metrics | Prometheus |

Nothing else in the cluster can connect, including the rest of
`community-cloud`. Cirrus's and the mailer's pods carry
`network.community-cloud.technology/policy: own`, as a tenant's pods
can, so a policy for the whole namespace leaves them to these. The
policy says nothing about where Cirrus connects to; that's held as
above.

Every request to any of the three is logged (`src/access.rs`), as a
line with the message `request`:

| Field | What |
|---|---|
| `listener` | `hooks`, `admission` or `metrics` |
| `peer` | The address that connected. For a webhook from outside that's the Gateway |
| `forwarded` | Who the Gateway says it was for (`X-Forwarded-For`) |
| `method`, `route`, `status`, `ms` | The route as declared, such as `/hooks/{path}` or `/hooks/gitlab/{namespace}/{name}`, not as asked for |
| `agent` | What the client calls itself |

So a webhook's five words are never in the log, nor the namespace and
application an old address names. A path nothing is served at is
written as asked for on the metrics port, cut to 120 characters,
without its query. On the other two it's only `(no such path)`: the
admission webhook's path is its secret, and so is a hook's, where a
path with a slash or another segment after the five words matches no
route and would otherwise be written whole. No header's value other
than those two is written, and no body.

Probes and scrapes that succeed are written at debug, so they don't
fill the log; `RUST_LOG=debug` shows them. To see what's been asking:

```bash
kubectl -n community-cloud logs deploy/cirrus | jq -c 'select(.fields.message == "request") | .fields'
```

The log lasts as long as the pod's does. What the policy turned away
never reaches Cirrus and so isn't in it; Hubble has those, for the
minute or so it remembers:

```bash
hubble observe --to-pod community-cloud/cirrus --verdict DROPPED
```

### Finding the image

GitLab doesn't record which tags a pipeline pushed, so Cirrus matches
the registry's tags back to the pipeline:

1. **By name.** With `imageTag` set, the tag it makes, and only that.
   Without it, each of the usual ways CI tags with the commit, in turn:
   `{commit_sha}` (`$CI_COMMIT_SHA`), `{short_sha}`
   (`$CI_COMMIT_SHORT_SHA`), and either with `{ref}-` in front. Each
   is one lookup, so this costs at most four requests.
2. **By push time**, only with `findImageByPushTime: true`. When
   nothing matched by name, the tag that was pushed between the
   pipeline starting and a minute after it finished, for CI that tags
   with `latest` or a version. Several tags on one image are fine,
   since the digest is what's rolled out. Different images pushed in
   that time aren't guessed between: that's `NoImage`, and `imageTag`
   is the way out. Each tag looked at is a request, so it looks at no
   more than 20, and skips tags that look like another commit's.

Rolling out by digest means a tag pushed again later, like `latest`,
doesn't change what's running until Cirrus finds another pipeline's
image. An image outside the project's own registry can't be looked
through, so it needs `imageTag`, and is rolled out by that tag.

If the migration fails, `RolledOut` is False with the Job's name, and
the old version stays. Each image's migrations run once. To rerun them,
delete the Job. A finished Job is kept, logs and all, until the next
image's migrations start.

Migrations run one at a time. An image that arrives while another's
migration is running waits for it to finish, as `RolledOut` says, and
the running one isn't stopped. The old version keeps serving with the
new schema until the rollout finishes, so a migration has to leave the
schema usable by the code before it.

The Job's pods are labelled `app.kubernetes.io/part-of` and
`app.kubernetes.io/component: migrations` rather than as the
application's own pods, so the application's Service doesn't send them
traffic.

Webhooks can get lost, so Cirrus also checks for the newest successful
pipeline every ten minutes. Until a release arrives, the application
runs `spec.image`.

The GitLab token in `tokenSecret` needs the `api` scope and the
Maintainer role on the project, so Cirrus can manage the project's
webhook and read its registry. GitLab checks both: a token with the
right scope still can't save a webhook if its user, or the bot behind
a group or project token, is only a Developer.
[GitLab tokens](../../docs/gitlab-tokens.md) says which kind of token
to use, with the steps and the permissions a fine-grained one needs.

### Webhook addresses and answers

Every hook, whichever forge it's on, is sent to
`<CIRRUS_WEBHOOK_BASE_URL>/hooks/<path>`, where the path is **five
random words** joined by dashes, such as
`/hooks/velvet-lantern-harbor-pebble-walnut`. The address says nothing
about the namespace or the application, and can't be worked out from
them. `status.webhook.url` shows it in full, to those who can read the
application.

The words are picked with the operating system's random number
generator from 7,772 words: the Electronic Frontier Foundation's
[large wordlist for passphrases](https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt)
([CC BY 3.0 US](https://creativecommons.org/licenses/by/3.0/us/); see
[`LICENSE.md`](./LICENSE.md#third-party-files)), less its four
hyphenated words, since the dash is what separates them. Five is 64.6
bits. The path is not what's trusted, though: the token or signature
is still checked on every request.

A path is made once and kept, in the Secret that already holds the
hook's token, under `path`, and as the label
`cirrus.community-cloud.technology/webhook-path` on that Secret, which
is how a request is matched to its hook:

| Secret | Whose hook | Checked with |
|---|---|---|
| `<app>-cirrus-webhook` | the application's, on GitLab or GitHub | `token`: sent back by GitLab in `X-Gitlab-Token`, or used by GitHub to sign the body (`X-Hub-Signature-256`) |
| `cirrus-forgejo-webhook` | the namespace's, for Forgejo | `secret`: used by Forgejo to sign the body (`X-Forgejo-Signature`) |

Only those two are taken, and only as Cirrus makes them: the name,
Cirrus's labels, the same path in the label and the data, and for an
application's, owned by the WebApplication it's named for. The
namespace a hook acts in is always the Secret's own, so labelling
another Secret gets nobody into another namespace. Two Secrets with
the same path make it nobody's hook. Deleting a hook's Secret gets it
a new token and a new address on the next pass, and the hook at the
forge is updated to match.

**What a request is told** is one of a few fixed answers, so that
nothing can be learnt by trying addresses, and nothing internal ends
up in a forge's webhook log. What used to be said in an answer is in
Cirrus's log instead, with the namespace and the application's name.

Until a request has proved it's from the forge, it gets the answer a
path that never existed gets:

| The request | Status | Body |
|---|---|---|
| Any path that isn't `/hooks/<five words from the list>` or an address a hook had before | 404 | empty |
| An address a hook had before, with `CIRRUS_OLD_HOOK_ADDRESSES` off | 404 | empty |
| An address a hook had before, for a namespace or application that isn't there, or one that has no hook | 404 | empty |
| An address a hook had before, with another forge's proof than the one it names | 404 | empty |
| Any method but POST | 404 | empty |
| A body over 2 MiB, or one that stops short | 404 | empty |
| No hook has the path | 404 | empty |
| More than one Secret claims the path, or the one that does isn't one Cirrus made | 404 | empty |
| The token or signature is missing or wrong | 404 | empty |
| It proved itself, but the hook's application is gone, or follows a forge the proof wasn't for | 404 | empty |
| Kubernetes couldn't be asked whose path it is, or for the hook an old address names | 503 | `try again later` |

Once it has, at either kind of address:

| The request | Status | Body |
|---|---|---|
| An event Cirrus doesn't act on: another kind, another ref, a pipeline still running, GitHub's ping | 200 | `ok` |
| GitLab or Forgejo: an event acted on, whatever came of it: a release recorded, no image found, or the forge or registry refusing or failing when asked | 200 | `ok` |
| GitHub: an event acted on, which is to start looking | 202 | `accepted` |
| An event Cirrus acts on whose body can't be read as one | 400 | `bad request` |
| Kubernetes couldn't be asked for the application, or told the release | 503 | `try again later` |

A forge failing when Cirrus asks it about a pipeline, a rate limit for
one, is answered `200`: sending the event again wouldn't help, GitLab
disables a hook that keeps failing, and the poll finds the release and
reports the trouble in `ReleaseChecked`. Kubernetes not answering is
the one failure told apart, because sending the event again later does
help. Before a request has proved anything that's said of every
well-formed path alike, whether a hook has it or not, so it tells
nobody which exist. A malformed path is answered without asking
Kubernetes anything, so it's answered sooner than a well-formed one;
that gives away only what a path looks like.

**Hooks made before addresses were random** were at
`/hooks/gitlab/<namespace>/<name>`, `/hooks/github/<namespace>/<name>`
and `/hooks/forgejo/<namespace>`. They are moved by themselves: on
each application's first pass under a Cirrus with random addresses,
its Secret is given a path (its token is left as it is) and the hook
at the forge is changed in place to the new address, found by the id
in `status.webhook`, or else by its old address, so no second hook is
made. A namespace's organization hook on the cluster's own Forgejo is
moved the same way, by the id recorded on `cirrus-forgejo`, the next
time its capabilities are looked at, which needs the namespace to
still have the Forgejo capability.

**The old addresses are still served, for now, and are going away.**
They're kept so that no delivery is lost before a hook is moved, and
so that one Cirrus couldn't move keeps working: its forge was
unreachable or rate limiting at the time, or its namespace has given
the Forgejo capability up. A delivery to one is checked and handled
exactly as at a new address and gets the same answers, above, with one
more rule: an old address takes only the proof of the forge it names.
They no longer say what exists. A namespace or an application that
isn't there, one that follows another forge, and a wrong or missing
token all get the same empty 404 as a path that never existed.

To tell whether anything still uses them:

- each delivery to an old address that proved itself is logged at
  info, `a delivery came to the hook's old address`, with `forge`,
  `namespace` and, for GitLab and GitHub, `name`;
- `cirrus_webhook_deliveries_total{address="old"}` counts them, by
  forge, beside `address="new"`. It starts from zero with Cirrus.

An application that keeps turning up there has a hook that wasn't
moved, and its `WebhookRegistered` condition says why. When nothing
has for a while, set `CIRRUS_OLD_HOOK_ADDRESSES=false`: the three old
routes are then not served at all, and are paths like any other
nothing is at. Taking them out of Cirrus comes after that.

### From Forgejo

With `spec.source.forgejo`, an image is rolled out when it's **pushed**.
Forgejo, unlike GitLab, says when that happens: a `package` webhook
fires as an image lands in its registry. So it doesn't matter what
pushed it: Forgejo Actions, another CI, or someone's laptop.

```yaml
source:
  forgejo:
    repository: team-a/shop     # owner/name
    ref: main
    # url and tokenSecret: left out for the cluster's own Forgejo
```

When an image is pushed:

1. Forgejo calls the namespace's hook address
   ([Webhook addresses and answers](#webhook-addresses-and-answers)),
   signed with the namespace's secret. Both are kept in
   `cirrus-forgejo-webhook`, and Cirrus checks the signature.
2. Cirrus picks out the namespace's applications whose
   `spec.image.repository` is the pushed image, `<registry>/<owner>/<name>`.
3. For each, the tag has to be one a commit among the newest on its
   `ref` would have: the same `imageTag` templates as for GitLab,
   tried in the same order. A tag that isn't, such as another branch's,
   is ignored.
4. The digest comes from the registry itself, and is recorded as
   `status.release`. The rollout then goes as for GitLab.

Every ten minutes Cirrus also polls the branch's five newest commits
for one with an image, in case a hook was lost.

**Following tags.** With `tags: "v*"` (`*` matches anything, `?` one
character), Cirrus rolls out tags instead of commits on `ref`: the
newest matching tag that has an image.
- "Newest" is by version: `v1.10.0` comes after `v1.9.2`, and a release
  comes after its pre-releases.
- A tag's image is looked for under the tag's name first (with any `/`
  as `-`, as `cc-build` pushes it), then its commit. `imageTag` overrides
  that, with `{ref}` as the tag's name.

**The cluster's own Forgejo.** When the installer's `forgejo` package
is installed, its record (`cc-package-forgejo` in `community-cloud`)
says where it is and who administers it. A namespace with the label
`community-cloud.technology/forgejo: "true"` (the Forgejo capability in
Meteorologist) gets, from Cirrus, acting as Forgejo's administrator:

- an **organization** named after the namespace (fitted to Forgejo's
  40 characters), where its repositories and images go;
- a **bot**, `cirrus-<namespace>`, in a team that can write to every
  repository there, packages and Actions included;
- the bot's **token**, in the Secret `cirrus-forgejo`, labelled
  `community-cloud.technology/forge-connection` so Meteorologist offers
  it. Its scopes are `write:repository`, `write:package`,
  `write:organization` (to make repositories there) and `read:user`;
  what it can actually do is its team's;
- a **pull Secret** for the registry, `pull-<host>`, on the default
  ServiceAccount. One a person already made for that registry is left
  alone;
- one **hook on the organization**, to Cirrus inside the cluster
  (`CIRRUS_INTERNAL_URL`, at the namespace's hook address), for every
  image pushed there, whatever it's called. The connection Secret
  records the hook's id and the address it was given, and a hook at
  another address is changed in place.

It also gets a **builder**: the Deployment `cirrus-builder`, a Forgejo
Actions runner that Cirrus registers to the organization (its
registration is kept in `cirrus-builder-runner`), with BuildKit beside it.
A repository's workflow runs `cc-build` on it, which builds the
Dockerfile and pushes the image tagged with the commit. The pod runs in a
user namespace, under the default seccomp profile, with BuildKit's runc
told not to make a keyring or use `pivot_root`. Its cache is limited
to 20 GiB on the node unless `CIRRUS_BUILD_CACHE_GIB` says otherwise,
and BuildKit trims it to three quarters of that
(`src/forge/builder/buildkitd.toml`). It goes on nodes with the
`build` role, under their `cc-buildkit` AppArmor profile, when the
cluster has any. Otherwise it runs with AppArmor off. See
`docs/builds.md` for the reasoning and the risk.

A namespace whose code is on **GitLab** can have a builder too: a GitLab
runner, `cirrus-gitlab-builder`, in the same builds namespace. Cirrus
isn't an administrator there, so someone makes the runner in GitLab,
with the tag `cc-build`, and puts its authentication token (`token`,
starting `glrt-`) and the GitLab's address (`url`, gitlab.com when left
out) in the Secret `cirrus-gitlab-runner` in the namespace. That Secret
is the switch: Cirrus checks the token with GitLab, runs the runner
while the Secret is there, and takes it away when it goes. It's GitLab
Runner's Kubernetes executor, so each job gets a pod of its own, with
the Forgejo builder's sandbox set on it from the runner's settings: a
user namespace, the default seccomp profile, `SYS_ADMIN` inside it
only, no Kubernetes token, and build nodes and their AppArmor profile
when the cluster has any. A job that names no image runs in BuildKit's,
where `sh /opt/cc/cc-build` builds the Dockerfile and pushes it to the
project's registry tagged with the commit. There's no Docker in Docker;
a job that wants `docker buildx` (a bake file, say) has BuildKit beside
it as a service (`cc-buildkitd`) and runs `cc-buildx` first. The runner makes pods as a
ServiceAccount bound, in the builds namespace alone, to the ClusterRole
`cirrus-gitlab-runner`. The capabilities report's `gitlabBuilder` says
how it is (`src/forge/gitlab_builder.rs`).

The capabilities report's `forge` says how that went. A Forgejo source
with no `url` uses all of this. Taking the label off leaves everything
as it is, the organization above all, since that's code and images.

**Any other Forgejo.** Give `url` and `tokenSecret`. The token needs
`read:repository`, and `write:repository` for Cirrus to add a hook to
the repository. That hook only hears about images linked to the
repository: Forgejo links one with the repository's name by itself.
Anything else is found by the poll. The hook needs Cirrus's public
address, `CIRRUS_WEBHOOK_BASE_URL`.

### From GitHub

With `spec.source.github`, GitHub is followed the way another Forgejo
is: an image is rolled out when one for a commit on `ref` is in the
registry, whatever built it.

```yaml
source:
  github:
    repository: acme/shop
    ref: main                  # or tags: "v*"
    tokenSecret:
      name: github             # key "token" by default
    # url: https://git.acme.example   # a GitHub Enterprise; github.com when left out
image:
  repository: ghcr.io/acme/shop       # in lower case
```

1. Cirrus adds a webhook to the repository, at the application's
   hook address
   ([Webhook addresses and answers](#webhook-addresses-and-answers)),
   signed with the application's own secret (both are in
   `<app>-cirrus-webhook`), for three events:
   `registry_package` and `package` (an image published to GitHub's
   registry and linked to the repository) and `workflow_run` (a
   workflow finishing, which covers an image pushed to any other
   registry).
2. A signed delivery of one of those is taken only as a reason to
   look. Cirrus answers at once, then asks GitHub for the branch's
   newest commits (or the newest tags matching `tags`) and the
   registry for an image tagged for one, newest first, stopping at
   what's already running. What the delivery says is never what's
   rolled out.
3. The first found becomes `status.release`, by digest, and the
   rollout goes as for GitLab.

The same question is asked every ten minutes, so a missed delivery, or
a token that can't manage webhooks, costs minutes.

**Tags.** An image for a commit is looked for under the commit's SHA,
whole or its first 8 characters, with or without the branch in front,
and under `sha-` and its first 7, which is what
`docker/metadata-action` makes. `imageTag` says otherwise. Following
`tags`, it's the tag's name, then its commit. GitHub lists a
repository's tags a hundred at a time in no useful order, and only
the first hundred are looked through.

**The token.** A personal access token, of either kind:

| | Fine-grained | Classic |
|---|---|---|
| Read commits and tags | Contents: read | `repo` |
| Manage the webhook | Webhooks: read and write | `repo`, or `admin:repo_hook` |

and its user must be an administrator of the repository for the
webhook. Without that, `WebhookRegistered` says so and new images are
found by the poll.

**The image.** Any registry the namespace can pull from, read with the
namespace's pull Secrets as the kubelet would. On ghcr.io:

- the path is lower case, whatever the repository's name is;
- a package is private when first pushed, even from a public
  repository;
- GitHub's registry takes only classic tokens, so a private image's
  pull Secret needs one with `read:packages`;
- a package tells the repository's webhook about itself only when it's
  linked to the repository: pushed by the repository's own workflow
  with `GITHUB_TOKEN`, or labelled
  `org.opencontainers.image.source`. Otherwise `workflow_run` and the
  poll find it.

Meteorologist can commit a workflow that builds the Dockerfile on
GitHub's runners and pushes it this way
(`ui/meteorologist/src/lib/github/workflow.ts`). Cirrus keeps no
GitHub runner on the cluster.

**GitHub Enterprise.** Give `url`. The API is taken to be at
`<url>/api/v3`, or `api.<host>` for `<name>.ghe.com`.

## Deleting

Everything in the application's namespace is owned by the
WebApplication and is removed with it, its Postgres role and
Database resources included. What's in `cc-office` (the vhost, the
user and the permission) and the webhook on GitLab or GitHub are removed by
Cirrus's finalizer. **Data is kept:** CloudNativePG keeps the
database, the namespace's Postgres stays, SeaweedFS keeps the bucket,
and the volumes' claims aren't owned by the application, so they and
what's on them stay; an application made again with the same name and
volumes picks them up. Removing a `postgres`, `bucket` or `rabbitmq` block
from a live WebApplication stops Cirrus maintaining those resources but
doesn't delete them. They're removed when the WebApplication is
deleted.

## Publishing DNS

A `DnsProvider` is one DNS provider account, the domains it holds, and
the namespaces whose hostnames it publishes. It's cluster-scoped, since
which namespace may write which domain is the cluster's decision, not
a namespace's:

```yaml
apiVersion: community-cloud.technology/v1alpha1
kind: DnsProvider
metadata:
  name: acme
spec:
  provider: cloudflare          # any ExternalDNS provider
  domains: [acme.example]
  excludeDomains: []            # parts given to another provider
  namespaces: [acme]            # one ExternalDNS each
  credentialsSecret: cirrus-dns-acme   # the default, in external-dns
  target: 203.0.113.7           # optional: what records point at
  policy: sync                  # or upsert-only, which never deletes
  args: []                      # further ExternalDNS flags
```

For each namespace Cirrus runs an ExternalDNS in `external-dns`
(`cirrus-dns-<provider>-<namespace>`) that reads only that namespace's
routes and writes only the provider's domains, with every key of the
credentials Secret as an environment variable. A route naming a
domain its namespace wasn't given is simply ignored.

`digitalocean` is no longer part of ExternalDNS (it left in 0.21), so
for it Cirrus runs
[its webhook](https://github.com/amoniacou/external-dns-digitalocean-webhook)
beside ExternalDNS instead. The credentials Secret goes to the webhook
alone and holds `DO_TOKEN`, as it did before, and the webhook is told
the provider's domains too.

This is the same design as the installer's `dns` section
(`installer/src/util/dns.ts`), kept in the cluster instead, so a
team's or a client's domain can be added from Meteorologist without
re-running a bundle. The two can sit side by side: the names and TXT
owner IDs differ (`cirrus-…` against `external-dns-…` and `cc-…`), so
neither touches the other's instances or records. Use the installer
for the cluster's own domains, which change with the cluster, and
DnsProviders for what changes with the people using it.

A DnsProvider runs nothing, and says why in its `Ready` condition,
when:

- **`Invalid`**: it has no provider or domains, or an unknown policy.
- **`DomainConflict`**: another DnsProvider publishing different
  namespaces holds the same domain, or one containing it without
  excluding it, so two sets of namespaces could write the same
  names. Only other DnsProviders are checked; the installer checks
  its own section, but neither sees the other's, so don't give the
  same domain to both.
- **`MissingCredentials`**: the credentials Secret isn't in
  `external-dns`.

Deleting the DnsProvider removes its instances. With the default
`sync` policy, an instance that's removed leaves its records behind,
since nothing is left to delete them.

## Organizations

An `Organization` is a customer, team or client of the cluster. It
says which namespaces they work in and how much they may use, and
Cirrus does the rest. `examples/organization.yaml` is a whole one:

```yaml
apiVersion: community-cloud.technology/v1alpha1
kind: OrganizationPlan
metadata:
  name: small
spec:
  limits:
    cpu: "4"            # reserved by containers
    memory: 8Gi         # containers' limits
    storage: 50Gi       # every volume, databases' included
    nvidiaGpu: 0        # none unless it says so; amdGpu too
---
apiVersion: community-cloud.technology/v1alpha1
kind: Organization
metadata:
  name: acme
spec:
  title: Acme Ltd
  plan: small
  limits:               # optional: each in place of the plan's
    storage: 100Gi
  namespaces: [acme, acme-staging]
  members:              # by the address of their Authentik account
    - { email: ana@acme.example, role: owner }
    - { email: ben@acme.example, role: viewer }
```

Both are cluster-scoped, and nothing a tenant is given reaches them, so
they're the administrator's API: `kubectl`, Meteorologist's
Organizations page, or any client with an administrator's credentials.

**Its namespaces** are made if they aren't there, labelled
`community-cloud.technology/organization: <name>`, and closed to every
other namespace, each other included ([Closed to other
namespaces](#closed-to-other-namespaces)). One that already exists is
refused until someone puts that label on it, so a slip in the list
can't hand a running namespace to a customer. The cluster's own are
always refused. Namespaces that belong to no organization are left
alone.

**Its limits** are for all of its namespaces together. Each gets a
ResourceQuota, `cirrus-organization`, of what the others aren't using,
written again whenever that changes, and a LimitRange with the plan's
`containerDefaults`. Plans are the cluster's to define, as many as it
likes; changing one changes every organization on it. A plan has to
exist, or the organization has to have limits of its own: one with
neither does nothing.

- Two namespaces asking for the last of the room in the same moment
  are kept to it by an admission webhook: the API server asks Cirrus
  before a namespace's quota counts any more (see below).
- While Cirrus isn't running, pods still start, within the quotas as
  they last were: a namespace can't take up room another has given back
  since, and several asking at once can pass the limits, at worst to
  the whole of them once each. Nothing is stopped for that, but nothing
  more is let in either, and `WithinLimits` is False until it's back
  under.
- A limit lowered below what's in use isn't applied: the organization
  keeps all the limits it had, with `LimitsApplied` False, until it
  fits. Otherwise a pod replaced after a node restarts might not come
  back.
- A quota made for one of the namespaces by someone else, Meteorologist
  included, holds as well, and the tighter wins.
- A namespace's builders run in a namespace of their own and aren't
  counted.

**The webhook** (`cirrus-organization-limits`, in `Cirrus.yaml`) is
something a person starting a pod waits for, so it's asked as little as
possible and answers from memory. It's only asked about organizations
with more than one namespace, since with one the quota is exact. On one
machine an answer takes about 1.3 ms, and creating a pod takes no longer
than without it. Distance is what costs: each pod waits one round trip
between the API server and Cirrus, and a refusal four, since Kubernetes
tries a quota again. With 200 ms between them, pods took about 220 ms to
create. So Cirrus prefers a control-plane node. An answer that takes over
a second is given up on and the pod let in, within its quota. How long
they take is in the API server's
`apiserver_admission_webhook_admission_duration_seconds`, and how often
it went without one in `apiserver_admission_webhook_fail_open_count`.

Cirrus makes the webhook's certificate, and a path nobody can guess,
each time it starts, and writes both in the configuration. Neither is
kept anywhere else.

**Its people** are let in by group, one for each role, named
`k8s-org-<organization>-<role>` in Authentik. Someone in several
organizations is in a group of each.

| Role | In each of its namespaces |
|---|---|
| `owner`, `admin`, `member` | Kubernetes's `edit` |
| `viewer` | Kubernetes's `view` |

In its namespaces, owners and admins get no more than members until
they can look after their organization's people themselves. They aren't
given Kubernetes's `admin`, which would let them write RoleBindings of
their own. What sets an owner apart so far is [its agents](#its-agents).

Cirrus makes the groups and keeps each to who's in `members` with its
role. Someone added to one by hand is taken out again, and someone taken
off the list loses the group, and with it their access once the token
they have runs out. Their account stays: it may be in another
organization. Cirrus looks every five minutes, and at once when the
Organization changes. `status.members` says where each person is:

| State | |
|---|---|
| `Joined` | Has an account, and is in their group |
| `Invited` | Has no account, and was emailed an invitation, good until `invitedUntil` |
| `Unsent` | Has an invitation that couldn't be emailed, with the mail server's reason. Tried again every ten minutes |
| `Lapsed` | Didn't use it within seven days, or it was withdrawn in Authentik |
| `Gone` | Was in, and no account has the address any more |
| `Refused` | Can't be let in as listed, with why: not an address, listed with two roles, or an address two accounts share |

Nobody is emailed twice without being asked for: to invite someone who's
`Lapsed` or `Gone` again, take them off the list and put them back. The
email is the [mailer's](#the-mailer). On a cluster without one it's
Authentik's, in its own words, and whether it was delivered is in
Authentik's log, not here. The link is under Directory > Invitations
there either way. Whoever opens it is asked for a name and a
password. Their address is their username, and it and their group come
from the invitation. They land in Meteorologist, when the cluster has it.

This takes an account in Authentik, which the installer's `cirrus`
package makes when Authentik is 2026.5.9 or later, or 2026.8.7 or later:
earlier ones would let that account make itself an administrator. It can
make groups and invitations, change the ones it made, and look people
up by address, and nothing else. Its token is the Secret
`community-cloud/cirrus-authentik`; delete that and run the package again
to replace it. Without one, make the groups by hand, by the names in
`status.groups`. A group Cirrus didn't make isn't taken over: delete it
once Cirrus has an account, and it's made again with the people listed.

### Its agents

An agent is something that manages applications over Meteorologist's
MCP endpoint with a token of its own, such as Claude Code. One made on a
namespace's Agents tab works in that namespace. An organization's works
in several of its namespaces, or all of them, and its **owners** look
after it, without being able to change the Organization.

Cirrus makes a namespace for each organization, `cirrus-org-<name>`
(`status.agentsNamespace`), as it makes `cirrus-builds-<namespace>` for
a builder. Nothing runs there, no organization can ask for it, and it
goes with the Organization. In it:

- The owners' group is bound to `cirrus-organization-owner`: writing
  `OrganizationAgent`s there, asking for a token for a ServiceAccount
  there, and reading the ConfigMap below. Nothing else: not
  ServiceAccounts, RoleBindings, Secrets, or an agent's status. Admins,
  members and viewers get nothing there, and can't see the agents.
- An `OrganizationAgent` is all an owner writes:

  ```yaml
  apiVersion: community-cloud.technology/v1alpha1
  kind: OrganizationAgent
  metadata:
    name: staging-bot
    namespace: cirrus-org-acme
  spec:
    # Left out, every namespace the organization has, and any it's
    # given later
    namespaces: [acme-staging]
  ```

- For each, Cirrus makes a ServiceAccount of its name beside it, owned
  by it, and binds that to `cirrus-webapplications-edit` in the
  namespaces it lists, by one RoleBinding in each,
  `cirrus-organization-agents`. Only ever that role, and only ever in a
  namespace that's the organization's and `Ready`: anything else it
  lists is left out, named in `status.refused`, and makes its `Ready`
  False with `NamespacesRefused`. It still works in the rest.
  `status.namespaces` is where it's let in. Only Cirrus writes a status,
  and the agent's ServiceAccount may read it: that's how Meteorologist
  learns from a token alone where the token works.
- `cirrus-organization`, a ConfigMap with the organization's name, title
  and `Ready` namespaces, for its owners, who can't read the
  Organization.

A token is a TokenRequest for the ServiceAccount, asked for by an owner
or a cluster admin. Cirrus never holds one and has no right to ask.
Deleting the OrganizationAgent deletes its ServiceAccount, which ends
every token made for it. The API server may go on accepting one for a
few seconds, from its cache; the RoleBindings are gone at once.

A namespace that leaves the organization loses the agents' binding with
its people's, whatever an agent lists. An agent is taken out of a
namespace, or away, whatever else is wrong with the Organization; a new
one waits for a spec that can be read. Deleting the Organization
deletes every agent's ServiceAccount straight away, and the namespace
goes once the Organization has.

The owners' role isn't held to the agents' ServiceAccounts by name:
that takes a Role rewritten as agents come and go, which Cirrus could
only write by being able to ask for tokens itself. So an owner can also
ask for a token for the namespace's `default` ServiceAccount. Nothing is
bound to it, and Meteorologist refuses it. Likewise an agent can read
another agent of its organization's by name, though not list them.

`AgentsReady` on the Organization is False when the namespace can't be
used: `NamespaceTaken` when one of that name is there already and isn't
Cirrus's, which is never taken over, or `NamespaceTerminating`. What's
wrong with one agent is on that agent.

### Leaving and deleting

**Taking a namespace off the list** takes its people's access away and
leaves it running, still labelled and still counted, as `Detached` in
the status. Delete the namespace, or take its label and
`cirrus-organization` quota off, to be done with it. Deleting one that's
still listed has Cirrus make it again, empty.

**Deleting an Organization** ends its people's access, takes its groups
and invitations out of Authentik, and nothing else. It waits until that's
done, so with Authentik down the Organization stays, its `Ready`
condition saying why. Its RoleBindings go first either way.
The namespaces stay, with their data, their label and their last quotas,
and an Organization made again under the same name has them back.

`Ready` is False, saying why, with:

- **`Invalid`**: the name, or a namespace's, can't be used, or it has no
  limits.
- **`PlanNotFound`**, **`InvalidLimits`**: there's no such plan, or a
  quantity in it can't be read. The limits already in force go on
  being shared out.
- **`NamespacesUnavailable`**: a namespace was refused or is being
  deleted. The others are unaffected.
- **`BelowUse`**: a lower limit is waiting, as above.
- **`PeopleRefused`**, **`AuthentikUnavailable`**, **`NotSetUp`**: someone
  can't be let in, Authentik didn't answer, or there are people listed
  and Cirrus has no account there. `PeopleReady` says the same, and
  how many are invited and haven't joined, which doesn't make it False.
  Namespaces and limits are unaffected.
- **`NamespaceTaken`**, **`NamespaceTerminating`**: there's nowhere to
  keep [its agents](#its-agents). `AgentsReady` says the same.
  Everything else is unaffected.

## The mailer

What sends the emails Community Cloud itself has to send: a second
program in Cirrus's image, `cirrus-mailer`, with a Deployment of its own
(`k8s/operators/cirrus/Mailer.yaml`). An invitation to an organization is
the only one so far. Applications don't send through it; each namespace
has a mail server of its own.

It holds the mail server's credentials, so that Cirrus needn't. A caller
says which email, to whom, and its facts; the words are the mailer's, and
a link in one can only lead to the cluster's own sign in. Only Cirrus is
let in, by a service account token made for the mailer and by a network
policy. The answer comes once the mail server has taken the email or
refused it, and Cirrus puts a refusal on the Organization. Neither the
address nor the link is logged.

This limits what Cirrus has to be trusted with, and isn't a wall around
the password: Cirrus's own account can read Secrets in any namespace.

It runs when the `community-cloud` namespace is given a mail server under
[`smtp`](../../installer/README.md#smtp), and sends as `no-reply@` its
`fromDomain`. A new password is used without a restart.

### Changing what they say

The emails have the cluster's name and logo, from `values.branding`, and
the colours of its sign in pages. Most mail programs won't show a logo
that's an SVG, so use a PNG.

To change more, put a template of your own in the ConfigMap
`mailer-templates` in `community-cloud`. The installer never makes or
changes it. Each key replaces the mailer's template of that name, and the
rest stay as they are:

| Template | |
|---|---|
| `layout.html` | What every HTML email sits in: the name and logo, the card, the footer |
| `invitation.subject`, `invitation.txt`, `invitation.html` | An invitation to an organization |

Start from the mailer's own:

```bash
kubectl -n community-cloud exec deploy/cirrus-mailer -- cirrus-mailer template invitation.html > invitation.html
# change it, then
kubectl -n community-cloud create configmap mailer-templates --from-file=invitation.html \
  --dry-run=client -o yaml | kubectl apply -f -
# and once the pod has it, within a minute or two
kubectl -n community-cloud exec deploy/cirrus-mailer -- cirrus-mailer preview invitation html > preview.html
```

That `create` is the whole ConfigMap, so name every file you've changed.
The first time, restart the mailer or wait: a ConfigMap that wasn't there
when the pod started takes as long to appear as a change does.

They're [Jinja](https://jinja.palletsprojects.com/templates/) templates,
run by MiniJinja. An invitation has:

| | |
|---|---|
| `brand.title`, `brand.logo` | From `values.branding`. `brand.logo` is empty without one |
| `to` | The address it's sent to |
| `organization` | The organization's title, or its name |
| `role`, `a_role` | `owner`, and `an owner` |
| `link` | Where it's accepted |
| `expires` | The day the link stops working, as `31 January 2027` |

A template that can't be used doesn't stop an email: the mailer's own go
out, and its log says what was wrong. `preview` fails with the same
reason, so run it after a change.

### Settings

`Mailer.yaml` sets these from the installer's configuration.

| Variable | |
|---|---|
| `MAILER_SMTP_HOST`, `MAILER_SMTP_PORT` | The mail server |
| `MAILER_SMTP_PROTOCOL` | `smtp+starttls`, `smtps`, or `smtp` for none. With the first, a server that won't upgrade gets nothing |
| `MAILER_FROM` | The address emails are from |
| `MAILER_BRAND_TITLE`, `MAILER_BRAND_LOGO` | The cluster's name, and an image's address |
| `MAILER_LINKS_TO` | Where a link may lead. Unset, an email with one is refused |
| `MAILER_CALLERS` | `community-cloud/cirrus`. The service accounts that may ask, with commas between |
| `MAILER_CREDENTIALS` | `/etc/mailer/smtp`, a directory with `username` and `password` in it |
| `MAILER_TEMPLATES` | `/etc/mailer/templates` |
| `MAILER_LISTEN_ADDRESS` | `0.0.0.0:8080` |

## Configuration

Cirrus reads its settings from the environment. The defaults are the
names the installer uses.

| Variable | Default |
|---|---|
| `CIRRUS_WEBHOOK_BASE_URL` | unset: no webhooks, polling only. The installer sets `https://{values.domain.cirrus}` |
| `CIRRUS_INTERNAL_URL` | `http://cirrus.community-cloud.svc.cluster.local:8080`, where the cluster's own Forgejo sends its hooks. It has to match the name in Forgejo's `webhook.ALLOWED_HOST_LIST` |
| `CIRRUS_LISTEN_ADDRESS` | `0.0.0.0:8080` |
| `CIRRUS_ADMISSION_ADDRESS` | `0.0.0.0:9443`, where the API server's admission reviews are answered, over TLS |
| `CIRRUS_SERVICES_NAMESPACE` | `cc-office`, where the shared RabbitMQ is |
| `CIRRUS_POSTGRES_CLUSTER` | `cirrus-postgres`, the name of each namespace's Postgres |
| `CIRRUS_POSTGRES_INSTANCES` | `1` |
| `CIRRUS_POSTGRES_STORAGE_SIZE` | `20Gi` |
| `CIRRUS_POSTGRES_STORAGE_CLASS` | `cc-local-ssd-fast` |
| `CIRRUS_POSTGRES_IMAGE` | unset: CloudNativePG's default |
| `CIRRUS_RABBITMQ_CLUSTER` | `rabbitmq` |
| `CIRRUS_SEAWEED_NAME`, `CIRRUS_SEAWEED_NAMESPACE` | `seaweed`, `seaweedfs` |
| `CIRRUS_S3_ENDPOINT` | `http://seaweed-s3.seaweedfs.svc:8333` |
| `CIRRUS_S3_PUBLIC_ENDPOINT` | none; `https://<domain.storage>` from the installer when it's set |
| `CIRRUS_GATEWAY_NAME`, `CIRRUS_GATEWAY_NAMESPACE` | `cc-letsencrypt-web-gateway`, `community-cloud` |
| `CIRRUS_CLUSTER_ISSUER` | `cc-lets-encrypt` |
| `CIRRUS_DNS_NAMESPACE` | `external-dns`, where DnsProviders' ExternalDNS instances and credentials are |
| `CIRRUS_CLUSTER_DOMAIN` | empty. The installer sets `{values.domain.main}`, hashed into each instance's TXT owner ID |
| `CIRRUS_OFFERING_POLICIES` | `true`: each ServiceOffering gets a CiliumNetworkPolicy keeping to `shareWith`. `false` takes them away |
| `CIRRUS_PROMETHEUS_NAMESPACE` | `community-cloud`, where the Prometheus those policies let scrape runs |
| `CIRRUS_NAMESPACE_POLICIES` | `labelled`: a namespace labelled `network.community-cloud.technology/isolation: "on"` gets a CiliumNetworkPolicy closing it to the others. `all` closes every namespace that isn't the cluster's own or labelled `"off"`. `false` takes the policies away |
| `CIRRUS_TRUSTED_NAMESPACES` | the namespaces let in to every closed one by name: Prometheus's, `cnpg-system`, `rabbitmq-system`. Commas between; replaces the list. Namespaces labelled `network.community-cloud.technology/trusted: "true"` are let in as well |
| `CIRRUS_BUILDER_POLICIES` | `true`: each builds namespace gets policies limiting what a build can reach. `false` takes them away |
| `CIRRUS_BUILD_CACHE_GIB` | `20`: how much of a node's disk one build may take, as a whole number of GiB, 10 or more. BuildKit trims its cache to three quarters of it. The installer sets `{values.buildCacheGib}` when there is one |
| `CIRRUS_OLD_HOOK_ADDRESSES` | `true`: webhooks are still taken at the addresses they had before addresses were five random words, and answered the same way. `false` stops serving those. See [Webhook addresses and answers](#webhook-addresses-and-answers) for how to tell when nothing uses them |
| `CIRRUS_HOSTNAME_OWNERSHIP` | `report`: a hostname outside its namespace's domains is served and said to be. `enforce` refuses it; `off` checks nothing. See [Whose hostname it is](#whose-hostname-it-is) |
| `CIRRUS_AUTHENTIK_URL` | `http://authentik-server.cc-office.svc.cluster.local`, where Cirrus reaches Authentik, for [organizations'](#organizations) people |
| `CIRRUS_AUTHENTIK_PUBLIC_URL` | unset: nobody can be invited. Where people reach it, for an invitation's link. The installer sets `https://{values.domain.auth}` |
| `CIRRUS_ADMIN_GROUP` | `k8s-admins`: the group let in to the [environments](#who-can-open-an-environment) of a namespace in no organization. The installer sets `values.clusterAdminGroup` |
| `CIRRUS_GATE_NAMESPACE` | `community-cloud`: where the proxies in front of environments run, and where the client's Secret is |
| `CIRRUS_GATE_SECRET` | `cirrus-environments-oidc`: the Secret holding the client's ID (`username`) and secret (`password`) |
| `CIRRUS_GATE_SLUG` | `community-cloud-environments`: the client's application and provider in Authentik |
| `CIRRUS_GATE_IMAGE` | `quay.io/oauth2-proxy/oauth2-proxy:v7.15.5`: what the proxies run |
| `CIRRUS_MAILER_URL` | unset: Authentik emails invitations. Where the [mailer](#the-mailer) is. The installer sets it when the `community-cloud` namespace has a mail server |
| `CIRRUS_OUTBOUND_ALLOW` | nothing. The private addresses an application's forge or registry may be at: names, `*.` names and networks, with commas between. See [Where Cirrus will connect](#where-cirrus-will-connect) |
| `CIRRUS_DNS_RESOLVERS` | the pod's own resolvers. Others to ask for a Domain's TXT record, by address, with commas between: `9.9.9.9, 10.0.0.2:5353` |
| `RUST_LOG` | `info` |

## Developing

```bash
cargo test                       # unit tests, plus a check that the CRD is current
cargo clippy --all-targets -- -D warnings
cargo run --bin crdgen > ../../k8s/operators/cirrus/Cirrus.crd.yaml   # after changing src/crd.rs, src/dns/mod.rs, src/offerings/mod.rs, src/domains/mod.rs or src/organizations/mod.rs
docker build -t cirrus:dev .
```

The toolchain is pinned in `rust-toolchain.toml`. `cargo run` against
a cluster uses your current kubeconfig, so point it at a throwaway
cluster, not a real one.

| Path | What it is |
|---|---|
| `src/crd.rs` | The WebApplication types; the CRD is generated from them |
| `src/dns/` | DnsProvider: its types, the domain conflict check, the ExternalDNS it runs, and its controller |
| `src/domains/` | Domain: proving a domain by its TXT record, who holds which, and which hostnames an application is given |
| `src/organizations/` | Organization, OrganizationPlan and OrganizationAgent: their types, the limits namespaces share, what's made in each, an organization's agents, the controller, and the admission webhook that holds them to the limits |
| `src/reconcile/` | The reconciler. `mod.rs` runs the steps in order, with one module per thing it makes |
| `src/forge/` | GitLab (webhooks, pipelines, registry digests), Forgejo, GitHub, and the builders |
| `src/mailer/` | The mailer: the emails there are, their templates, sending, and who may ask. Cirrus's side of it is `client.rs` |
| `src/access.rs` | A log line for each request to any of Cirrus's listeners, and what's kept out of it |
| `src/webhook.rs` | The HTTP server: `/hooks/<path>` for every forge's hooks, `/healthz`, `/readyz`, and what each request is answered |
| `src/hook_path/` | The five random words that are a hook's address, and the list they're picked from |
| `src/resources.rs` | The other operators' kinds, and server-side apply |

## Releasing

`.github/workflows/cirrus.yml` builds the image for amd64 and arm64 on
every pull request. Pushes to `main` publish
`ghcr.io/mellow-technology/cirrus:main` and `:sha-<commit>`. A tag
`cirrus-v<version>` publishes `:<version>` and `:latest`; a version
with a hyphen, like `0.2.0-rc.1`, leaves `:latest` alone.

The version is written in four places that move together: `Cargo.toml`,
`Cargo.lock`, and the image `k8s/operators/cirrus/Cirrus.yaml` pins,
which is what the installer applies. The release script sets them all
and pushes the tag, from the repository's root:

```bash
bun scripts/release/cirrus.ts set minor     # or set 0.2.0; commit and merge it
bun scripts/release/cirrus.ts --dry-run     # the checks alone
bun scripts/release/cirrus.ts               # the checks, then the tag, pushed
```

It tags only what's on `origin/main`, only when every place agrees,
and only a version newer than the last released. The workflow checks
the tag against `Cargo.toml` too. Until the tag's image is published,
`Cirrus.yaml` on main names an image that isn't there yet, so release
Cirrus soon after the version change merges; the installer's release
script won't go out before it.

## Not yet

- Credentials across namespaces. A connection from another namespace
  gets the address alone; copying Secrets between tenants is a decision
  of its own.
- Redis. The shared Redis is divided by database number, and handing
  out numbers safely needs a design of its own.
- Forges other than GitLab, Forgejo and GitHub. `src/forge/` is where
  they'd go.
- A GitHub Actions runner on the cluster, and signing in to GitHub as a
  GitHub App rather than with a person's token.
- An Organization's admins looking after its agents as its owners do
  (`MANAGERS` in `src/organizations/agents.rs` is who's bound).
- An Organization's owners looking after its people themselves, its
  domains, and its workspaces in the bundled applications. Suspending
  one, and removing its data once it's gone.
- Leader election. Cirrus runs as one replica.
- Refusing a hostname when the WebApplication is saved. It's refused
  when Cirrus reconciles it, and said in a condition; an admission
  webhook would say so at once.
- A hostname made up for an application, under a domain the cluster
  holds, so one can be reached before anyone touches DNS.
