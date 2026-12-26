# Meteorologist

Community Cloud's web interface. It's for the things that are specific
to Community Cloud, which a general Kubernetes UI like Headlamp doesn't
know about:

- **Overview**: how every WebApplication is doing, worked out from the
  conditions Cirrus sets, and which ones need looking at. Health is the
  application's own: whether Cirrus rolled it out and how its pods are
  doing, from Cirrus's `Healthy` condition. Whether Cirrus can hear
  about new releases (the GitLab webhook, and checking for the newest
  pipeline) is shown apart, as its forge status, so a running
  application with a broken webhook isn't called degraded. This, the
  applications list and each application's page update by themselves
  (see [Live status](#live-status)). The list, across namespaces or
  in one, says when each application was last deployed, from Cirrus's
  `status.deployedAt`, and sorts by it. For cluster admins it
  also shows the network map, without its tables, and choosing a site
  opens it on the map's own page.
- **Releases**: an application's page says whether new images roll out
  as Cirrus finds them or wait to be promoted (`spec.release`), and
  someone who may edit it can switch between the two. One that waits
  shows the commit it's held at and the newest found, with a
  **Promote** button for each release it could be given: its own
  newest, and what another application in the namespace built from the
  same repository has finished rolling out, such as a staging copy.
  What can be promoted is worked out again when the button is pressed
  (`src/lib/webapp/release.ts`), so only an image Cirrus found for
  that repository is ever run. See Cirrus's README, "Waiting to be
  promoted".
- **History**: an application's page lists what's happened to it
  lately, newest first: each migration, rollout and problem, from the
  Events Cirrus writes on it when a condition changes
  (`src/lib/webapp/events.ts`). The cluster keeps them for a day as
  the installer sets it up, and an hour otherwise. They're read as
  whoever is signed in, through the core Events API, which the
  built-in `view` role covers; someone without it is told so.
- **Environments**: an application's page lists its environments
  (`spec.environment`), copies of it where a change is looked at
  first, each with its health and the commit it runs, and **Add an
  environment** opens the new application form filled in from the
  application (`src/lib/webapp/environments.ts`). The copy takes the
  application's settings but not its hostnames, its offering or the
  values of its secrets, which are asked for again so a test key can
  go where the live one would reach real people. An environment's own
  page says which application it's of and whether Cirrus has it kept
  apart on the network, and deleting an application says its
  environments go with it. An environment is behind a sign-in unless
  its form's **Anyone with its address can open it** is on
  (`spec.environment.public`); its page says who's let in, warns
  when it's public, and says when it isn't served because the sign-in
  couldn't be made. See Cirrus's README, "Environments".
- **Namespaces**: which Community Cloud capabilities each namespace has,
  with a switch to turn each one on or off, or a label saying which it
  is for someone who can't change it. A capability is a label
  that the cluster's shared services select on:
  - `whereWereGoing=weDontNeedRoads` lets the cluster Gateway accept
    ListenerSets from the namespace
    (`k8s/networking/cilium/gateway/Gateway.yaml`).
  - `storage.community-cloud.technology/buckets=true` lets SeaweedFS
    make buckets there (`k8s/storage/SeaweedFS/SeaweedFS.yaml`).

  They're listed once, in `src/lib/capabilities.ts`. Adding a
  capability means adding one entry there.

  The cluster's own namespaces (`kube-*`, `*-system`, `default`,
  cert-manager, cilium-secrets and Community Cloud's infrastructure,
  `src/lib/namespace/system.ts`) are left out of the list, the
  namespace filters and the "new" pages' pickers, since nothing made
  here belongs in one; the "Show system namespaces" switch over
  the list (`?system=show`) lists them, and the
  `community-cloud.technology/system` label marks another either way.

  A namespace made here is labelled
  `network.community-cloud.technology/isolation: "on"`, which has
  Cirrus close it to other namespaces on the network (see
  [Closed to other namespaces](../../operators/cirrus/README.md#closed-to-other-namespaces)).
  The list says which namespaces are closed, and each one's page says
  why not when it isn't, and who is still let in. That's Cirrus's
  report read beside the label (`src/lib/namespace/isolation.ts`), so
  one that's labelled and couldn't be closed shows as a failure. Cluster
  admins can close a namespace or leave it open from its page. Before
  closing one, Meteorologist asks Hubble Relay
  (`METEOROLOGIST_HUBBLE_RELAY`) who has been connecting to it and says
  which would be refused (`src/lib/namespace/callers.ts`); Hubble keeps
  only the last minute or two, so a caller that connects now and then can be
  missed. Trusted namespaces are shown and not set here: that label
  opens every closed namespace at once, and stays a `kubectl` job.
  Rules for single applications have no screen yet (CC-116).

  A namespace can be created from here, and each one has a page in
  seven tabs: General (capabilities, Postgres and usage against its quota,
  with its settings under a tab of their own: `?show=settings`), Applications (the applications list, for that
  namespace alone), Storage (its buckets and S3 users, under tabs of their own: `?show=users`), Environment (values its applications share; see
  [Environment and secrets](#environment-and-secrets)), DNS, Forges
  (Forgejo, GitLab and GitHub connections) and Agents
  (tokens for managing its applications over MCP; see
  [Agents and MCP](#agents-and-mcp)). The tab shown
  is in the address, as `?tab=dns` or `?tab=forges`, except
  Applications and Storage, which are routes of their own,
  `/namespaces/<name>/applications` and `/namespaces/<name>/storage`.
  Every tab, here, on Storage and on a user's page, is an address of
  its own (`RouteTabs`), so back and forward step through them. Links
  to the old `?tab=integration` still land on Forges. The settings are all
  made the way Kubernetes itself does them, so they hold for
  everything in the namespace, not just what Cirrus makes:
  - **Region**: the `placement.community-cloud.technology/region`
    and `/affinity` labels that the installer's `placement` also
    sets. The installer's admission policy gives every pod in the
    namespace, Postgres included, an affinity for the region's nodes,
    required or preferred. A namespace placed with the old
    `scheduler.alpha.kubernetes.io/node-selector` annotation is shown
    with its region, and moved to the labels when it's saved. Regions
    are shown by name, such as North America for `nam`, from a copy of
    the installer's list (`src/lib/regions.ts`, kept in step with
    `installer/src/topology/regions.ts` by its test). The form offers
    the regions the cluster's nodes are in, or every region when the
    nodes can't be listed.
  - **Limits**: a ResourceQuota (`requests.cpu`, `limits.memory`,
    `requests.storage`, and GPUs as `requests.nvidia.com/gpu` and
    `requests.amd.com/gpu`, in cards) for the namespace's totals,
    shown under Usage against what's used. There's also a
    LimitRange with each container's defaults, which a quota needs:
    without them, Kubernetes refuses every pod that doesn't state its
    own. Both are named `community-cloud`, and quotas made by hand are
    left alone. A new namespace's form starts with a quota filled in
    (`DEFAULT_QUOTA`: 4 CPUs reserved, 8Gi of memory, 50Gi of volumes
    and no GPUs), so a tenant can't take the whole cluster unless
    whoever makes the namespace raises or empties it. An existing
    namespace keeps whatever it has, including none.
  - **Private registries**: `kubernetes.io/dockerconfigjson` Secrets,
    named on the namespace's `default` ServiceAccount, so every pod
    pulls with them unless it names its own. Each one made here
    records its registry in the `community-cloud.technology/registry`
    annotation.
  - **Forgejo** (the Forges tab). See [Forgejo](#forgejo).
  - **GitHub connections** (the Forges tab). See [GitHub](#github).
  - **GitLab connections** (the Forges tab): GitLab
    tokens kept in the namespace, apart from any one application. Each
    is an Opaque Secret labelled
    `community-cloud.technology/gitlab-connection=true`, with its
    instance in the `community-cloud.technology/gitlab-url` annotation
    and the token under `token`. The token is checked with GitLab
    before it's saved, and is what the application form lists projects
    and their registry images with. Cirrus uses the same Secret for its
    webhook and pipeline checks.
    Which kind of token to use is behind the information icon on the
    form, and at length in
    [GitLab tokens](../../docs/gitlab-tokens.md). A refusal from GitLab
    is read for its reason (`src/lib/gitlab/errors.ts`): a missing
    scope, a missing fine-grained permission, or a user who isn't
    allowed.
  - **A GitLab runner on the cluster** (also the Forges tab): pasting a
    runner's authentication token has Cirrus run a GitLab runner for
    the namespace, each job in a pod of its own. See
    [GitLab CI builds](#gitlab-ci-builds).
  - **GitLab CI builds** (also the Forges tab): builds Meteorologist
    serves for a project's `.gitlab-ci.yml` to include, so a project
    needs nothing more than a Dockerfile or a bake file. See
    [GitLab CI builds](#gitlab-ci-builds).
  - **Domains** (the DNS tab): the domains the namespace holds, which
    its applications' hostnames have to be under, and the ones it's
    still proving. Adding one makes a Cirrus `Domain`; the tab then
    shows the TXT record to publish, with its name and value to copy,
    and Cirrus marks the domain verified once it finds it. A domain
    whose record has gone says how long it stays the namespace's.
    What's listed as held is Cirrus's own report (`domains` in the
    namespace's capabilities), so it includes domains held through a
    DNS provider and names the parts of each another namespace holds.
    Cluster admins can also give a namespace a domain with no proof,
    which sets `network.community-cloud.technology/domains` on the
    Namespace. The application form warns about a hostname outside the
    namespace's domains, and an application says when one of its
    hostnames was refused. `src/lib/domains/`; see "Whose hostname it
    is" in `operators/cirrus/README.md`.
  - **DNS records** (also the DNS tab): the `DnsProvider`s (Cirrus's cluster-scoped resource)
    publishing the namespace's hostnames. From here a namespace can
    join an existing provider, stop, or get a new one with its own
    account's credentials. Those go in a Secret in `external-dns`,
    where Cirrus runs one ExternalDNS per provider and namespace.
    Domains are checked against every other provider first, by the
    same rule as the installer's: two providers publishing different
    namespaces may not share a domain unless the broader one excludes
    it. Only cluster admins can see or change providers.

  The page also shows the namespace's Postgres: the CloudNativePG
  Cluster `cirrus-postgres`, which Cirrus starts for the first
  application there that asks for a database. The forms warn when a
  storage quota has no room for its 20Gi volume. That size mirrors
  Cirrus's default in `src/lib/postgres.ts`.

- **Applications**: list, view, create, edit and delete `WebApplication`
  resources (`community-cloud.technology/v1alpha1`), which the Cirrus
  operator turns into a Deployment, its database, bucket, queue, routes
  and rollouts. Creating and editing go through a guided form, in
  numbered sections: where it lives, what it runs, how it runs, how
  it's reached, network storage (a database, a bucket), local storage
  (volumes), network services (a queue), what it connects to, what it
  offers, how it's updated, and settings. What there can be several of
  (volumes, connections, environment variables) is a table, a field to
  a cell. The form
  explains what each shared service provides, warns when the namespace
  is missing a label that a choice needs, and can add it on the spot.
  An image from GitLab is chosen rather than typed: through one of the
  namespace's connections, from the projects its token can see, with
  the image taken from the project's container registry. "Update
  automatically on image builds" then has Cirrus roll out each image a
  successful pipeline builds. Registry credentials follow the image:
  of the namespace's pull Secrets, the ones for the image's registry
  are chosen, read from the `community-cloud.technology/registry`
  annotation Meteorologist puts on those it makes, or from the
  Secret's own `.dockerconfigjson` for those it didn't. Deleting asks
  first, listing what goes and what stays, and takes the
  application's name typed to confirm. Volumes (`spec.volumes`) are
  rows of name, mount path, size and storage type (`fast`, `sata` or
  `hdd`, Community Cloud's StorageClasses, or `ram`, a RAM disk whose size Cirrus adds to the container's memory), checked as Cirrus checks
  them; the delete dialog says their claims are kept. A disk volume has
  a Node: where it's to be, from the nodes Cirrus's capabilities report
  says have its kind of disk. Choosing another node than the one it's
  on says that saving moves it, stopping the application while its
  data is copied, and the application's page shows the move as it goes
  and, if it failed, why, with **Try again** (`VolumeMoves`). See
  Cirrus's README, "Moving a volume". Its page lists the Secrets Cirrus made for its own database, bucket
  and queue (`<app>-postgres`, `<app>-s3`, `<app>-rabbitmq`), each with
  the names in it or that it isn't made yet. Values aren't read with
  the page: "Show" reads one on request, as the person, so only someone
  who may read Secrets there sees it (`src/lib/webapp/connectionSecrets.ts`,
  which names the Secret from the application and the kind, so no
  other Secret can be asked for).
  Connections (`spec.connections`) are picked
  from the ServiceOfferings the namespace may use, its own and those
  shared with it, by title, and say which variables they'll set and
  whether credentials come too. What a service does is behind its
  information icon, with the endpoints its description names (a
  sentence that starts with a method and a path, such as
  `GET /health`) listed apart (`src/lib/offerings/describe.ts`); "Offer it to
  other applications" (`spec.offers`), in the form's own "What it
  offers" section, has Cirrus make one for the application. Its page lists what it connects to, and, when it offers
  itself, what's connected to it. Cirrus's finalizer removes the
  RabbitMQ vhost and GitLab webhook, and Kubernetes the rest it made;
  the database and the bucket's contents are kept. An application
  waiting on that shows as Deleting. "How it runs" has a GPU field
  (`spec.gpu`): none, NVIDIA or AMD, each with how many cards Cirrus's
  capabilities report says the cluster has, and a card count for AMD,
  whose cards aren't shared. Agents set it with `gpu` over MCP, which
  refuses a vendor the cluster has no cards from. The application's
  page shows its GPU under "Asks for", with how many of the vendor's
  cards are held across the cluster and where they are, and, while
  every AMD card is held and it isn't healthy, that a copy waits until
  one is free (`src/lib/webapp/gpu.ts`). Choosing a card while one of
  its volumes is on a node without that kind warns that Cirrus won't
  make the change, naming the nodes that have the cards, until the
  volume's node is set to one of them. Its region (`spec.region`) is
  chosen under "How it runs", from the regions the nodes are in, when
  the namespace has no region or only prefers one
  (`src/lib/webapp/region.ts`). Where the namespace requires its
  region, the form says the application runs there instead, and an
  application already asking for another is shown as a warning, with
  a button to take it off, since Cirrus won't roll it out.

- **Map** (`/map`, CC-51): the cluster's sites where they are, and the
  traffic between them over the last minute, for people who can list
  nodes. A site is a zone (`topology.kubernetes.io/zone`); it's placed
  by its nodes' `location.community-cloud.technology/latitude` and
  `/longitude` annotations, named by `/site`, or else by the country in
  the zone's name (`sea-th-1` is Thailand), drawn paler as
  approximate. Coordinates are rounded to a tenth of a degree, since
  plenty of nodes are in people's homes. Traffic is Hubble Relay's flow
  stream (`METEOROLOGIST_HUBBLE_RELAY`), one stream per process, opened
  when the map is first asked for and closed after ten idle minutes.
  Each flow is counted once, as it leaves a node and not as a reply,
  over a sliding minute, per (node, destination address, verdict); the
  addresses are matched to nodes by their own and their pod CIDRs when
  the map is asked for, as the person asking, and only counts between
  nodes and sites leave the server (`src/lib/map/`). These are flows,
  not bytes: Hubble doesn't count bytes. Arcs between sites are drawn
  as curves on the flat Equal Earth map, from Natural Earth's land via
  world-atlas, drawn on the server. An arc's width is its rate, and its
  speed is its rate next to the busiest on the map; amber has drops.
  Traffic between a site's nodes is a dashed ring going round it, paced
  the same way. Traffic leaving the cluster is red dots moving out from
  the site it left at; traffic entering it is blue dots moving in;
  hollow dots are the dropped share. A site with a gateway node (the
  installer's `gateway` role) is a diamond. What enters is what the
  Cilium Gateway's Envoy passes on to pods (Cilium's ingress identity),
  counted at the node it came in at, with no client addresses kept.
  Only L3/L4 flows are counted, as a request through the Gateway also
  comes as an L7 flow. Choosing a site draws its nodes and the traffic
  between them, a ring round a node for traffic between pods on it, and
  lists their traffic; `/map?site=` opens with that site chosen.

- **Storage**, in two tabs, each with its own address and the
  namespace filter carried between them. It, and a namespace's Storage
  tab, are only there for someone who may list buckets in a namespace
  with the Buckets capability. Kubernetes's `edit` and `view` don't
  include SeaweedFS's kinds, so today that's cluster admins and anyone
  given a role of your own making:
  - **Buckets** (`/storage`): list, view, create, edit and delete
    SeaweedFS `Bucket` resources (`seaweed.seaweedfs.com/v1`,
    `src/lib/storage/`). The list
    starts with how many are ready, how much is stored against their
    quotas, and how many objects there are; each row shows its status,
    how full it is, its versioning, who may use it, and whether Cirrus
    (for an application) or the installer (for a package) looks after
    it, since those set their own fields again. A bucket's page has its
    usage, settings, access and conditions. The form sets the quota and
    whether it's enforced, versioning (which, once on, can only be
    suspended), object lock (only when it's made), per-user access from
    the namespace's S3Identities, anonymous reads, what happens to the
    contents when it's deleted, and placement. A new bucket's name in
    SeaweedFS is `<namespace>-<name>` unless another is typed, as Cirrus
    names them, since every namespace's buckets share one list. SeaweedFS
    only makes buckets for namespaces with the Buckets capability, and
    only those are listed: not SeaweedFS's own namespace, which has some
    for the cluster's services, nor one that had the capability turned
    off, whose buckets are still there.
  - **Users** (`/storage/users`): SeaweedFS's S3 users, from its
    `S3Identity` resources, with the Secret each one's keys are in (from
    its `S3Credentials`, by name only), every bucket that names it and
    what it may do there, and what looks after it. **New user** (`/storage/users/new`) makes an S3Identity, with its first key if asked (on by default, since nothing can use a user without one), and then opens the user's Access Keys tab, where the secret key can be seen. S3Identity, S3Credentials and Bucket are all namespaced, but a user's name in SeaweedFS is one list across every namespace, so it's `<namespace>-<name>` unless another is typed, and can't change later. A user's name opens its page, which shows its keys and the buckets it may use above two tabs. **Edit** (`/storage/users/<namespace>/<name>/edit`) changes what can change on an S3Identity: its display name and email, whether it's disabled, and whether deleting it takes the user out of SeaweedFS (its reclaim policy); its name in SeaweedFS can't change once set. **Access Keys** (`…/keys`) lists its key pairs, its `S3Credentials`, with each access key's ID, the Secret it's in and when it was made. The secret key is read from the Secret only when asked, as the person asking, so only those who can read Secrets there see it. It makes new keys, into a Secret named for the user unless another is given, so a key can be replaced without a gap, and deletes old ones, which takes the key out of SeaweedFS unless its reclaim policy is Retain.
- **Organizations** (`/organizations`), for cluster admins: Cirrus's
  `Organization`s, the customers, teams and clients of the cluster, and
  the `OrganizationPlan`s their limits can come from, under a tab each
  (plans at `?show=plans`). Each can be made, changed and deleted here. An organization's page shows how much of its
  limits is used, the state of each of its namespaces, and where each of
  its people has got to, from its status, and its agents, which its
  owners look after too, from a page of their own (see
  [An organization's agents](#an-organizations-agents)). See
  "Organizations" in `operators/cirrus/README.md` for what Cirrus does
  with one, and `src/lib/organizations/`.

  A namespace that's there already is warned about and never labelled
  from here, since the label gives an organization's people everything
  in it. A plan can't be deleted while an organization is on it. Saving
  goes by the resource's `generation` rather than its
  `resourceVersion`, which moves each time Cirrus counts what an
  organization uses.

- **Office**, for cluster admins: the office applications the installer put on the
  cluster, such as ProjectSend, Methods and Twenty, in a table,
  each with its address and health; its note, how people sign in and
  how an administrator gets in are in a drawer behind the information
  icon beside its name. It's made from the record each package's install leaves:
  a ConfigMap in `community-cloud` labelled
  `community-cloud.technology/package`, with the record as JSON under
  `record.json` (see `installer/src/cli/commands/PackageRecord.ts`).
  Health comes from the Deployments and StatefulSets the install
  waited for.
  - Where the install made an administrator, the record names the
    Secret holding the password, never the password itself.
    "Show password" reads it on request, as the signed-in person, so
    it needs `get` on that Secret, which in `cc-office` means a
    cluster admin. Nothing secret is in the page as it's sent. A
    record can only name a Secret in its own package's namespace.
  - Where nobody was made one, the record says how to become the
    administrator, such as Authentik's initial setup page or
    "the first person to sign up".
  - A cluster installed before records existed gets them from
    `community-cloud run-bundle package-records <server> cc.config.json`,
    which records every enabled package without installing anything.

  The records are also the start of installing from here: they say
  what's installed, at which version, and what to wait for. What's
  still missing is a record of what's available, and a way for
  Meteorologist to start the installer in the cluster.

It's a Next.js (App Router) app built on
[GUI Mellow](https://github.com/Mellow-Technology/gui-mellow).

## How it reaches the cluster

Browsers can't call the Kubernetes API directly, so Next's server sits
in between. Pages and server actions only go through the `KubeClient`
interface in `src/lib/kube/client.ts`. That interface has two
implementations:

- `apiServer.ts`, the real API, using `@kubernetes/client-node`
- `fixtures.ts`, an in-memory pretend cluster

To change how the API is reached, you only touch those files.

Every page is a few rounds of requests to the API server, so how far
away it is decides how fast Meteorologist feels. Two things keep that
short:

- **It runs beside an API server.** The Deployment requires a
  control-plane node, and `KUBE_API_SERVER` is that node's own address
  (`https://$(NODE_IP):6443`, from `status.hostIP`), which K3s's
  certificate names. The `kubernetes` Service could send a request to
  another server in another location once there's more than one. On
  Prime, where nodes are a quarter of a second apart, each request
  from another node waited that long.
- **Connections are kept and shared.** `@kubernetes/client-node` makes
  a new connection pool for every request, so each call opened a
  connection and paid a TLS handshake first. Requests made with a
  token use one pool instead (`sharedPool` in `apiServer.ts`), with
  idle connections kept for a minute. That's safe because the token is
  in each request's `Authorization` header, not the connection. A
  development kubeconfig's client certificate is part of the
  connection, so it keeps the library's own.

### Signing in (the default, `METEOROLOGIST_KUBE_MODE=user`)

1. People sign in through Authentik with OpenID Connect, using the
   authorization code flow with PKCE (`src/lib/auth/oidc.ts`).
2. The ID token and refresh token are stored in an encrypted, httpOnly
   cookie (`src/lib/auth/session.ts`), so there's no session store.
3. Every call to the Kubernetes API sends that ID token as a bearer
   token. The API server already trusts Authentik (see
   `installer/src/cli/commands/ClusterSignIn.ts`), so each request is
   made as `authentik:<username>`, with that person's
   `authentik:<group>` groups, and ordinary RBAC decides what they may
   do. Headlamp works the same way.
4. Only members of a `k8s-*` group get in at all. Authentik turns
   everyone else away before they reach Meteorologist (a policy in
   `k8s/apps/meteorologist/Meteorologist.blueprint.yaml`), and the
   callback asks the API server who the person is before making a
   session (`src/lib/auth/access.ts`). Someone it refuses gets no
   session and lands on `/auth/no-access`, which says who to ask.
5. `src/proxy.ts` refreshes the ID token shortly before it expires.

Everything is done as the person. Meteorologist's own account can list
namespaces (see [Limited access](#limited-access)) and get one ConfigMap
by name (see [GitLab CI builds](#gitlab-ci-builds)), and nothing else;
the pod otherwise only provides the API server's address and CA.

**The API server only accepts tokens issued to clients it knows
about.** Installed by the installer's `meteorologist` package, its
Authentik client is `meteorologist`, which the API server trusts once
the package is enabled and the `cluster-sign-in` bundle has run (see
`k8s/apps/meteorologist/`). Run anywhere else, its client has to be
listed in `k3s.signInClients`.

### Limited access

Not everyone is a cluster admin. To give a team a namespace, bind one of
Kubernetes's own roles to its group there:

```sh
kubectl -n team-shop create rolebinding team-shop \
  --clusterrole=edit --group=authentik:k8s-team-shop
```

`edit` lets them deploy, and `view` lets them look. Cirrus's manifests
add WebApplications to both (`k8s/operators/cirrus/Cirrus.rbac.yaml`).
Neither role can change a namespace or its quota, so capabilities,
region and limits stay with cluster admins. Those people see them but
can't change them, and an action RBAC wouldn't allow isn't offered,
which is worked out with `SelfSubjectAccessReview`. Nor is a page they've
no use for: the header has Office and Map for cluster admins, meaning
those allowed everything, and Storage for those with buckets to see
(`src/lib/navigation.ts`).

The avatar at the end of the header opens a settings drawer: who
requests are made as and the groups that come with them, light or dark,
and Sign out. Explanations a page's readers need once, such as what the
namespace capabilities mean, are in drawers too, behind an information
icon beside what they explain (`SideDrawer`, `InfoDrawer`).

The cluster-wide reads most pages start with are refused for them, so
pages go through `src/lib/namespace/access.ts`, which falls back to
reading each namespace in turn.

**How their namespaces are found is a stopgap.** Kubernetes can say
whether someone may do something in a namespace, but not which
namespaces they have access to. So Meteorologist's own account lists
every namespace's name, using a token in its own volume, and each name
is tried as the person. They only see the ones the API server gives
them. It's one of two reads not made as the person; the other is the
GitLab CI build, below.

That was chosen over binding `list namespaces` to
`system:authenticated`, or to each group, either of which would show
every tenant's namespace names to anyone using the API directly. The
costs are that a bug here could expose namespace names and labels, and
that a page load makes one request per namespace in the cluster for
these people. It's expected to be replaced with something more
sophisticated; see CC-41.

### GitHub

An application's image can come from a repository on GitHub, or a
GitHub Enterprise. Cirrus rolls out each image pushed for a commit on
its branch, or for its newest matching tag (`spec.source.github`; see
"From GitHub" in `operators/cirrus/README.md`).

**Connections.** A connection is added on the Forges tab, under
GitHub, from a personal access token, checked with GitHub first. It's
an Opaque Secret labelled
`community-cloud.technology/forge-connection=true`, with
`community-cloud.technology/forge: github`, the address in
`community-cloud.technology/forge-url` and the registry in
`community-cloud.technology/registry`, and the token under `token`.
The tab says what each kind of token needs. A GitHub App isn't
supported yet.

**Choosing a repository.** "Where the image comes from" offers "A
GitHub repository". The picker lists the token's hundred most recently
pushed repositories and searches those; one typed in full, as
`owner/name`, is asked for by name. The image is filled in as
`ghcr.io/<owner>/<name>` in lower case (`containers.<host>` for a
GitHub Enterprise) and can be changed, since GitHub's registry isn't
looked through: listing it needs a classic token.

**Builds.** An application from GitHub has a "Building on GitHub"
section. **Add the build workflow** commits
`.github/workflows/cirrus-build.yaml` (`src/lib/github/workflow.ts`),
which builds the Dockerfile on GitHub's own runners and pushes it to
GitHub's registry with the workflow's token, tagged with the commit.
Nothing is built on the cluster. A repository that already pushes an
image for each commit needs nothing added.

A private repository's image is private, and GitHub's registry takes
only classic tokens: the namespace needs a pull Secret from one with
`read:packages`, in its settings.

Over MCP, `github: { repository, connection }` with `image.repository`
set to where the image is pushed. Connections are only made by a
person, here.

### Forgejo

An application's image can come from a Forgejo repository, as well as
from a GitLab project or any registry. Cirrus rolls out each image
pushed for a commit on its branch (`spec.source.forgejo`; see
"From Forgejo" in `operators/cirrus/README.md`).

**The cluster's own Forgejo.** The installer's `forgejo` package
records itself with a `forge` block (`cc-package-forgejo`), which
`src/lib/forgejo/builtin.ts` reads. With it there, namespaces offer a
**Forgejo capability**, the label `community-cloud.technology/forgejo`.
Turning it on, on the namespace's General or Forges tab or when making
the namespace, has Cirrus give the namespace:

- an organization named after it;
- a bot and its token, in the Secret `cirrus-forgejo`;
- a pull Secret for the registry;
- a hook on the organization.

The Forges tab shows how that went, from the capabilities report's
`forge`. Then a new application in the namespace starts from
"A Forgejo repository", with no connection to choose. The repository
is picked from the organization, and the image is filled in as
`<registry>/<organization>/<repository>`, which is where Forgejo links
it. The spec names only the repository: Cirrus finds the Forgejo and
the token itself. Meteorologist reaches the cluster's own Forgejo's
API inside the cluster, at the address its record gives.

**Builds.** An application from a repository on the cluster's own
Forgejo has a "Building on Forgejo" section. **Add the build workflow**
commits `.forgejo/workflows/cirrus-build.yaml` (`src/lib/forgejo/workflow.ts`),
which runs `cc-build` on the namespace's builder for each push, or for
each tag matching a pattern when the application follows tags (under
"How it's updated": Roll out, commits on a branch or tags). The
section and the Forges tab say where builds run: on a build node, or
sharing nodes with AppArmor off. See `docs/builds.md`.

**Any other Forgejo.** A connection is added on the Forges tab from
an address and a token, checked with Forgejo first. It's an Opaque
Secret labelled `community-cloud.technology/forge-connection=true`,
with `community-cloud.technology/forge: forgejo` and the address in
`community-cloud.technology/forge-url`, and the token under `token`.
The same marks are on Cirrus's `cirrus-forgejo`, with
`community-cloud.technology/forge-builtin: "true"`.

Over MCP, `forgejo: { repository }` is all an application from the
cluster's own Forgejo needs. `get_capabilities` shows the namespace's
`forge`, its organization and registry included.

### GitLab CI builds

`src/lib/gitlab/builds.ts` and `src/lib/gitlab/serveBuild.ts`. A
project's `.gitlab-ci.yml` includes one remote file from Meteorologist.
There are two, side by side, and the path picks which:

- **Dockerfile**, at `/ci/gitlab/<namespace>/<key>/<group>/<project>.yml`:
  `docker build` with a Dockerfile, `Dockerfile` unless another path is
  given, in the repository's top directory. The path is the `DOCKERFILE`
  variable, so a CI/CD variable on the project overrides it too.
- **Bake**, at `/ci/gitlab-bake/<namespace>/<key>/<group>/<project>.yml`:
  `docker buildx bake` with a target (`default` unless another is named)
  from a bake file (bake's own search, `docker-bake.hcl` then compose
  files, unless a path is given), as `BAKE_TARGET` and `BAKE_FILE`.
  `BAKE_TARGET` may name several targets, separated by spaces (a list
  in the form), and any of them may be a group, for a repository that builds several images,
  such as an application and the API that goes with it. The job asks
  bake which targets they resolve to (`--print`, read with `jq`) and
  sets each one's tags and cache with `--set "<target>.tags=…"`, which
  replaces any the file gives: a build of one target is pushed to the
  project's own registry repository, as before, and a group's each go
  to one of their own under it, target `api` to `<project>/api`, its
  name in lower case. The main target (`BAKE_MAIN_TARGET`), when one is
  set, is pushed to the project's own repository instead, so an
  application that was there before its project built others beside it
  stays where it is. Each image is then an application of its own:
  they all name the same GitLab project, each with its own image
  repository, and Cirrus finds each one's image by the commit in that
  repository.

Either runs Docker in Docker on every push to the default branch, tags
the image with `$CI_COMMIT_SHORT_SHA` (one of the tags Cirrus looks for)
and `latest`, and pushes both to the project's registry. Where each
finds its Dockerfile, bake file, target and main target is set for the namespace on
the Forges tab, and a project with any of them somewhere else sets them
on its application's page, which also has both include lines to copy.

**On the namespace's own runner.** A namespace can have a GitLab runner
on the cluster (`src/lib/gitlab/runner.ts`, `docs/builds.md`): the
Forges tab takes a runner authentication token, checks it with GitLab,
and keeps it in the Secret `cirrus-gitlab-runner`, which is what Cirrus
runs the runner from. Both builds are then served for that runner
instead (`runner: cluster` in the settings, a switch on the Forges
tab), as jobs tagged `cc-build`. No pod there is privileged, so neither
uses Docker in Docker:

- the Dockerfile build runs `sh /opt/cc/cc-build`, Cirrus's script on
  the runner, which pushes `$CI_COMMIT_SHA` as well as the two tags
  above;
- the bake build is the same script as on GitLab's runners, with
  BuildKit beside the job as a service (`cc-buildkitd`) and
  `cc-buildx` pointing `docker buildx` at it.

A project that already includes either needs no change.

The settings are the ConfigMap `meteorologist-gitlab-builds` in the
namespace: `key`; `runner`, when the builds are for the namespace's own
runner; the namespace's `dockerfile`, `bakeFile` and
`bakeTarget`; and `projects`, a JSON object by project path of whichever
of those a project has of its own, the rest being the namespace's. A
project's entry may also be a string, a Dockerfile path, which is how
they were written before bake. People change it as themselves, so it
takes the `edit` role.

GitLab fetches the file signed in as no one, so `src/proxy.ts` lets
`/ci/gitlab/` and `/ci/gitlab-bake/` through, and it's read with Meteorologist's own account,
which may get a ConfigMap of that name in any namespace and no other
(`k8s/apps/meteorologist/Meteorologist.yaml`). The key stands in for
signing in: a wrong one, or any other way of not finding the file, is
the same 404. It's in the path rather than a query parameter because
GitLab only includes a remote file whose last path segment, query and
all, ends in `.yml` or `.yaml`. Changing the key (Forges tab) breaks
every project's include until its line is replaced.

### Loading

A namespace's Applications tab draws its header and tabs as soon as the
namespace is read, and the list streams in after them, with
placeholder rows under its real columns until it does (a `<Suspense>`
around `ApplicationList`). Its route's `loading.tsx` stands in for the
whole tab before even the namespace is read, as when the tab is first
clicked. The placeholders are `src/components/Placeholder.tsx`: grey
bars that pulse, and hold still under `prefers-reduced-motion`, announced once
to screen readers as loading. GUI Mellow has no spinner or placeholder
of its own yet; when it does (GM-15), these move there.

### Live status

Each tab holds one live connection, opened by
`src/components/LiveStatus.tsx` in the root layout, so it lasts while
someone moves between pages. It's a server-sent event stream at
`/apps/live`, which holds a watch on every WebApplication the person
can see, as the person (`src/lib/webapp/live.ts`). Each event names the
application that changed and carries a short summary of it: its health
and its volume moves (`src/lib/webapp/activity.ts`). Pages that show
applications subscribe with `LiveRefresh` and redraw themselves from
the cluster when one of theirs changes, so the summary is only for the
status bar.

A watch runs for four minutes and then the browser starts another,
which is what gets it a refreshed token: the API server only checks a
token when a watch starts. Nothing runs while the tab is hidden. When
it's back, the new watch's first events are compared with what was
known before, so a rollout that finished meanwhile is still announced.

### Status bar

`src/components/StatusBar.tsx` is the bar docked at the bottom of the
window on every page, held in the root layout so it outlives
navigation. Left to right (`src/lib/statusBar.ts`) it shows:

- **Messages:** what just happened.
  - Actions in the UI, from `useAnnounce()`: "Saved shop", "Deleted
    shop".
  - Changes the live connection sees on any page: "Rolled out shop",
    "shop is failing: …", "Moved shop's data to node-b", or that a move
    failed. Only changes are announced, never the state a page opened
    on.
  - They go after a few seconds. A `danger` one stays until it's
    dismissed.
- **Activity:** what's under way across everything the person can see:
  rollouts, volume moves and deletions. It's kept by LiveStatus from the
  stream, on every page.
- **Connection:** "Live", or "Not updating" with a Reload button. This
  shows only on pages that redraw live.

With nothing to say, the bar isn't shown. A component can add its own
entry with `StatusItem`, which stays while it's rendered, or with
`useAnnounce`, which goes by itself.

### Environment and secrets

`src/lib/environment.ts`. An application's environment variables are
plain, secret or shared, each in a field of its own in the
WebApplication (see "Secrets and shared values" in
`operators/cirrus/README.md`):

- **Plain** ones are `spec.env`, written into the WebApplication.
  Anyone who can see the application can read them.
- **Secret** ones, switched on per variable in the form, are
  `spec.secrets`: names in the resource, values in the application's own
  Secret, `<app>-secrets`, which the WebApplication owns, so it goes
  when the application does. The form never reads them back: a kept
  secret is blank, leaving it blank keeps it, typing replaces it, and
  "Show", inside its field, reads it on request as the person, so only
  someone who may read Secrets there sees it; "Hide" covers it again. A new value is written before the
  application is saved, and one no longer used is removed after. A
  secret's description, such as one an agent gave when asking for it,
  is shown beside it, and one still without a value has to be given one
  before saving.
- **Shared** ones are `spec.shared`: the namespace's values, kept once
  on its Environment tab for whatever several workloads use, plain
  values in the ConfigMap `community-cloud-env` and secret ones in the
  Secret of the same name. An application chooses the ones it reads in
  its form. The tab says which applications read each value, and one
  still read can't be removed. Changing them takes `edit`.

Everything Meteorologist writes here is labelled
`community-cloud.technology/environment`, and a Secret or ConfigMap of
the same name that isn't is left alone rather than written over.
Variables in `spec.env` read from a Secret or ConfigMap, or from the
pod's own fields, are shown and kept as they are. Cirrus holds the
rollout until every secret and shared value has a value, says which do
in `status.environment`, and restarts an application when a value it
reads changes.

Over MCP, an agent asks for a secret by name and description and never
gives or sees a value: a person sets it here, and `wait_for_rollout`
says what the application is waiting for. Agents see the namespace's
shared values in `get_capabilities`, plain ones with their values and
secret ones by name, and use them through `shared`.

### Agents and MCP

`/mcp` is an [MCP](https://modelcontextprotocol.io) server that lets
an AI agent, such as Claude Code working in a project's repository,
manage one namespace's applications, or those in several of an
organization's namespaces (see
[An organization's agents](#an-organizations-agents) below for what
differs). It has ten tools (in
`src/lib/mcp/tools.ts`), seven for applications and three for
offerings:

- `get_capabilities`, what Cirrus can give applications in this
  namespace, from its `cirrus-capabilities` ConfigMap (see "What's
  available" in `operators/cirrus/README.md`): which of Postgres,
  RabbitMQ and buckets it can provide and why not, the storage types,
  whether applications can have public hostnames, whether egress is
  limited, and the ServiceOfferings shared with it. The same report
  trims `create_application` and `update_application` in `tools/list`,
  leaving out a service that isn't available and storage types with no
  StorageClass, and both refuse what isn't available, with Cirrus's
  reason (`src/lib/mcp/capabilities.ts`). Without a report, from an
  older Cirrus, nothing is held back. The namespace's own offerings are
  listed as they are now rather than as the report last had them, so an
  application offered a moment ago can be connected to straight away;
  those shared from other namespaces are the report's.
- `list_applications` and `get_application`, for what's there and how
  it's doing. `get_application` lists every variable the application is given
  (`src/lib/webapp/variables.ts`): Cirrus's `status.variables`, with
  where each comes from and a plain one's value, or, until Cirrus has
  reported them, the names the spec leads to, marked as expected
  (`variablesReported: false`).
- `create_application`, which works out nothing itself: the agent
  reads the project's files for what it needs, guided by the server's
  instructions (`src/lib/mcp/instructions.ts`)
- `create_environment`, which makes a copy of an application, such
  as staging, as **Add an environment** does: the application's
  settings, no hostname, and its secrets asked for again without
  values. Making one open without signing in is left to a person
- `update_application`, which changes the fields it's given and only
  those. `releasePolicy: "promote"` has new images wait for a person;
  promoting one, and going back to automatic, aren't done from here
- `wait_for_rollout`, which waits until Cirrus has rolled out the
  latest change and it's healthy, or it fails, or the time runs out
  (five minutes unless asked, ten at most), saying what Cirrus is
  doing as it goes: provisioning, migrating, rolling out. Create and
  update do the same before answering when given `wait: true`. It
  watches the application, as the live pages do, with a poll beside
  the watch (`src/lib/mcp/rollout.ts`). When the time runs out it isn't
  an answer either way, and the agent is told to call it again.

The instructions also explain how Cirrus runs migrations, since an
agent setting `migrations` needs to know: a Job with the new image
before it's rolled out, `command` with no shell, once per image (so
it must be safe to run twice), one at a time, retried once with a
30-minute default timeout, and a failure leaving the old version
serving with the Job's name to hand to a person. And how volumes
work: local to one node and shared by every copy, rollouts that stop
the old copies first, storage types needing a node with those disks,
RAM disks emptied on restart and counted as memory, migrations not
mounting them, and kept when the application is deleted. And how
buckets work: their name and keys, the variables Cirrus sets,
path-style addressing, and that `S3_ENDPOINT` is only inside the
cluster, so links for browsers are signed for `S3_PUBLIC_ENDPOINT`.
And how connections work: what a ServiceOffering is, the variables a
connection sets and how their names are made, that credentials come
only from the namespace's own offerings, when two applications can
simply use each other's Service, and `offers`. An agent may make its
application an offering for its own namespace, and change its title,
description, protocol and path; `shareWith` and taking an offer away
are refused, for a person to do here. And how to offer a service, of
both kinds: an application through `offers`, and a Service that isn't
an application's through `create_offering`, `update_offering` and
`get_offering` (`src/lib/mcp/offerings.ts`), with an example call for
each. Those set an offering's title, description, protocol, Service and
port, path and plain values. `shareWith` and `secret` are refused and
kept as a person set them, an application's own offering is changed
only through the application, and there's no deleting one.

A change is laid over the form made from the live resource and saved
the way the application form saves (`src/lib/mcp/changes.ts`), so the
same validation applies, nothing the agent doesn't mention is lost, and
a write over someone else's is refused and tried again. Some things
are left to people, here, and are refused with a reason rather than
dropped: deleting an application, its hostnames (one made over MCP is
only reachable inside the cluster until a person gives it one; see
CC-45), turning a database, bucket or queue off, changing or removing a
volume, and anything read from a Secret, which the agent sees only by
reference.

Secrets and shared values work as described in
[Environment and secrets](#environment-and-secrets): agents ask for
secrets, never set them, and use what the namespace shares.

Every answer about an application includes the Dockerfile `LABEL`
for what it needs (`src/lib/webapp/labels.ts`), and the agent is asked
to write it into the project. The labels are CC-56's
`technology.community-cloud.*` ones (`postgres`, `rabbitmq`,
`bucket`, `migrate` and `health`). With them in the Dockerfile, the
next agent reads them rather than working it out again, and Cirrus can
read them from the image once CC-56 is done.

An agent is a ServiceAccount in the namespace labelled
`community-cloud.technology/agent=true`, with a RoleBinding to
`cirrus-webapplications-edit` that the ServiceAccount owns, made on
the Agents tab (`src/lib/agents/tokens.ts`). Its token is a
TokenRequest token, lasting from a week to a year, shown once and kept
nowhere; "New token" makes another, and "Revoke" deletes the
ServiceAccount, which ends all of them. `/mcp` hands the bearer token
to the API server as it is, just as a person's ID token is handed on,
and takes the namespace from the API server's answer about who the
token is (a SelfSubjectReview). So RBAC limits the agent, and
Meteorologist still has no access of its own. Making or revoking an
agent binds a role, so it takes the namespace's `admin` or a cluster
admin. `edit` can't do it.

The transport is Streamable HTTP without sessions: nothing is kept
between POSTs, so GET (for a stream) is refused. A POST is answered
with JSON, except a tool call that waits, which is answered as
server-sent events on that request: a `notifications/progress` for
each new step, when the client gave a `progressToken`, a comment every
15 seconds so the Gateway doesn't take the connection for idle, and the
result last. That needs no session. Since the API server checks a
token only when a watch starts, a token revoked mid-wait still sees
that wait out, which is at most ten minutes. `src/proxy.ts` lets `/mcp` through, and a request carrying a
browser's `Origin` other than Meteorologist's own is refused. In the
development modes there's no token, and the namespace comes from the
address: `/mcp?namespace=team-shop`, or `/mcp?organization=acme` for
every namespace an organization has, with `&agent=staging-bot` for the
namespaces of one of its agents.

Beyond its applications, the token may read only that one ConfigMap.
How much more of the cluster an agent should see, such as a failed
migration's logs, is CC-58.

The token's role would also let it delete applications through the
API server directly; only the tools hold that back. That's no more
than `edit` gives a person.

#### An organization's agents

An agent made on a namespace's Agents tab works in that namespace. An
organization's works in several of its namespaces: all of them, as
they come and go, or the ones chosen for it. Cirrus makes them real
("Its agents" in `operators/cirrus/README.md`): each is an
`OrganizationAgent` in a namespace Cirrus keeps for the organization,
`cirrus-org-<organization>`, where Cirrus makes it a ServiceAccount and
binds that to `cirrus-webapplications-edit` in each of its namespaces.

**Who looks after them.** The organization's owners, and cluster
admins. An owner can't read their Organization, so they have a page of
their own, **Agents** in the header for anyone in a
`k8s-org-<organization>-owner` group (`/organization-agents`, straight
to the organization when there's one), and a cluster admin has the
same section on the organization's page. It lists the agents with
where each works and anything Cirrus refused it, adds one (for every
namespace, or some), makes a new token, changes its namespaces, and
revokes it (`src/components/OrganizationAgents.tsx`,
`src/lib/organizations/agents.ts`). All of it is done as the signed-in
person: adding one writes the OrganizationAgent, a token is a
TokenRequest for the ServiceAccount Cirrus made, shown once with the
same client setup as a namespace's, and revoking deletes the
OrganizationAgent, which ends its tokens. The header's link goes by
the person's groups and decides nothing; the API server refuses anyone
who isn't an owner, and the page says so. Admins, members and viewers
of the organization can't see its agents. Cirrus takes a moment to
make a new agent's ServiceAccount: adding one waits a few seconds for
it, and says to use **New token** if it isn't there by then.

**Where a token works.** `/mcp` takes the ServiceAccount from the API
server's answer about the token, as before. One in a `cirrus-org-`
namespace is an organization's agent: its own OrganizationAgent is read
with its own token, and its `status`, which only Cirrus writes, names
the organization and the namespaces it's let in to
(`src/lib/mcp/scope.ts`). A token there with no agent to read, such as
the namespace's `default` ServiceAccount's, is refused. Any other
ServiceAccount is a namespace's agent, exactly as it was. Nothing
rests on the name: nobody but Cirrus and a cluster admin can put a
ServiceAccount in such a namespace or write a status there, and a
status that listed more than the token has would only have the tools
offer namespaces the API server then refuses, since every call is
made with the token. `src/lib/mcp/identity.ts` has the reasoning.

**What the tools look like.** The same ten, plus `get_organization`,
which names the organization and the namespaces the token works in.
Each of the ten takes one more argument, `namespace`, required, whose
schema lists those namespaces, and a call is refused, with the list,
for any other, an agent limited to one namespace included.
`list_applications` alone may leave it out, and then lists every
namespace's applications, each with its namespace; a namespace that
can't be read is named under `unread` rather than failing the rest.
A call is then run just as a namespace's agent's would be there, waits
and progress included. The instructions open by saying which
namespaces the token has, that each call names one, and to ask a
person rather than guess between, say, live and staging.

`create_application` and `update_application` aren't trimmed in
`tools/list` for an organization's agent. Which namespace a call is
for isn't known when the tools are listed, and reading every
namespace's capabilities to list them would be a request for each on
every connection. Every field is shown; what the named namespace can't
have is refused when asked for, with Cirrus's reason, and
`get_capabilities` says for each namespace beforehand.

For a namespace's agent nothing changes: the same tools, schemas and
instructions, byte for byte, and no `get_organization`.

### Development without signing in

There are two other modes. Neither is ever used unless you ask for it
by name:

- `METEOROLOGIST_KUBE_MODE=fixtures` uses a pretend cluster held in
  memory. It has namespaces and applications in every state the pages
  draw (healthy, migrating, blocked, crash looping with no webhook,
  not yet seen by Cirrus). Changes
  last until the server restarts. Nothing reaches a real cluster.
  `METEOROLOGIST_FIXTURE_NAMESPACES=team-shop,sandbox` shows the pages
  as someone with the `edit` role in only those namespaces. The
  organization `acme` has two namespaces and two agents, one for both
  and one for `agency` alone, on its page and at
  `/organization-agents/acme`.
- `METEOROLOGIST_KUBE_MODE=kubeconfig` makes every request as the user
  in the file that `METEOROLOGIST_KUBECONFIG` names. That variable is
  the only one read. `KUBECONFIG` and `~/.kube/config` are never picked
  up on their own, so a shell pointed at production can't be used by
  accident. Pointing `METEOROLOGIST_KUBECONFIG` at one of those files is
  fine, because that's a deliberate choice. A production build refuses
  this mode unless `METEOROLOGIST_ALLOW_KUBECONFIG_IN_PRODUCTION=true`
  is also set, for a local test of `next start`.

A bar across the top of every page shows which development mode is in
use.

You can also set `METEOROLOGIST_KUBECONFIG` in the default `user` mode.
Then only the kubeconfig's cluster address and CA are used; people
still sign in and act as themselves. That's how you try the real
sign-in from a laptop.

## Settings

| Variable                                       | Needed for                   | Meaning                                                                                                                                                                                                                          |
| ---------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `METEOROLOGIST_KUBE_MODE`                      |                              | `user`, `kubeconfig` or `fixtures`. Deployed, it's always `user`. Locally, when unset, it follows from what's set: `OIDC_ISSUER` means `user`, `METEOROLOGIST_KUBECONFIG` alone means `kubeconfig`, and nothing means `fixtures` |
| `METEOROLOGIST_URL`                            | `user`, deployed             | The public address, e.g. `https://meteorologist.example.org`. Redirect URIs are built from it. Locally it defaults to `http://localhost:$PORT` (3000)                                                                            |
| `OIDC_ISSUER`                                  | `user`                       | The Authentik application's issuer, e.g. `https://auth.example.org/application/o/meteorologist/`                                                                                                                                 |
| `OIDC_CLIENT_ID`                               | `user`                       | The provider's client ID                                                                                                                                                                                                         |
| `OIDC_CLIENT_SECRET`                           | `user`, confidential clients | The provider's client secret                                                                                                                                                                                                     |
| `OIDC_SCOPES`                                  |                              | Defaults to `openid profile email offline_access`                                                                                                                                                                                |
| `SESSION_SECRET`                               | `user`                       | At least 32 characters; `openssl rand -base64 48`                                                                                                                                                                                |
| `KUBE_API_SERVER`, `KUBE_CA_FILE`              | outside a cluster            | The API server's address and CA. Inside a pod, the in-cluster ones are used                                                                                                                                                      |
| `KUBE_INSECURE_SKIP_TLS_VERIFY`                |                              | `true` to skip checking the API server's certificate (development only)                                                                                                                                                          |
| `METEOROLOGIST_KUBECONFIG`                     | `kubeconfig`                 | Path to a kubeconfig; a leading `~` works                                                                                                                                                                                        |
| `METEOROLOGIST_KUBECONFIG_CONTEXT`             |                              | A context in it other than the current one                                                                                                                                                                                       |
| `METEOROLOGIST_ALLOW_KUBECONFIG_IN_PRODUCTION` |                              | `true` to let `next start` use the kubeconfig mode                                                                                                                                                                               |
| `METEOROLOGIST_NAMESPACE_LISTER_TOKEN_FILE`    | limited access               | A token that may list namespaces. Without it, people who can't list namespaces themselves find none                                                                                                                              |
| `METEOROLOGIST_FIXTURE_NAMESPACES`             |                              | In `fixtures` mode, the namespaces to act as if limited to, comma separated                                                                                                                                                      |
| `METEOROLOGIST_HUBBLE_RELAY`                   |                              | Hubble Relay as host:port, such as `hubble-relay.kube-system.svc:80`, for the network map's traffic. Unset, the map shows where nodes are and no traffic                                                                         |

Put local settings in `.env.local`, which git ignores.

Anything the mode needs that's missing is listed, all of it at once,
as the response to every page and in the server's log, rather than
as a stack trace. A plain-HTTP `OIDC_ISSUER`, such as an Authentik
running on your machine, is accepted outside production.

## Running it locally

You need Bun 1.4.2. The scripts run Next under Node; Next 16 works on
Node 26.

```sh
cd ui/meteorologist
bun install
bun run dev:fixtures        # http://localhost:3000, a pretend cluster
```

`bun run dev` with nothing set up does the same.

Against a cluster, as a kubeconfig's user — naming the kubeconfig is
enough:

```sh
METEOROLOGIST_KUBECONFIG=~/.kube/dev-cluster.yaml bun run dev
```

Whoever that kubeconfig is, Meteorologist acts as them for everyone
who opens the page, so mind which cluster it points at.

With the real sign-in, from a laptop:

```sh
# .env.local
OIDC_ISSUER=https://auth.example.org/application/o/meteorologist/
OIDC_CLIENT_ID=meteorologist
OIDC_CLIENT_SECRET=...
SESSION_SECRET=...
METEOROLOGIST_KUBECONFIG=~/.kube/dev-cluster.yaml   # for the address and CA only
```

For this to work, the Authentik provider has to allow
`http://localhost:3000/auth/callback` as a redirect URI.

## Checks

```sh
bun run typecheck
bun run lint
bun run test           # bun test: capabilities, form conversion, warnings, health, sessions, office records
bun run format:check   # Prettier, 120 columns, like the installer
bun run build          # next build, standalone output
```

## The image

`Dockerfile` builds the app with Bun and runs Next's standalone
`server.js` on Node, as the unprivileged `node` user, on port 3000.
`/healthz` answers as soon as the server is up, for probes. The build
fetches fonts from Google Fonts, so it needs network access.

```sh
docker build -t meteorologist ui/meteorologist
docker run -p 3000:3000 -e METEOROLOGIST_KUBE_MODE=fixtures meteorologist
```

## Releasing

`.github/workflows/meteorologist.yml` checks Meteorologist (typecheck,
lint, formatting, tests) and builds the image for amd64 and arm64 on
every pull request. Pushes to `main` publish
`ghcr.io/mellow-technology/meteorologist:main` and `:sha-<commit>`. A
tag `meteorologist-v<version>` publishes `:<version>` and `:latest`; a
version with a hyphen, like `0.2.0-rc.1`, leaves `:latest` alone.

The version is `package.json`'s, and the release script pushes the tag
for it, from the repository's root:

```bash
bun scripts/release/meteorologist.ts set minor   # or set 0.2.0; commit and merge it
bun scripts/release/meteorologist.ts --dry-run   # the checks alone
bun scripts/release/meteorologist.ts             # the checks, then the tag, pushed
```

It tags only what's on `origin/main`, with nothing uncommitted, and
only a version newer than the last released. The workflow checks the
tag against `package.json` too.

## Layout

```text
src/
  proxy.ts                  sign-in check and token refresh, before every page
  app/                      pages, and the /auth/*, /healthz and /mcp routes
  components/               the form, switches, and local pieces GUI Mellow lacks, such as loading placeholders (GM-15)
  lib/
    capabilities.ts         the namespace capability registry
    environment.ts          where secret and shared environment values are kept
    actions.ts              server actions: every change made to the cluster
    config.ts               settings, from the environment
    auth/                   OIDC and the session cookie
    agents/                 agent tokens: ServiceAccounts for MCP clients
    kube/                   the KubeClient interface and its implementations
    mcp/                    the MCP endpoint's protocol, tools and instructions
    namespace/              namespace settings, and what someone with limited access can reach
    office.ts               the installer's package records: reading them, office applications, their health
    postgres.ts             the Postgres Cirrus gives each namespace, mirroring Cirrus's defaults
    regions.ts              region codes and names, mirroring the installer's list
    webapp/                 WebApplication types, form conversion, warnings, health, live status
```

`src/lib/webapp/types.ts` mirrors `operators/cirrus/src/crd.rs`, which
is the authoritative schema. Change them together.
