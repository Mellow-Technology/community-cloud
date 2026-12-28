# Community Cloud Applications

The applications a Community Cloud instance runs. Most live in the
`cc-office` namespace, created by `office/Office.namespace.yaml`.

Each one is a package in the installer, and the `helm-charts` bundle
installs every package the configuration enables. Most also have a
bundle of their own — `community-cloud run-bundle <name> <node>
cc.config.json` installs it and what it needs on its own. Headlamp
has no bundle and is installed through `helm-charts`; Authentik comes
from a plugin.

Each application is split by what each piece is, so it can be read
one at a time: `.database.yaml` for its database, `.storage.yaml` or
`.bucket.yaml` for where it keeps files, `.config.yaml` for its
settings, `.network.yaml` for how it's reached. A `.values.yaml` is
Helm values rather than a manifest. All of them are templates,
rendered against `cc.config.json`; to see one as the installer would
apply it:

```bash
community-cloud run-template embed://apps/twenty/Twenty.yaml cc.config.json --dry-run --namespace cc-office
```

Without `--dry-run`, `run-template` applies it. `--namespace` says
whose mail settings to render `.Values.mail` with.

## Who may sign in

An application that signs people in through Authentik has a
`.blueprint.yaml`, which makes its client there and says who may use
it: the members of its own group, `app-<slug>`, and the cluster's
administrators (`values.clusterAdminGroup`). Meteorologist is the
exception, open to anyone in a `k8s-` group, since that's what a
namespace's people are in. See
[who may use each application](../../installer/README.md#who-may-use-each-application).

## The shared namespace (`office/`)

| File | What it is |
|---|---|
| `Office.namespace.yaml` | The `cc-office` namespace, labelled so its listeners may attach to the cluster Gateway and its applications may keep buckets in SeaweedFS. |
| `Office.database.yaml` | The shared CloudNativePG cluster, `cc-postgres`. |
| `Office.roles.yaml` | The database roles for Twenty, Mattermost and Authentik. |
| `RedisStandalone.yaml` | The Redis the applications share, made by the OpsTree operator. |
| `RabbitmqCluster.yaml` | The RabbitMQ the applications share, made by the RabbitMQ Cluster Operator. |
| `MariaDB.yaml` | The MariaDB the applications that need MySQL share, `cc-mariadb`, made by the MariaDB operator. |
| `ClickHouse.yaml` | The ClickHouse the applications that keep large numbers of events share, `cc-clickhouse`, made by Altinity's ClickHouse operator. |
| `ClickHouse.provision.yaml` | The script an application runs to get a database and user of its own in it. |

The cluster and the roles come with the `cloudnative-pg` package,
which also makes each role's Secret. Applications added since bring
their own role instead.

The Redis comes with the `redis-operator` package, which installs the
operator into `community-cloud` and applies `RedisStandalone.yaml`. It's `redis` on 6379 in
`cc-office`, with its password in the `cc-redis` Secret; each
application keeps to a database number of its own.

The RabbitMQ comes with the `rabbitmq-operator` package, which
installs the RabbitMQ team's operators and applies
`RabbitmqCluster.yaml`. It's `rabbitmq` on 5672 in `cc-office`. Each
application has a vhost of its own and a user that can only use it,
from `Vhost`, `User` and `Permission` resources the Messaging Topology
Operator carries out; it writes the user's credentials into
`<user>-user-credentials`.

The MariaDB comes with the `mariadb-operator` package, which installs
the MariaDB operator into `community-cloud` (its resource types come
from `mariadb-operator-crds`) and applies `MariaDB.yaml`. It's
`cc-mariadb` on 3306 in `cc-office`, for the applications that only
run on MySQL, with its root password in the `cc-mariadb` Secret. As
with cc-postgres, an application brings its own `Database`, `User` and
`Grant`, with the user's password in a Secret of its own, and only the
operator connects as root. It has no backups yet.

The ClickHouse comes with the `clickhouse-operator` package, which
installs Altinity's operator into `community-cloud` and applies
`ClickHouse.yaml`. It's `cc-clickhouse` in `cc-office`, on 8123 over
HTTP and 9000 over its own protocol, limited to 4GiB of memory. The
operator has no resource for a database or a user, so an application
runs `provision.sh`, from `ClickHouse.provision.yaml`, in an init
container instead. That makes both, with the password from a Secret of
the application's own, and the user can reach nothing but its own
database. The file says what the script needs. The administrator it
connects as is `admin`, with its password in the `cc-clickhouse`
Secret. It has no backups yet.

## Authentik (`authentik/`)

[Authentik](https://goauthentik.io) is the identity provider, and what
everything else authenticates against, the cluster's own API server
included. It's installed by the `authentik` package, from these files;
it's reached at `values.domain.auth`.

| File | What it is |
|---|---|
| `Authentik.values.yaml` | Helm values. |
| `Authentik.database.yaml` | Its CloudNativePG database. |
| `Authentik.storage.yaml` | Its bucket in SeaweedFS, for icons, backgrounds and reports, and keys to only that. |
| `Authentik.network.yaml` | Its listeners on the cluster Gateway, and its routes. |
| `Authentik.config.yaml` | The typefaces its pages are set in, with their licence, which the server mounts among its static files. |
| `Authentik.blueprint.yaml` | Its name and look: Community Cloud's title, and the stylesheet that gives it GUI Mellow's colours and shapes — a blueprint, not a manifest. |
| `Authentik.recovery.blueprint.yaml` | Resetting a forgotten password by email, for everyone but administrators — a blueprint, not a manifest. |
| `Authentik.notifications.blueprint.yaml` | Who is told when sign in is being probed, or is broken — a blueprint, not a manifest. |
| `Authentik.secondfactor.blueprint.yaml` | A second factor for administrators, set up as they sign in — a blueprint, not a manifest. |

The chart bundles its own PostgreSQL. Community Cloud turns that off
and points it at CloudNativePG instead — one way of running Postgres
across the cluster is easier to back up, upgrade and reason about.
Browsers load its icons and backgrounds straight from its bucket on
`values.domain.storage`. Those links aren't signed, so the bucket
allows anonymous reads of its objects, though not listing them.

### Resetting a password

Where `cc-office` has a mail server (`smtp.namespaces`), the sign in
page has a "Forgot password?" link. It leads to a flow the installer
owns, `community-cloud-recovery`, which mails a link good for half an
hour to the account named, and lets whoever opens it choose a new
password. They then sign in with it like anyone else: the flow doesn't
sign them in itself.

It never does this for a protected account:

- a superuser, which is what `akadmin` and the members of
  `authentik Admins` are,
- a member of the cluster administrators' group
  (`values.clusterAdminGroup`), or of a group inside it,
- an account that has been deactivated, or that isn't a person's.

A password reset sent by email makes the mailbox the credential. For
an administrator that is too much to rest on a mailbox, and anyone who
can type `akadmin` could otherwise have one sent there as often as
they liked.

From outside, the flow answers the same whoever is named: "email
sent", whether the name is an administrator's, somebody else's or
nobody's, and for a protected account or nobody nothing is sent. It
takes the same time to say so for an administrator as for a name
nobody has. A reset that really is sent takes around ten milliseconds
longer, which someone measuring carefully could use to tell that an
ordinary account exists; that is the sending itself, and isn't hidden.

Things to know:

- **Without a mail server there is no recovery flow**, and no link on
  the sign in page. One made by an earlier install is removed.
- **The flow is the only one.** The installer removes the flow
  `password-reset`, which the first cluster had made by hand, and its
  check-up fails if Authentik has any other recovery flow: a flow
  answers at `/if/flow/<slug>/` whether or not anything links to it,
  and one made by hand has none of these rules.
- **"Create recovery link" in Authentik's admin pages** works for
  ordinary accounts, and for a protected one makes a link that is
  refused when opened. Use "Set password" there, or the steps below.
- **Five asks for one name in five minutes, then a wait.** From the
  sixth the answer says to try again in five minutes, and nothing
  more is sent. It says so whoever the name belongs to, an
  administrator, somebody else or nobody, so it tells nothing apart
  either. Authentik 2026.11 counts asks made by starting the flow
  again, which earlier ones didn't.
- **A deactivated account stays deactivated.** Authentik's example
  recovery flow switches an account back on when its owner resets the
  password; this one doesn't.
- The file is applied on every install, and puts back what it names.
  Change the flow in Authentik and the next install undoes it; change
  the blueprint instead.

### Recovering an administrator

An administrator who has lost their password, or their second factor,
gets back in from inside the cluster. It needs `kubectl` access to
`cc-office`, which is already enough to do anything to Authentik, so
it gives away nothing an attacker with that access doesn't have.

```bash
kubectl -n cc-office exec deployment/authentik-worker -- ak create_recovery_key 10 akadmin
```

`10` is how many minutes the link is good for, and `akadmin` the
username. It prints a path:

```
/recovery/use-token/<key>/
```

Open it on Authentik's own address,
`https://<values.domain.auth>/recovery/use-token/<key>/`. It signs
the browser in as that account, without asking for a password or a
second factor, and works once. Then, under Settings in Authentik,
choose a new password, and set up a second factor again if that was
what was lost.

Treat the path as the password it stands in for: don't paste it
anywhere that keeps it. If it isn't used, it stops working when its
minutes are up.

### A second factor for administrators

Authentik asks for a second factor from anyone who has set one up, and
lets through anyone who hasn't. The installer adds a stage to the sign
in flow for administrators: a superuser, or a member of the cluster
administrators' group (`values.clusterAdminGroup`) or of a group
inside it. One who has neither an authenticator app (TOTP) nor a
security key or passkey (WebAuthn) is taken through setting one up
the next time they sign in, after their password, and is then let in.
From then on Authentik asks them for it each time. Nobody else is
made to have one, though anyone may add one under Settings.

Things to know:

- **It sets up, and never refuses.** An administrator without a phone
  to hand can't finish signing in until they have one, but isn't
  locked out: the steps under
  [Recovering an administrator](#recovering-an-administrator) don't
  go through the sign in flow.
- **It takes effect at the next sign in**, not for sessions already
  open.
- **A lost second factor** is recovered the same way as a lost
  password: get in with a recovery key, remove the old device under
  Settings, and the next sign in sets up a new one.
- It adds a stage of its own,
  `community-cloud-administrators-second-factor`, and changes none of
  Authentik's, so an Authentik upgrade re-applying its own blueprints
  leaves it in place. Removing the stage's binding in Authentik lasts
  until the next install.
- Signing in through another identity provider (a source), if one is
  ever added to Authentik, uses a different flow and isn't covered.

### Who is told

Authentik keeps an event for every failed sign in, and out of the box
tells nobody. The installer adds notification rules that go to the
members of the cluster administrators' group
(`values.clusterAdminGroup`): in Authentik's own notifications, the
bell at the top of its pages, and by email where `cc-office` has a
mail server.

| Rule | Sent when | As |
|---|---|---|
| `community-cloud-notify-administrator-sign-in` | A sign in as a superuser or a cluster administrator fails. Once an hour for each account. | alert |
| `community-cloud-notify-recovery-refused` | A password reset is asked for a protected account, and refused. | alert |
| `community-cloud-notify-recovery-asked` | A password reset link is sent to somebody. Only with a mail server. | notice |
| `community-cloud-notify-suspicious-request` | Authentik calls a request suspicious, such as a token used by something that shouldn't have it. | warning |
| `community-cloud-notify-broken` | A policy throws, or a stage can't do what it's configured to. Once an hour for each of the two. | alert |
| `community-cloud-notify-many-attempts` | The twentieth failed sign in or password reset asked for since the hour began. | warning |

Each rule sends once an hour at most, counted by the clock: the first
event of its kind since the hour began. The rest are in Authentik's
event log (Events > Logs), with where each came from. So a campaign
that goes on all day is a couple of dozen messages of each kind to
each administrator, not one for each attempt.

Things to know:

- **Somebody has to be in the group, with an email address.** The
  installer makes the group and never changes who is in it. `akadmin`
  isn't in it unless added.
- **A failed sign in with a name nobody has leaves no event**, so no
  rule sees it. Authentik writes those to its server's log only. A
  password reset asked for such a name does leave one,
  `custom_recovery_unknown`, and counts towards the twentieth.
- **Authentik's own rules, `default-notify-*`, tell nobody**, here or
  on any Authentik of this version: its blueprint sets a field the
  rule no longer has, so they have no group. They're left that way.
  Given a group they would send a message for every event.
- The events the recovery flow writes are kept thirty days, not the
  year Authentik keeps its own.

### Upgrading Authentik

The package pins Authentik's chart (`packages.ts`), and the chart's
version is the Authentik it runs: 2026.11.1. A newer installer that
pins a newer one upgrades Authentik the next time the `authentik`
package is run. Three things about that are Authentik's own rules, and
worth knowing before running it.

**One release line at a time.** Authentik's lines are named for their
year and month (2026.5, 2026.8, 2026.11), and it only upgrades from
one line to the next. A 2026.11 server pointed at a 2026.5 database
exits as it starts, saying "Major version skips are not allowed", and
changes nothing. The installer looks first: it reads the version off
the running server's image and stops, before touching anything, when
the pinned version can't be reached from it. A cluster on 2026.5 gets
to 2026.11 through the newest 2026.8, by pinning that in its
configuration for one run:

```json
"packages": { "authentik": { "enabled": true, "version": "2026.8.7" } }
```

```bash
community-cloud run-bundle helm-charts server-1 cc.config.json --packages authentik
```

Then take the `version` out, and run the same command again for
2026.11.1. Sign in between the two, to see the first went well. Each
run replaces the server and worker pods. The old server goes on
answering until the new one is ready, but the new pods migrate the
database as they start, and the old server can fail on what it then
finds: expect sign in to fail for a short spell in each run, a
quarter of a minute on a small database, longer where Authentik has
millions of events to re-index.

**No way back but a backup.** Authentik migrates its database as it
starts and can't migrate it down, so the version it was on won't run
against it afterwards. The way back is a copy of the database from
before. Nothing on the cluster takes one: `cc-postgres` has no backups
yet. Take one by hand before each run:

```bash
primary=$(kubectl -n cc-office get pods -l cnpg.io/cluster=cc-postgres,cnpg.io/instanceRole=primary -o name)
kubectl -n cc-office exec "$primary" -c postgres -- pg_dump -Fc -d authentik > authentik-before-upgrade.dump
```

To go back, stop Authentik, put the copy in place of the database, and
install the version it came from:

```bash
kubectl -n cc-office scale deployment/authentik-server deployment/authentik-worker --replicas=0
kubectl -n cc-office exec "$primary" -c postgres -- psql -c 'DROP DATABASE authentik' -c 'CREATE DATABASE authentik OWNER authentik'
kubectl -n cc-office exec -i "$primary" -c postgres -- pg_restore --no-owner --role=authentik -d authentik < authentik-before-upgrade.dump
```

Then run the `authentik` package with the installer release that
pinned the version the copy is from. Everything done in Authentik
since the copy was taken is lost with it: accounts made, passwords
changed, second factors set up. The dump holds password hashes and
every client's secret, so keep it as carefully as the configuration.

**Authentik puts its own blueprints back.** On an upgrade it applies
the blueprints it ships with again, which sets the things they
describe back to how Authentik makes them. The installer's blueprints
are applied after the chart, in the same run, and set them back again.
In between, a minute or so, the sign in page's title can read "Welcome
to authentik!". Nothing else of the installer's is undone by it: going
from 2026.5 to 2026.8 and from 2026.8 to 2026.11, the stages in the
sign in flow, and what each application's client allows, were the same
before the installer's blueprints were applied again as after. If the
run stops between the chart and the blueprints, run the `authentik`
package again.

Two things about where Authentik is reached:

- 2026.11 won't start without a base URL, and worse, its worker
  migrates the database before its server finds one missing. The
  values give it the address people reach it at,
  `https://<values.domain.auth>` (`Authentik.values.yaml`). Authentik
  fills its setting in from that only while the setting is empty, so
  one changed under System > Settings stays as it was set.
- From 2026.8 it takes the scheme and host of a request from the
  forwarding headers only when the request comes from an address it
  trusts as a proxy, and trusts the private ranges unless told
  otherwise. The
  cluster Gateway reaches it from the pod network, which is inside
  them with K3s's own `10.42.0.0/16`. A cluster whose `k3s.clusterCidr`
  is outside 10.0.0.0/8, 172.16.0.0/12 and 192.168.0.0/16 has to name
  it, as `authentik.listen.trusted_proxy_cidrs` in the values, or
  Authentik takes every request for plain HTTP.

Notifications for events in the moments before the step to 2026.11
may not be sent: the tasks that send them, if still queued when the
old worker stops, are in a shape the new one refuses. The events
themselves are kept.

## Twenty CRM (`twenty/`)

[Twenty](https://twenty.com) is an open-source CRM, deployed as a
server and a worker. Install it with the `twenty` package; it's
reached at `values.domain.crm`.

| File | What it is |
|---|---|
| `Twenty.yaml` | The server, which sets up and migrates its database as it starts, and the worker. |
| `Twenty.database.yaml` | Its CloudNativePG database. |
| `Twenty.storage.yaml` | Its bucket in SeaweedFS, for uploads, and keys to only that. |
| `Twenty.config.yaml` | Its settings, mail included. |
| `Twenty.network.yaml` | Its listeners on the cluster Gateway, and its routes. |

Its queues are in the shared Redis. It signs sessions with a key in
the `twenty-crm-app-secret` Secret and encrypts stored credentials with
another in `twenty-crm-encryption-key`, both generated by the
installer. A `twenty-crm-fallback-encryption-key` Secret, if there is
one, is an older key it can still decrypt with while it re-encrypts.
It sends mail through the namespace's mail server. It has its own
accounts; signing in through Authentik needs Twenty's enterprise key.

Twenty lets anyone register an OAuth client at `/oauth/register`
without signing in, which is how an MCP client introduces itself, and
has no setting to stop it. The route closes that address: a request
for it, in any capitals or with a slash after it, gets Twenty's own
404. API keys and applications installed from Twenty's pages don't use
it. Connecting an MCP client by Twenty's address alone does, and needs
`values.twenty.oauthRegistration` set to `true`, which leaves the
address open to everyone.

## Lago (`lago/`)

[Lago](https://getlago.com) is billing: plans, subscriptions, usage
and invoices. Install it with the `lago` package; its web app is
reached at `values.domain.billing` and its API at
`values.domain.billingApi`.

| File | What it is |
|---|---|
| `Lago.yaml` | The API, which migrates first, and the worker and the clock, which wait for it. |
| `Lago.front.yaml` | The web app. |
| `Lago.pdf.yaml` | Gotenberg, which renders the invoices. |
| `Lago.database.yaml` | Its role and database in cc-postgres. |
| `Lago.bucket.yaml` | Its bucket in SeaweedFS, for PDFs, exports and logos, and keys to only that. |
| `Lago.config.yaml` | Its configuration, the web app's, and a Rails initializer of ours. |
| `Lago.network.yaml` | Its listeners on the cluster Gateway, and its routes. |

Lago has no OpenID Connect, so it isn't signed into through Authentik.
Sign up is off, and the first account is made on first start with
`values.adminEmail` and a generated password, in the `lago-admin`
Secret; everyone else is invited from inside Lago. Its queues and
cache are in the shared Redis, and its files in a bucket in the
cluster's SeaweedFS, so it needs the `redis-operator` and `seaweedfs`
packages, which it brings with it.

Links to its files go to its API, which fetches them from the bucket
and sends them on, rather than redirecting to the bucket as Rails
would by default. Rails would sign that redirect for the address Lago
reaches SeaweedFS on, inside the cluster, so a customer following it
to an invoice would get nowhere. Lago has no setting for it, so it's a
one line initializer in `Lago.config.yaml`.

## Documenso (`documenso/`)

[Documenso](https://documenso.com) is document signing. Install it
with the `documenso` package; it's reached at `values.domain.signing`.

| File | What it is |
|---|---|
| `Documenso.yaml` | The application. |
| `Documenso.database.yaml` | Its role and database in cc-postgres. |
| `Documenso.config.yaml` | Its configuration. |
| `Documenso.network.yaml` | Its listeners on the cluster Gateway, and its routes. |
| `Documenso.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |

It signs in through Authentik with OpenID Connect, and only that way:
passwords are off, and an account is made for whoever Authentik lets
through. Signers open documents through the links they're sent, with
no account. Documents are kept in the database, so it needs no volume,
and completed ones are signed with a self-signed certificate the
installer generates.

## Methods (`methods/`)

[Methods](https://github.com/Mellow-Technology/methods) is projects
and work items, for people and the bots working with them. Install it
with the `methods` package; it's reached at `values.domain.methods`.

| File | What it is |
|---|---|
| `Methods.yaml` | The application: its web app, API and MCP endpoint, on one port. |
| `Methods.database.yaml` | Its role and database in cc-postgres. |
| `Methods.storage.yaml` | Its bucket in SeaweedFS, and the keys to it. |
| `Methods.config.yaml` | Its configuration. |
| `Methods.network.yaml` | Its listeners on the cluster Gateway, and its routes. |
| `Methods.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |

It signs in through Authentik with OpenID Connect, and only that way:
passwords and sign up are off, and an account is made for whoever
Authentik lets through. Whoever makes a workspace owns it. Bots
connect to `/mcp` with access tokens their owners make in its
settings. It migrates its own database on start, and serves the files
in its bucket itself, so SeaweedFS stays inside the cluster. The route
has no request time limit, since each browser holds its live updates
open as one long request.

## Forgejo (`forgejo/`)

[Forgejo](https://forgejo.org) is source control: git repositories,
with issues, pull requests, and package registries, container images
among them. Install it with the `forgejo` package; it's reached at
`values.domain.git`.

| File | What it is |
|---|---|
| `Forgejo.yaml` | The application: its web interface, API and git over HTTPS, on one port. |
| `Forgejo.database.yaml` | Its role and database in cc-postgres. |
| `Forgejo.storage.yaml` | Its volume, for the repositories, and its bucket in SeaweedFS, for everything else, with keys to only that. |
| `Forgejo.config.yaml` | Its configuration: app.ini, as environment variables. |
| `Forgejo.provision.yaml` | The script its first container runs: migrations, the first administrator, and the sign in through Authentik. |
| `Forgejo.network.yaml` | Its listeners on the cluster Gateway, and its routes. |
| `Forgejo.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |

Git wants its repositories on a local disk, so they're on a TopoLVM
volume of `storage.allocations.forgejoGb`, which keeps the pod on the
node the volume was first made on. What grows without anyone noticing
— LFS objects, attachments, avatars, packages — is in its bucket, which
Forgejo serves itself, so SeaweedFS stays inside the cluster.

It signs in through Authentik with OpenID Connect, and makes an
account for whoever Authentik lets through, named after their
Authentik username. Someone whose name or address is already an
account's is asked to sign in to that account to link the two. Sign up
is otherwise off. Members of `values.clusterAdminGroup` are Forgejo
administrators, checked each time they sign in, so they see every
namespace's organization. The first administrator, `forgejo-admin`, is
for getting in without Authentik: it's made with an address of its own,
`forgejo-admin@<values.domain.git>`, since one shared with the cluster
admin's Authentik account would have Forgejo ask for `forgejo-admin`'s
password instead of making them an account, and the password in the
`forgejo-admin` Secret. Both of those live in Forgejo's database rather than its
app.ini, so a first container makes them before Forgejo starts: the
administrator only while there's none, and the sign in kept in step
with the `forgejo-oidc` client every time.

Git goes over HTTPS, with an access token (Settings → Applications)
for a password, or over SSH on **port 1337** of the cluster's
addresses, with a key added in Settings → SSH Keys. SSH goes through a
TCP listener on the cluster Gateway and a `TCPRoute` to Forgejo's own
SSH server on 2222. It can't share 443, since SSH has no hostname to
route on, and 22 on those addresses is the gateway nodes' own `sshd`.
A cluster behind a router (the Gateway's port-forward mode) needs 1337
forwarded too. Forgejo
Actions is on, with runners from Cirrus: one per namespace with the
Forgejo capability (see [Builds](../../docs/builds.md)). The form
for a new repository starts at private, and nothing is fetched from
outside — avatars, fonts, update checks.

Its package record (`cc-package-forgejo`) has a `forge` block:
- its public address, which is also its container registry;
- its address inside the cluster;
- the `forgejo-admin` Secret.

That's how Cirrus finds the built-in Forgejo and gives each namespace
an organization, a bot and a token on it, without anyone pasting a
token. Webhooks may go to the internet and to
`cirrus.community-cloud.svc.cluster.local`, the name Cirrus gives it
for its own hooks, but nowhere else private.

Forgejo's image writes app.ini from the environment on every start,
onto its volume, and Forgejo keeps the keys it generates for itself
there too. So a setting taken out of `Forgejo.config.yaml` stays as it
was; change it instead. The key it encrypts what it stores with is the
`forgejo-secret-key` Secret, which shouldn't be replaced.

## Swetrix (`swetrix/`)

[Swetrix](https://swetrix.com) is web analytics without cookies.
Install it with the `swetrix` package; it's reached at
`values.domain.analytics`.

| File | What it is |
|---|---|
| `Swetrix.yaml` | The API and the web interface, and the init container that makes its database. |
| `Swetrix.config.yaml` | Its configuration. |
| `Swetrix.network.yaml` | Its listeners on the cluster Gateway, and its routes: `/backend` to the API, the rest to the interface. |
| `Swetrix.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |

It signs in through Authentik with OpenID Connect, and only that way.
An account is made for whoever Authentik lets through, and knows them
by their email address. Accounts, settings and everything it counts
are in cc-clickhouse. Its cache and queues are in the shared Redis, in
database 0, which is Twenty's too because Swetrix can't be given
another. It sends no mail.

The whole hostname is public, since the browsers of people visiting a
site send what they do to `/backend`. The API takes a visitor's address
from the Gateway, and the route takes off the header that could
override it.

## ProjectSend (`projectsend/`)

[ProjectSend](https://projectsend.org) is file sharing with clients.
Install it with the `projectsend` package; it's reached at
`values.domain.files`.

| File | What it is |
|---|---|
| `ProjectSend.yaml` | The application: nginx, PHP, its queue workers and scheduler in the one official image. |
| `ProjectSend.database.yaml` | Its database, user and grant in cc-mariadb. |
| `ProjectSend.storage.yaml` | Where its files go: a volume, or a bucket in SeaweedFS and keys to only that. |
| `ProjectSend.config.yaml` | Its configuration. |
| `ProjectSend.provision.yaml` | The script its first container runs, which writes its sign in and storage settings. |
| `ProjectSend.network.yaml` | Its listeners on the cluster Gateway, and its routes. |
| `ProjectSend.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |

It only runs on MySQL, so its database is in cc-mariadb rather than
cc-postgres, and its sessions, cache and queue are in the shared Redis
(databases 4 and 5). Its files are on a TopoLVM volume, or with
`values.projectsend.storage` set to `s3`, in a bucket in SeaweedFS.
ProjectSend hands a download over as a link signed for the bucket, so
it talks to SeaweedFS on `values.domain.storage`, where a browser can
follow the link, rather than inside the cluster.

ProjectSend keeps its settings in its database, with nothing to set
them from outside. So its first container waits for the database,
migrates it, and writes the two settings it can't start without
through ProjectSend's own models: signing in through Authentik with
the client in `projectsend-oidc`, and for `s3`, the bucket. The client
and the bucket are kept in step on every start. Whether the sign in is
on, and whether it makes accounts, are set the first time only, and
are an administrator's to change after that.

ProjectSend's AI assistant connector lets anyone register an OAuth
client at `/oauth/mcp/register` without signing in, as Twenty does. Its
own setting for that switches the whole connector off, so the route
closes the address and leaves the connector: a request for it, however
it's spelt, gets ProjectSend's own 404. An assistant then connects by
naming itself with the address of a client metadata document, which
ProjectSend reads when someone signed in is asked to approve it.
`values.projectsend.oauthRegistration` set to `true` leaves the
address open to everyone.

It signs in through Authentik with OpenID Connect, or with a password.
The first administrator is made with `values.adminEmail` and the
password in the `projectsend-admin` Secret. Signing in through
Authentik with the same address is the same account, since the
blueprint has Authentik vouch for addresses, as Documenso's does.
Anyone else Authentik lets through becomes a client.

## Mattermost (`mattermost/`)

[Mattermost](https://mattermost.com) is team chat. Install it with the
`mattermost` package; it's reached at `values.domain.mattermost`. The
package needs `mattermost-operator`, which installs the Mattermost
operator into `community-cloud`; the operator runs the installation in
`Mattermost.yaml`, in `cc-office`.

| File | What it is |
|---|---|
| `Mattermost.yaml` | The installation the operator runs: one replica, external database and file store. |
| `Mattermost.values.yaml` | Helm values for the operator. |
| `Mattermost.database.yaml` | Its CloudNativePG database. |
| `Mattermost.storage.yaml` | Its bucket in SeaweedFS, for uploads, and keys to only that. |
| `Mattermost.network.yaml` | A Service for its pods, and its listeners and routes on the cluster Gateway. |

## Headlamp (`headlamp/`)

[Headlamp](https://headlamp.dev) is a web UI for the cluster itself.
Install it with the `headlamp` package; it's reached at
`values.domain.headlamp`. It runs the cluster rather than being one
of the applications on it, so it goes in `community-cloud`, not
`cc-office`. People sign in through Authentik, and Headlamp talks to
the cluster as them: the installer has K3s's API server trust
Authentik for the client `headlamp` (see
[signing in to the cluster](../../installer/README.md#signing-in-to-the-cluster)),
so what someone can see is what RBAC gives `authentik:<their username>`
and their `authentik:<group>`s. Authentik lets in the members of
`app-headlamp` and of `values.clusterAdminGroup` (`k8s-admins` unless
it's set), who are cluster admins. The API server then only takes
members of a `k8s-` group, so someone in `app-headlamp` needs one of
those too. Unlike the other applications' clients, Headlamp's
client ID is fixed as `headlamp`, since the API server is told it.

| File | What it is |
|---|---|
| `Headlamp.values.yaml` | Helm values: OpenID Connect, and the plugins mounted. |
| `Headlamp.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |
| `Headlamp.plugins.yaml` | Community Cloud's plugins, a ConfigMap each. |
| `Headlamp.rbac.yaml` | Cluster admin for the members of `values.clusterAdminGroup`. |
| `Headlamp.network.yaml` | Its listeners on the cluster Gateway, and its routes. |

The plugins are built from `headlamp/plugins/` at the top of the
repository with `bun run build:plugins`, and the installer carries
the builds. Their ConfigMaps are applied before
the chart, and Headlamp is restarted when they change.

## Meteorologist (`meteorologist/`)

Community Cloud's own web interface, built from `ui/meteorologist`:
namespaces, with their quotas, defaults and registries, and the
WebApplications Cirrus runs. Install it with the `meteorologist`
package; it's reached at `values.domain.meteorologist`, in
`community-cloud`. It works as Headlamp does: people sign in through
Authentik, and it calls the API with their token, so what they can do
is what RBAC already lets them. Its client ID is fixed as
`meteorologist`, since the API server is told it; the `cluster-sign-in`
bundle tells a running cluster.

| File | What it is |
|---|---|
| `Meteorologist.yaml` | Its Deployment and Service, and the one thing its own account may do: list namespaces, for people with access to only some of them. The usual token isn't mounted; it's given the API server's CA from `kube-root-ca.crt`. |
| `Meteorologist.blueprint.yaml` | Its client in Authentik — a blueprint, not a manifest. |
| `Meteorologist.network.yaml` | Its listeners on the cluster Gateway, and its routes. |

The image is pinned in `Meteorologist.yaml` and released with
`scripts/release/meteorologist.ts`, which sets the pin.

## Picoclaw (`picoclaw/`)

An AI agent with a web console. Install it with the `picoclaw`
package; it's reached at `values.domain.agent`, behind an Authentik
gate, since its agents run commands.

| File | What it is |
|---|---|
| `Picoclaw.yaml` | The agent and its console, and their Service. |
| `Picoclaw.config.yaml` | The configuration it starts with, the first time. |
| `Picoclaw.storage.yaml` | Its home: its saved configuration and its workspace. |
| `Picoclaw.network.yaml` | Its listeners on the cluster Gateway, and a route to its gate. |

See [picoclaw/README.md](./picoclaw/README.md).

## Mail

Mail is configured per namespace, under `smtp` in the configuration.
Applications that send email read their namespace's server as
`.Values.mail` — the installer renders a package's manifests for the
package's namespace — with `enabled`, `host`, `port`, `fromDomain`, and
the kind of TLS in the forms different applications want it: `scheme`
(`smtps` or `smtp`), `protocol` (`smtps`, `smtp+starttls` or `smtp`),
`implicitTls`, `startTls`, `ignoreTls`. The
username and password are in the `cc-smtp` Secret in the namespace;
read them with `optional: true`, so the application still starts in a
namespace given no mail. A pod annotation of `.Values.mail.revision`
restarts it when the server changes.

## Single sign on

Applications that sign in through Authentik, like Documenso, register
a client with Authentik as they're installed: the installer generates
the client ID and secret into a Secret, then hands Authentik the
application's `.blueprint.yaml` with them. Who may sign
in is decided in Authentik, by what's bound to each application there.

Something with no sign in of its own goes behind a gate instead: a
package that declares one gets an oauth2-proxy in front of it,
registered with Authentik the same way, with nothing to write here —
the proxy and its blueprint are built by the installer. Its route then
sends requests to `<name>-oauth2-proxy` on port 4180, rather than to
the application. Picoclaw is the one that does.

## What they share

- **Databases** are CloudNativePG, never a chart's bundled one, or
  for an application that only runs on MySQL, the shared MariaDB from
  the MariaDB operator. One built on ClickHouse uses the shared one
- **Files** are in a bucket each in SeaweedFS, or on a TopoLVM volume
  through `cc-local-ssd-fast` where an application needs a disk
- **Certificates** are cert-manager and Let's Encrypt, from the
  `cc-lets-encrypt` ClusterIssuer the `cert-manager` package applies
- **Ingress** is the Gateway API, served by Cilium's Envoy, through a
  ListenerSet on the cluster Gateway, `cc-letsencrypt-web-gateway`,
  which the `gateway` bundle makes
- **Domains** come from `values.domain.*` in the configuration, so an
  instance is rehomed by changing one file
