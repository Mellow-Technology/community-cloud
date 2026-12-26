/**
 * @file
 * What can be installed into a cluster, and what each thing needs
 * first.
 *
 * There are two halves to this and they belong in different places.
 * What a package *is* — which chart, from which repository, into which
 * namespace, and what has to exist before it — is a property of the
 * software and lives here. Which packages a particular cluster wants,
 * and any versions or values it pins, is a property of that cluster
 * and lives in its configuration.
 *
 * The dependencies are the reason this file exists rather than a flat
 * list. Community Cloud runs one Postgres, through CloudNativePG, and
 * the charts that ship their own are configured to use it instead. So
 * enabling Authentik has to mean installing CloudNativePG first,
 * whether or not anyone remembered to ask for it.
 *
 * Where a package goes follows from what it's for:
 *
 * - cc-office is for the applications the cluster is there to run,
 *   and the things they share — the one Postgres, Redis and RabbitMQ.
 * - community-cloud is for what runs the cluster itself: operators,
 *   and tools for running it, like Headlamp. An operator serves every
 *   namespace, so it doesn't belong in any one application's.
 * - An operator goes in a namespace of its own instead when its
 *   project says to install it there (cert-manager, cnpg-system,
 *   rabbitmq-system, topolvm-system, tailscale), or when it's made to
 *   run one copy per namespace it serves.
 *
 * So an operator and what it runs are two packages whenever they're in
 * different namespaces: a package's rollout, readiness and credentials
 * are all looked for in its one namespace. See "mattermost-operator"
 * and "mattermost".
 */
import CloudConfig from "../../util/CloudConfig.ts";
import { MailSecurity } from "../../util/mail.ts";
import { SecretDefinition } from "./Secrets.ts";
import type { AuthentikClient } from "./Authentik.ts";
import type { GateDefinition } from "./OAuth2Proxy.ts";
import { CLUSTER_CLIENT_ID, METEOROLOGIST_CLIENT_ID } from "./ClusterSignIn.ts";

/**
 * Something that can be installed.
 *
 * - chart: where the chart comes from. "repo" is the Helm repository
 *   URL and "name" the chart within it. Left out for an application
 *   that has no chart worth using, which is then nothing but its
 *   manifests — "before" and "after" still run in that order, with
 *   the credentials between them.
 * - version: the chart version. Left unset, Helm takes the newest one,
 *   which makes an install depend on the day it was run — worth
 *   pinning once a cluster is real.
 * - namespace: where the release goes
 * - valuesFile: the values file, as an embed:// path for one shipping
 *   with the installer or a plain path for one on this machine.
 *   Rendered as a template first, so it can refer to the
 *   configuration through ".Values".
 * - valuesSource: values built in code rather than read from a file,
 *   for a package made from the configuration rather than written
 *   down — one ExternalDNS per provider and namespace, say, where the
 *   values are the only thing that differs. Takes the place of
 *   "valuesFile".
 * - requires: packages that have to be installed before this one.
 *   Pulled in automatically when this package is enabled.
 * - manifests: manifests belonging to this package that aren't part of
 *   its chart, such as the CloudNativePG Database an application needs
 *   before it can start. Those in "before" are applied ahead of the
 *   chart and those in "after" once it's installed. Rendered as
 *   templates, like everything else in k8s/.
 * - secrets: credentials the package's manifests refer to but which
 *   can't be written down in them. Generated and created between the
 *   chart and the "after" manifests, so a manifest naming one finds it
 *   already there. Created once and then left alone, so re-running an
 *   install doesn't change the password half the cluster is using.
 * - after: packages that, when they're being installed too, have to
 *   go first — without being pulled in when they aren't. For a
 *   dependency on something that may have been installed some other
 *   way: Authentik comes from a plugin, or by hand, and an
 *   application that signs in through it can't require a package the
 *   catalogue may never have heard of.
 * - rollout: the workloads that have to come up before the package
 *   counts as installed, as "deployment/name" or "statefulset/name".
 *   A chart is checked through Helm; this is how a package without
 *   one is.
 * - ready: what the package asks an operator for that isn't a
 *   workload — a SeaweedFS cluster, a bucket, the keys to it — as
 *   "resource/name", with the group spelled out so the name can't
 *   be mistaken for another project's. Waited for until the operator
 *   marks it Ready, ahead of the rollout, since the workloads are
 *   what use it.
 * - serverSideApply: apply its manifests server-side. For vendored
 *   operator manifests whose CRDs are too large for client-side
 *   apply's annotation.
 * - values: the configuration values its templates can't do without,
 *   as paths under "values". A template renders a missing value as
 *   nothing at all, which for a hostname is a route that matches no
 *   request and a certificate for no name — so preflight looks for
 *   these before anything is installed.
 * - authentik: the single sign on client the package signs in with.
 *   "blueprint" is an Authentik blueprint describing the provider and
 *   the application, and "secret" the credentials it's given — see
 *   Authentik.ts.
 * - mail: whether it sends email. If the configuration has a mail
 *   server, its credentials are put in the package's namespace, as
 *   the Secret "cc-smtp", before its manifests are applied — see
 *   Mail.ts. Its templates read the rest from ".Values.mail".
 * - mailSecurity: the kinds of connection it can make to a mail
 *   server, when it can't make them all. Preflight says so when its
 *   namespace's server wants one it can't.
 * - gate: an oauth2-proxy in front of the package, for something with
 *   no sign in of its own — see OAuth2Proxy.ts. Its Deployment, its
 *   credentials and its client in Authentik are all made from this;
 *   the package's own route has to point at it.
 * - app: what people use it as, for a package with something to sign
 *   in to. Written into the package's record (see PackageRecord.ts),
 *   which is how Meteorologist lists the office applications and
 *   shows an administrator the way in.
 * - dashboards: whether its chart puts a Grafana dashboard in the
 *   package's own namespace, where Grafana can't see it unless it's
 *   let in. Grafana reads ConfigMaps in the namespaces of the
 *   packages that say so and in no others — see
 *   getDashboardNamespaces.
 */
export interface PackageDefinition {
  name: string;
  description: string;
  chart?: { repo: string; name: string };
  version?: string;
  namespace: string;
  releaseName?: string;
  valuesFile?: string;
  valuesSource?: (config: CloudConfig, context: any) => string;
  requires?: string[];
  after?: string[];
  manifests?: { before?: string[]; after?: string[] };
  secrets?: SecretDefinition[];
  rollout?: string[];
  ready?: string[];
  serverSideApply?: boolean;
  values?: string[];
  authentik?: AuthentikClient;
  mail?: boolean;
  mailSecurity?: MailSecurity[];
  gate?: GateDefinition;
  app?: PackageApp;
  forge?: PackageForge;
  dashboards?: boolean;

  // Which plugin contributed this, when one did
  plugin?: string;
}

/**
 * How people sign in to an application.
 */
export enum SignIn {
  // Through Authentik, with the application's own client
  Authentik = "authentik",
  // Through the oauth2-proxy gate in front of it
  Gate = "gate",
  // With an account of its own, unrelated to Authentik
  Own = "own",
}

/**
 * What an application is to the people using it.
 *
 * - title: its name, as people know it
 * - url: the value holding its hostname, as a path under "values"
 * - signIn: how people get in
 * - admin: the way in for an administrator. Either a credential the
 *   install made, as a Secret in the package's namespace — "key"
 *   defaulting to "password", and "login" the value that's the
 *   account's name, when it has one — or, for an application whose
 *   administrator nobody made, how to become one.
 * - note: anything else an administrator should know
 */
export interface PackageApp {
  title: string;
  url: string;
  signIn: SignIn;
  admin?: { secret: string; key?: string; login?: string } | { how: string };
  note?: string;
}

/**
 * A source forge a package runs. Its record says where it is and who
 * administers it, so Cirrus can give each namespace an organization,
 * a bot and a token on it, and Meteorologist can offer it, without
 * anyone pasting a token (see "forge" in PackageRecord.ts).
 */
export interface PackageForge {
  kind: "forgejo";
  // The value its public hostname is in, which is also where its
  // container registry is
  url: string;
  // Its Service in the package's namespace, and the port on it
  service: string;
  port: number;
  // The administrator Cirrus acts as: the Secret with the password,
  // in the package's namespace, and the username to go with it
  admin: { secret: string; key?: string; username: string };
}

/**
 * What a configuration says about a package.
 *
 * "true" is shorthand for enabling it with everything else left as it
 * comes. The other fields override the catalogue, and a package the
 * catalogue has never heard of can be described entirely here.
 */
export interface PackageSelection {
  enabled?: boolean;
  version?: string;
  namespace?: string;
  releaseName?: string;

  // Relative to the working directory, unlike the catalogue's, which
  // is relative to the repository
  valuesFile?: string;

  // For a package that isn't in the catalogue
  repo?: string;
  chart?: string;
  description?: string;
  requires?: string[];
}

// Where what runs the cluster goes: the cluster Gateway, and the
// operators that don't ask for a namespace of their own
export const CLUSTER_NAMESPACE = "community-cloud";

// Where the applications go
export const APPS_NAMESPACE = "cc-office";

// What says a namespace is one of the cluster's own, and what says one
// is closed to the others on the network. Cirrus reads both
// (operators/cirrus/src/isolation.rs): a namespace labelled as the
// platform's is never closed, and nothing is left for it to guess from
// a namespace's name.
export const PLATFORM_LABEL = "community-cloud.technology/platform";
export const ISOLATION_LABEL = "network.community-cloud.technology/isolation";

/**
 * The namespaces the platform itself is installed into, each labelled
 * as its own when a package goes into it.
 *
 * Every one but cc-office: the applications' namespace is a tenant
 * like any other, and is closed. The label is put on by a command
 * rather than left to each namespace's manifest because half of these
 * are made by a chart or by another project's manifests, which don't
 * carry it.
 */
export const PLATFORM_NAMESPACES = [
  CLUSTER_NAMESPACE,
  "cert-manager",
  "cnpg-system",
  "external-dns",
  "nvidia-device-plugin",
  "rabbitmq-system",
  "seaweedfs",
  "tailscale",
  "topolvm-system",
];

/**
 * The packages Community Cloud knows how to install.
 *
 * A starting point rather than a closed list: anything here can be
 * overridden from a configuration, and anything missing can be added
 * there without touching this file.
 *
 * Versions are mostly unset on purpose. Pinning one here would be
 * guessing on behalf of every cluster, and an unpinned chart is at
 * least honest about tracking the newest release.
 */
const builtInPackages: PackageDefinition[] = [
  {
    name: "cert-manager",
    description: "Issues and renews TLS certificates",
    chart: { repo: "https://charts.jetstack.io", name: "cert-manager" },
    // 1.21 or later. The values file configures Gateway API support
    // under "config.gatewayAPI", and that nested shape only exists
    // from 1.21 — 1.20 and earlier take a flat "enableGatewayAPI" and
    // reject the nested one outright, failing to parse their own
    // configuration and crashlooping with "unknown field gatewayAPI".
    version: "v1.21.2",
    namespace: "cert-manager",
    valuesFile: "embed://certs/CertManager.values.yaml",

    // The issuer every application's certificate comes from. Its
    // resource type arrives with the chart.
    manifests: {
      after: ["embed://certs/ClusterIssuer.yaml"],
    },

    // Let's Encrypt's account is in the admin's name
    values: ["adminEmail"],
  },
  {
    name: "cloudnative-pg",
    description: "The Postgres operator every database in the cluster runs on",
    chart: { repo: "https://cloudnative-pg.github.io/charts", name: "cloudnative-pg" },
    // Pinned. Upgrading the operator restarts every Postgres it runs,
    // so it should be an upgrade somebody chose. 0.29 is operator 1.30,
    // the first with the DatabaseRole that Office.roles.yaml uses.
    version: "0.29.1",
    namespace: "cnpg-system",
    valuesFile: "embed://database/Postgres/CloudNativePG.values.yaml",

    // The chart's own, switched on in its values
    dashboards: true,

    // The shared cluster asks for "cc-local-ssd-fast", so the storage
    // has to be there first or its volume waits forever
    requires: ["topolvm"],

    // The namespace and the shared Postgres cluster every application
    // connects to. They belong here rather than in each application's
    // list: three of them need "cc-postgres", and it should be made
    // once, by whatever put the operator there.
    manifests: {
      // The namespace is ahead of the chart because nothing about it
      // needs the chart, and the credentials below have to go
      // somewhere before the roles that use them are applied
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/office/Office.database.yaml",

        // After the cluster, since a role belongs to one
        "embed://apps/office/Office.roles.yaml",

        // Who can reach it
        "embed://networking/policies/Postgres.policy.yaml",
      ],
    },

    // What the roles in Office.roles.yaml authenticate with. One per
    // role, named as that role's manifest says to look for it.
    //
    // The username isn't generated for these. CloudNativePG compares
    // the username in the Secret against the role's own name and
    // refuses the role if they differ, so it has to be the Postgres
    // name — "twenty_crm" and not "twenty-crm", underscores and all.
    // Only the password is invented.
    //
    // The label is what makes changing one of these afterwards work.
    // The part of CloudNativePG that talks to Postgres deliberately
    // can't read Secrets — that would mean reading every Secret in
    // the namespace — so the operator watches them on its behalf and
    // pokes the role when one changes. It only watches the ones
    // carrying "cnpg.io/reload". Without it the first password is
    // applied, because the role is being retried until its Secret
    // turns up, and no later one ever is: the role is settled, and
    // nothing tells it otherwise.
    secrets: [
      {
        name: "twenty-crm",
        description: "the Twenty CRM database role",
        namespace: "cc-office",
        username: "twenty_crm",
        labels: { "cnpg.io/reload": "true" },
      },
      {
        name: "mattermost",
        description: "the Mattermost database role",
        namespace: "cc-office",
        username: "mattermost",
        labels: { "cnpg.io/reload": "true" },
      },
      {
        name: "authentik-db",
        description: "the Authentik database role",
        namespace: "cc-office",
        username: "authentik",
        labels: { "cnpg.io/reload": "true" },
      },
    ],
  },
  {
    name: "authentik",
    description: "Single sign on, for the applications and for the cluster itself",
    chart: { repo: "https://charts.goauthentik.io", name: "authentik" },
    // Pinned. Authentik migrates its database on start and has no way
    // back, so an upgrade should be one somebody chose. It also only
    // upgrades one release line at a time: k8s/apps/README.md,
    // "Upgrading Authentik", has what a cluster on an older line does.
    version: "2026.11.1",
    namespace: "cc-office",
    valuesFile: "embed://apps/authentik/Authentik.values.yaml",

    // Its database is in cc-postgres, with the role CloudNativePG's
    // package makes, and its files in a bucket in SeaweedFS
    requires: ["cloudnative-pg", "seaweedfs"],

    manifests: {
      // What the chart's pods read as they start: the namespace, for
      // the label the cluster Gateway looks for, the database, and the
      // bucket, whose keys the SeaweedFS operator writes into the
      // Secret "authentik-s3"
      before: [
        "embed://apps/office/Office.namespace.yaml",
        "embed://apps/authentik/Authentik.database.yaml",
        "embed://apps/authentik/Authentik.storage.yaml",
        // The typefaces the server's pods mount, so there before them
        "embed://apps/authentik/Authentik.config.yaml",
      ],

      after: ["embed://apps/authentik/Authentik.network.yaml"],
    },

    ready: ["buckets.seaweed.seaweedfs.com/authentik", "s3credentials.seaweed.seaweedfs.com/authentik"],
    mail: true,

    // The secret key signs its sessions, and replacing it signs
    // everybody out, so it's the configuration's to keep rather than
    // made afresh
    values: ["domain.auth", "domain.storage", "authentik.secretKey"],

    app: {
      title: "Authentik",
      url: "domain.auth",
      signIn: SignIn.Own,
      admin: {
        how: "The administrator, akadmin, is given a password on Authentik's initial setup page, /if/flow/initial-setup/, the first time it's opened. Anyone in the authentik Admins group administers it too.",
      },
    },
  },
  {
    name: "documenso",
    description: "Document signing, signed into through Authentik",
    namespace: "cc-office",

    // Its database is in cc-postgres, and so are the documents:
    // Documenso keeps uploads in the database by default, which needs
    // no volume and no bucket, and means cc-postgres's backups are
    // its backups
    requires: ["cloudnative-pg"],
    after: ["authentik"],

    // No chart from the project; the image is one process
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for. A cluster whose CloudNativePG went in before that label
      // was added has a cc-office without it, and a ListenerSet there
      // is refused. Applying it is otherwise a no-op.
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/documenso/Documenso.database.yaml",
        "embed://apps/documenso/Documenso.config.yaml",
        "embed://apps/documenso/Documenso.yaml",
        "embed://apps/documenso/Documenso.network.yaml",
      ],
    },

    secrets: [
      // Its role in cc-postgres. Declared here rather than with the
      // roles in Office.roles.yaml, unlike the applications that came
      // before it, because this can be installed on its own into a
      // cluster whose CloudNativePG went in long ago — and that
      // install has to bring its own role, or Documenso has nothing to
      // connect as. The username and label are as Office.roles.yaml
      // explains.
      {
        name: "documenso-db",
        description: "the Documenso database role",
        username: "documenso",
        labels: { "cnpg.io/reload": "true" },
      },

      // Documenso wants each of these to be at least 32 characters.
      // The two encryption keys protect what it stores — losing them
      // loses that — which is the other reason they're made once.
      {
        name: "documenso-session",
        description: "the key Documenso signs sessions with",
        keyBytes: 32,
      },
      {
        name: "documenso-encryption",
        description: "the key Documenso encrypts what it stores with",
        keyBytes: 32,
      },
      {
        name: "documenso-encryption-secondary",
        description: "Documenso's second encryption key, for rotating the first",
        keyBytes: 32,
      },
      {
        name: "documenso-oidc",
        description: "the client Documenso signs in to Authentik as",
      },

      // What it signs completed documents with. Self-signed, so a PDF
      // reader shows the signature as valid but not from anyone it
      // already trusts; a certificate from a trusted authority can be
      // put in this Secret in its place, keeping the same two keys.
      {
        name: "documenso-signing",
        description: "the certificate Documenso signs completed documents with",
        certificate: { commonName: "Community Cloud Documenso", days: 3650 },
      },
    ],

    rollout: ["deployment/documenso"],
    mail: true,
    values: ["domain.signing", "domain.auth", "domain.main"],

    app: {
      title: "Documenso",
      url: "domain.signing",
      signIn: SignIn.Authentik,
      admin: {
        how: "Everyone gets an account the first time they sign in through Authentik. Its admin pages are for accounts given Documenso's admin role, which is set in its database.",
      },
    },

    authentik: {
      blueprint: "embed://apps/documenso/Documenso.blueprint.yaml",
      secret: "documenso-oidc",
      slug: "documenso",
    },
  },
  {
    name: "rabbitmq-operator",
    description: "The RabbitMQ operators, and the one RabbitMQ the applications in cc-office share",
    namespace: "rabbitmq-system",

    // Its webhooks' certificates come from cert-manager, and the shared
    // cluster's queues are on "cc-local-ssd-fast"
    requires: ["cert-manager", "topolvm"],

    // No chart: the RabbitMQ team publishes the operators as plain
    // manifests, vendored here at pinned versions, with one addition
    // each that their headers describe
    manifests: {
      // cc-office, for the shared cluster, which goes in it
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://mq/RabbitMQ/RabbitMQ.cluster-operator.yaml",
        "embed://mq/RabbitMQ/RabbitMQ.topology-operator.yaml",

        // Once the operator's webhook answers, which the retries in
        // applying a manifest wait out
        "embed://apps/office/RabbitmqCluster.yaml",
        "embed://networking/policies/RabbitMQ.policy.yaml",
      ],
    },
    serverSideApply: true,

    // The operators. The cluster they run is in cc-office, and the
    // applications that use it wait for it, as they do for the Redis.
    rollout: ["deployment/rabbitmq-cluster-operator", "deployment/messaging-topology-operator"],
  },
  {
    name: "redis-operator",
    description: "The Redis operator, and the one Redis the applications in cc-office share",
    chart: { repo: "https://ot-container-kit.github.io/helm-charts/", name: "redis-operator" },
    // Pinned, so installing an application that needs Redis doesn't
    // also upgrade the operator under every Redis in the cluster
    version: "0.24.0",
    namespace: CLUSTER_NAMESPACE,
    valuesFile: "embed://database/Redis/RedisOperator.values.yaml",

    // The Redis asks for "cc-local-ssd-fast", as the databases do
    requires: ["topolvm"],

    manifests: {
      // The operator runs the cluster, so it's in community-cloud; the
      // Redis is in cc-office, with the applications using it, and its
      // password has to have somewhere to go before it does
      before: ["embed://apps/office/Office.namespace.yaml"],
      after: ["embed://apps/office/RedisStandalone.yaml", "embed://networking/policies/Redis.policy.yaml"],
    },

    // Every application in cc-office reaches the one Redis, and so
    // does anything else that gets into the namespace. A password
    // keeps that to the ones handed it.
    secrets: [
      {
        name: "cc-redis",
        description: "the password for the Redis in cc-office",
        namespace: "cc-office",
      },
    ],
  },
  {
    name: "mariadb-operator-crds",
    description: "The MariaDB operator's resource types",
    chart: { repo: "https://helm.mariadb.com/mariadb-operator", name: "mariadb-operator-crds" },
    // Pinned with the operator, which has to match it
    version: "26.10.2",
    namespace: CLUSTER_NAMESPACE,

    // A chart of their own, as the project publishes them, rather than
    // the operator's chart installing them. Its chart can, but says
    // not to: removing the operator would then remove every MariaDB
    // with it. These go only when this release does — and with them
    // every MariaDB in the cluster, so this is a package nothing should
    // ever uninstall.
  },
  {
    name: "mariadb-operator",
    description: "The MariaDB operator, and the one MariaDB the applications in cc-office that need MySQL share",
    chart: { repo: "https://helm.mariadb.com/mariadb-operator", name: "mariadb-operator" },
    // Pinned, so installing an application that needs MariaDB doesn't
    // also upgrade the operator under the database it's about to use
    version: "26.10.2",
    namespace: CLUSTER_NAMESPACE,
    valuesFile: "embed://database/MariaDB/MariaDBOperator.values.yaml",

    // Community Cloud's databases are Postgres, through CloudNativePG.
    // This is for the applications that only speak MySQL — ProjectSend
    // — so that they get a database the way the others do, from an
    // operator and a resource each, rather than every one bringing a
    // MySQL of its own. The MariaDB is on "cc-local-ssd-fast", as
    // cc-postgres is.
    requires: ["mariadb-operator-crds", "topolvm"],

    manifests: {
      // The operator runs the cluster, so it's in community-cloud; the
      // MariaDB is in cc-office, with the applications using it, as the
      // Redis is, and its root password has to have somewhere to go
      // first
      before: ["embed://apps/office/Office.namespace.yaml"],
      after: ["embed://apps/office/MariaDB.yaml", "embed://networking/policies/MariaDB.policy.yaml"],
    },

    // The root password. Only the operator connects as root, to make
    // the databases and users the applications ask for; each of those
    // has its own password, from its own package.
    secrets: [
      {
        name: "cc-mariadb",
        description: "the root password for the MariaDB in cc-office",
        namespace: "cc-office",
      },
    ],
  },
  {
    name: "clickhouse-operator",
    description: "The ClickHouse operator, and the one ClickHouse the applications in cc-office that need it share",
    chart: { repo: "https://helm.altinity.com", name: "altinity-clickhouse-operator" },
    // Pinned, for the reason the MariaDB operator is
    version: "0.28.0",
    namespace: CLUSTER_NAMESPACE,
    valuesFile: "embed://database/ClickHouse/ClickHouseOperator.values.yaml",

    // For applications that count large numbers of events, which is
    // what ClickHouse is for and Postgres isn't. Altinity's operator
    // rather than ClickHouse's own, which is still at 0.0.x. Its
    // resource types come with the chart, which leaves them behind when
    // it's removed. The ClickHouse is on "cc-local-ssd-fast", as
    // cc-postgres is.
    requires: ["topolvm"],

    manifests: {
      // The operator runs the cluster, so it's in community-cloud; the
      // ClickHouse is in cc-office, with the applications using it
      before: ["embed://apps/office/Office.namespace.yaml"],
      after: [
        "embed://apps/office/ClickHouse.yaml",
        "embed://apps/office/ClickHouse.provision.yaml",
        "embed://networking/policies/ClickHouse.policy.yaml",
      ],
    },

    secrets: [
      // Who the operator connects as, to look after ClickHouse and read
      // its metrics. The name is the one the chart has the operator
      // look for, and it adds the user to ClickHouse itself.
      {
        name: "clickhouse-operator",
        description: "the user the ClickHouse operator connects as",
        username: "clickhouse_operator",
      },

      // Who makes the applications' databases and users; see
      // ClickHouse.provision.yaml. Each of those has its own password,
      // from its own package.
      {
        name: "cc-clickhouse",
        description: "the administrator of the ClickHouse in cc-office",
        namespace: "cc-office",
        username: "admin",
      },
    ],
  },
  {
    name: "swetrix",
    description: "Web analytics without cookies, signed into through Authentik",
    namespace: "cc-office",

    // Everything it keeps is in the shared ClickHouse, with its cache
    // and queues in the shared Redis
    requires: ["clickhouse-operator", "redis-operator"],
    after: ["authentik"],

    // No chart: the project publishes a compose file and nothing else
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/swetrix/Swetrix.config.yaml",
        "embed://apps/swetrix/Swetrix.yaml",
        "embed://apps/swetrix/Swetrix.network.yaml",
      ],
    },

    secrets: [
      // Its user in cc-clickhouse, made with this password as Swetrix
      // starts. The name is the database's too.
      {
        name: "swetrix-db",
        description: "the Swetrix database user",
        username: "swetrix",
      },

      // What it signs sessions with, and encrypts the keys to other
      // services it's given with. Losing it loses those.
      {
        name: "swetrix-secret-key",
        description: "the key Swetrix signs sessions and encrypts credentials with",
        keyBytes: 32,
      },
      {
        name: "swetrix-oidc",
        description: "the client Swetrix signs in to Authentik as",
      },
    ],

    // The API ahead of ClickHouse: the operator makes the StatefulSet a
    // little after it's asked, and waiting on one that isn't there yet
    // fails. The API doesn't start until ClickHouse answers, so by the
    // time it's up the other exists.
    rollout: [
      "statefulset/redis",
      "deployment/swetrix-api",
      "statefulset/chi-cc-clickhouse-main-0-0",
      "deployment/swetrix",
    ],

    values: ["domain.analytics", "domain.auth"],

    app: {
      title: "Swetrix",
      url: "domain.analytics",
      signIn: SignIn.Authentik,
      admin: {
        how: "Everyone gets an account the first time they sign in through Authentik. There's no administrator: whoever adds a site owns it, and shares it with others who have signed in from its settings.",
      },
    },

    authentik: {
      blueprint: "embed://apps/swetrix/Swetrix.blueprint.yaml",
      secret: "swetrix-oidc",
      slug: "swetrix",
    },
  },
  {
    name: "projectsend",
    description: "File sharing with clients, signed into through Authentik",
    namespace: "cc-office",

    // ProjectSend only runs on MySQL, so its database is in the shared
    // MariaDB rather than cc-postgres. Its sessions, cache and queue
    // are in the shared Redis.
    //
    // Its files are on a volume or in a bucket, as the configuration
    // chooses (see util/projectsend.ts). Only one of those needs
    // SeaweedFS, so it's ordered after it rather than requiring it,
    // and preflight says so when the bucket is chosen without it.
    requires: ["mariadb-operator", "redis-operator", "topolvm"],
    after: ["authentik", "seaweedfs"],

    // No chart from the project; the image is the whole application
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/projectsend/ProjectSend.database.yaml",
        "embed://apps/projectsend/ProjectSend.storage.yaml",
        "embed://apps/projectsend/ProjectSend.config.yaml",
        "embed://apps/projectsend/ProjectSend.provision.yaml",
        "embed://apps/projectsend/ProjectSend.yaml",
        "embed://apps/projectsend/ProjectSend.network.yaml",
      ],
    },

    secrets: [
      // Its user in cc-mariadb, which the operator makes with this
      // password. The name is the MariaDB user's.
      {
        name: "projectsend-db",
        description: "the ProjectSend database user",
        username: "projectsend",
      },

      // Laravel's application key. It encrypts the passwords and keys
      // ProjectSend keeps in its database — the sign in client's
      // secret, the bucket's — so losing it loses them. Laravel wants
      // exactly 32 characters.
      {
        name: "projectsend-app-key",
        description: "the key ProjectSend encrypts what it stores with",
        keyBytes: 16,
      },

      // The first administrator, made on first start with the
      // cluster's admin address. Signing in through Authentik with the
      // same address, once verified, is the same account.
      {
        name: "projectsend-admin",
        description: "the first ProjectSend administrator's password",
      },
      {
        name: "projectsend-oidc",
        description: "the client ProjectSend signs in to Authentik as",
      },
    ],

    // The MariaDB, and ProjectSend's database, user and grant in it,
    // as the operator reports them. Not the MariaDB's StatefulSet: the
    // operator restarts its pods itself, so the StatefulSet is OnDelete,
    // and "rollout status" refuses to wait on one of those.
    ready: [
      "mariadbs.k8s.mariadb.com/cc-mariadb",
      "databases.k8s.mariadb.com/projectsend",
      "users.k8s.mariadb.com/projectsend",
      "grants.k8s.mariadb.com/projectsend",
    ],

    // The Redis first: its operator makes it, so nothing about
    // installing the operator waited for it. A bucket, when there is
    // one, isn't waited for here, since whether there is one is the
    // configuration's to say; ProjectSend's pod can't start without the
    // keys to it, so the rollout waits for them instead.
    rollout: ["statefulset/redis", "deployment/projectsend"],
    mail: true,
    values: ["domain.files", "domain.auth", "adminEmail"],

    app: {
      title: "ProjectSend",
      url: "domain.files",
      signIn: SignIn.Authentik,
      admin: { secret: "projectsend-admin", login: "adminEmail" },
      note: "The administrator can also sign in through Authentik, with an Authentik account that has the same address.",
    },

    authentik: {
      blueprint: "embed://apps/projectsend/ProjectSend.blueprint.yaml",
      secret: "projectsend-oidc",
      slug: "projectsend",
    },
  },
  {
    name: "lago",
    description: "Billing: plans, subscriptions, usage and invoices",
    namespace: "cc-office",

    // Its database is in cc-postgres, its queues in the shared Redis,
    // and its files in a bucket in SeaweedFS
    requires: ["cloudnative-pg", "redis-operator", "seaweedfs"],

    // No chart: the manifests that put it on the cluster's Postgres,
    // Redis and SeaweedFS are ours
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/lago/Lago.database.yaml",
        "embed://apps/lago/Lago.bucket.yaml",
        "embed://apps/lago/Lago.config.yaml",
        "embed://apps/lago/Lago.pdf.yaml",
        "embed://apps/lago/Lago.yaml",
        "embed://apps/lago/Lago.front.yaml",
        "embed://apps/lago/Lago.network.yaml",
      ],
    },

    secrets: [
      // Its role in cc-postgres, brought with it as Documenso's is
      {
        name: "lago-db",
        description: "the Lago database role",
        username: "lago",
        labels: { "cnpg.io/reload": "true" },
      },

      // Rails signs cookies with the first, and Active Record encrypts
      // stored credentials — payment providers' keys among them — with
      // the other three. Losing those loses what they encrypted, which
      // is the other reason they're made once.
      {
        name: "lago-secret-key-base",
        description: "the key Lago signs cookies with",
        keyBytes: 64,
      },
      {
        name: "lago-encryption-primary",
        description: "the key Lago encrypts what it stores with",
        keyBytes: 32,
      },
      {
        name: "lago-encryption-deterministic",
        description: "the key Lago encrypts what it searches by with",
        keyBytes: 32,
      },
      {
        name: "lago-encryption-salt",
        description: "the salt Lago derives its encryption keys with",
        keyBytes: 32,
      },

      // What it signs sessions with. Replacing it signs everybody out.
      {
        name: "lago-rsa",
        description: "the key Lago signs sessions with",
        privateKey: { bits: 2048 },
      },

      // The first account, made on first start, with the cluster's
      // admin address
      {
        name: "lago-admin",
        description: "the first Lago account's password",
      },
    ],

    // The Redis first: the operator makes it, so nothing about
    // installing the operator waited for it
    rollout: [
      "statefulset/redis",
      "deployment/lago-pdf",
      "deployment/lago",
      "deployment/lago-worker",
      "deployment/lago-clock",
      "deployment/lago-front",
    ],

    // Its bucket, and the keys to it the API and worker are given.
    // With the group spelled out, since "bucket" alone is a name more
    // than one project's resources answer to.
    ready: ["buckets.seaweed.seaweedfs.com/lago", "s3credentials.seaweed.seaweedfs.com/lago"],
    mail: true,

    // Rails is only given STARTTLS, and has no way to be told to
    // start with TLS. With a server that expects it, mail would hang.
    mailSecurity: [MailSecurity.StartTls, MailSecurity.None],

    values: ["domain.billing", "domain.billingApi", "domain.main", "adminEmail"],

    app: {
      title: "Lago",
      url: "domain.billing",
      signIn: SignIn.Own,
      admin: { secret: "lago-admin", login: "adminEmail" },
    },
  },
  {
    name: "twenty",
    description: "A CRM",
    namespace: "cc-office",

    // Its database is in cc-postgres, with the role CloudNativePG's
    // package makes, its queues in the shared Redis, and its files in
    // a bucket in SeaweedFS
    requires: ["cloudnative-pg", "redis-operator", "seaweedfs"],

    // No chart: the project's runs its own database and Redis
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/twenty/Twenty.database.yaml",
        "embed://apps/twenty/Twenty.storage.yaml",
        "embed://apps/twenty/Twenty.config.yaml",
        "embed://apps/twenty/Twenty.yaml",
        "embed://apps/twenty/Twenty.network.yaml",
      ],
    },

    secrets: [
      // What it signs tokens with. Replacing it signs everybody out.
      {
        name: "twenty-crm-app-secret",
        description: "the key Twenty signs sessions with",
        keyBytes: 32,
      },

      // What it encrypts stored credentials with. Losing it loses
      // those, which is why it's apart from the one above. A cluster
      // moving from an older key can add it as
      // twenty-crm-fallback-encryption-key, which Twenty reads when
      // this one doesn't fit; see Twenty.yaml.
      {
        name: "twenty-crm-encryption-key",
        description: "the key Twenty encrypts stored credentials with",
        keyBytes: 32,
      },
    ],

    // The Redis first, as for Lago, then its bucket, then its own
    ready: ["buckets.seaweed.seaweedfs.com/twenty-crm", "s3credentials.seaweed.seaweedfs.com/twenty-crm"],
    rollout: ["statefulset/redis", "deployment/twenty-crm", "deployment/twenty-crm-worker"],

    // Twenty starts with TLS only on port 465, and upgrades with
    // STARTTLS anywhere else, so every kind of server works on its
    // usual port
    mail: true,

    values: ["domain.crm"],

    app: {
      title: "Twenty",
      url: "domain.crm",
      signIn: SignIn.Own,
      admin: {
        how: "The first person to sign up makes the workspace, and administers it. They invite everyone else from its settings.",
      },
    },
  },
  {
    name: "methods",
    description: "Projects and work items, for people and their bots, signed into through Authentik",
    namespace: "cc-office",

    // Its database is in cc-postgres, and its files in a bucket in
    // SeaweedFS. Nothing else: one process, with no queue or cache.
    requires: ["cloudnative-pg", "seaweedfs"],
    after: ["authentik"],

    // No chart; the image is the whole application
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/methods/Methods.database.yaml",
        "embed://apps/methods/Methods.storage.yaml",
        "embed://apps/methods/Methods.config.yaml",
        "embed://apps/methods/Methods.yaml",
        "embed://apps/methods/Methods.network.yaml",
      ],
    },

    secrets: [
      // Its role in cc-postgres, brought with it as Documenso's is
      {
        name: "methods-db",
        description: "the Methods database role",
        username: "methods",
        labels: { "cnpg.io/reload": "true" },
      },
      {
        name: "methods-oidc",
        description: "the client Methods signs in to Authentik as",
      },
    ],

    // Its bucket, then its own
    ready: ["buckets.seaweed.seaweedfs.com/methods", "s3credentials.seaweed.seaweedfs.com/methods"],
    rollout: ["deployment/methods"],

    values: ["domain.methods", "domain.auth"],

    app: {
      title: "Methods",
      url: "domain.methods",
      signIn: SignIn.Authentik,
      admin: {
        how: "Everyone gets an account the first time they sign in through Authentik. Whoever makes a workspace owns it, and adds the others from its settings.",
      },
      note: "Bots connect to /mcp with access tokens made under Settings → Bots & MCP.",
    },

    authentik: {
      blueprint: "embed://apps/methods/Methods.blueprint.yaml",
      secret: "methods-oidc",
      slug: "methods",
    },
  },
  {
    name: "forgejo",
    description: "Source control: git repositories, with issues, pull requests and package registries, signed into through Authentik",
    namespace: "cc-office",

    // Its database is in cc-postgres, its repositories on a volume, and
    // the rest of its files in a bucket in SeaweedFS. No queue or cache:
    // one process keeps those on its volume.
    requires: ["cloudnative-pg", "seaweedfs", "topolvm"],
    after: ["authentik"],

    // No chart. Forgejo's is only published to an OCI registry, which
    // the Helm commands here don't add repositories from, and comes
    // with a Postgres and a Valkey of its own to turn off.
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/forgejo/Forgejo.database.yaml",
        "embed://apps/forgejo/Forgejo.storage.yaml",
        "embed://apps/forgejo/Forgejo.config.yaml",
        "embed://apps/forgejo/Forgejo.provision.yaml",
        "embed://apps/forgejo/Forgejo.yaml",
        "embed://apps/forgejo/Forgejo.network.yaml",
        "embed://networking/policies/Forgejo.policy.yaml",
      ],
    },

    secrets: [
      // Its role in cc-postgres, brought with it as Documenso's is
      {
        name: "forgejo-db",
        description: "the Forgejo database role",
        username: "forgejo",
        labels: { "cnpg.io/reload": "true" },
      },

      // What it encrypts the secrets it keeps in its database with —
      // two factor keys, the sign in client's secret, mirrors'
      // credentials. Losing it loses those. The keys it signs tokens
      // with it makes itself, on its volume; see Forgejo.config.yaml.
      {
        name: "forgejo-secret-key",
        description: "the key Forgejo encrypts what it stores with",
        keyBytes: 32,
      },

      // The first administrator, made by the install with the
      // cluster's admin address; see Forgejo.provision.yaml
      {
        name: "forgejo-admin",
        description: "Forgejo's first administrator's password",
      },
      {
        name: "forgejo-oidc",
        description: "the client Forgejo signs in to Authentik as",
      },
    ],

    // Its bucket, then its own
    ready: ["buckets.seaweed.seaweedfs.com/forgejo", "s3credentials.seaweed.seaweedfs.com/forgejo"],
    rollout: ["deployment/forgejo"],

    // Forgejo starts TLS with the connection, upgrades it, or neither,
    // as it's told, so every kind of server works
    mail: true,

    values: ["domain.git", "domain.auth", "adminEmail"],

    app: {
      title: "Forgejo",
      url: "domain.git",
      signIn: SignIn.Authentik,
      admin: { secret: "forgejo-admin", login: "adminEmail" },
      note: "Members of the app-forgejo group in Authentik get an account the first time they sign in through it. Git goes over HTTPS, with an access token from Settings → Applications as the password, or over SSH on port 1337 with a key added in Settings → SSH Keys.",
    },

    // Cirrus finds it from this, and makes an organization per
    // namespace on it, as forgejo-admin
    forge: {
      kind: "forgejo",
      url: "domain.git",
      service: "forgejo",
      port: 3000,
      admin: { secret: "forgejo-admin", username: "forgejo-admin" },
    },

    authentik: {
      blueprint: "embed://apps/forgejo/Forgejo.blueprint.yaml",
      secret: "forgejo-oidc",
      slug: "forgejo",
    },
  },
  {
    name: "mattermost-operator",
    description: "The Mattermost operator, which runs Mattermost installations in any namespace",
    chart: { repo: "https://helm.mattermost.com", name: "mattermost-operator" },
    // Pinned, so the operator and the version of Mattermost.yaml it
    // understands move together
    version: "1.0.5",
    namespace: CLUSTER_NAMESPACE,
    releaseName: "mattermost-operator",
    valuesFile: "embed://apps/mattermost/Mattermost.values.yaml",
  },
  {
    name: "mattermost",
    description: "Team chat",
    namespace: "cc-office",

    // Its database is in cc-postgres, with the role CloudNativePG's
    // package makes, and its files in a bucket in SeaweedFS. The
    // operator runs it.
    requires: ["cloudnative-pg", "seaweedfs", "mattermost-operator"],

    // No chart: the operator is a package of its own, in
    // community-cloud. The installation it runs, and what that needs,
    // are ours.
    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/mattermost/Mattermost.database.yaml",
        "embed://apps/mattermost/Mattermost.storage.yaml",
        "embed://apps/mattermost/Mattermost.yaml",
        "embed://apps/mattermost/Mattermost.network.yaml",
      ],
    },

    secrets: [
      // The operator takes a database as one whole connection string,
      // so it's built from the role's credentials rather than made up
      {
        name: "mattermost-db",
        description: "how Mattermost connects to its database",
        connectionString: { role: "mattermost", database: "mattermost", key: "DB_CONNECTION_STRING" },
      },
    ],

    // Its bucket and the keys to it, then the server the operator
    // makes from Mattermost.yaml
    ready: ["buckets.seaweed.seaweedfs.com/mattermost", "s3credentials.seaweed.seaweedfs.com/mattermost"],
    rollout: ["deployment/mattermost"],

    values: ["domain.mattermost"],

    app: {
      title: "Mattermost",
      url: "domain.mattermost",
      signIn: SignIn.Own,
      admin: {
        how: "The first account made is the system administrator. Make it before telling anyone else the address.",
      },
    },
  },
  {
    name: "picoclaw",
    description: "An AI agent with a web console, behind Authentik",
    namespace: "cc-office",

    // Its gate signs in through Authentik, which goes first when it's
    // being installed too
    after: ["authentik"],

    manifests: {
      // The namespace again, for the label the cluster Gateway looks
      // for, as for Documenso
      before: ["embed://apps/office/Office.namespace.yaml"],

      after: [
        "embed://apps/picoclaw/Picoclaw.storage.yaml",
        "embed://apps/picoclaw/Picoclaw.config.yaml",
        "embed://apps/picoclaw/Picoclaw.yaml",
        "embed://apps/picoclaw/Picoclaw.network.yaml",

        // In through its gate only, out to the internet only
        "embed://networking/policies/Picoclaw.policy.yaml",
      ],
    },

    secrets: [
      // The console asks for this once someone is through the gate.
      // Without it Picoclaw makes up a new one on every start.
      {
        name: "picoclaw-launcher",
        description: "the token Picoclaw's console asks for",
        keyBytes: 24,
      },
    ],

    // Its agents run commands, so the console is only for people
    // Authentik lets through, with nothing public in it
    gate: {
      name: "picoclaw",
      title: "Picoclaw",
      hostname: "domain.agent",
      upstream: "http://picoclaw:18800",
    },

    rollout: ["deployment/picoclaw"],
    values: ["domain.agent"],

    app: {
      title: "Picoclaw",
      url: "domain.agent",
      signIn: SignIn.Gate,
      // No account: once through the gate, the console asks for this
      admin: { secret: "picoclaw-launcher" },
    },
  },
  {
    name: "topolvm",
    description: "Node local storage, backed by LVM",
    chart: { repo: "https://topolvm.github.io/topolvm", name: "topolvm" },
    namespace: "topolvm-system",
    valuesFile: "embed://storage/TopoLVM/TopoLVM.values.yaml",
    requires: ["cert-manager"],

    // The chart installs the driver; the classes that expose it are
    // ours. Without them a PVC asking for "cc-local-ssd-fast" waits
    // for a class nothing will ever create.
    manifests: {
      after: [
        "embed://storage/StorageClass/cc-local-ssd-fast.yaml",
        "embed://storage/StorageClass/cc-local-ssd-sata.yaml",
        "embed://storage/StorageClass/cc-local-hdd.yaml",
      ],
    },
  },
  {
    name: "seaweedfs",
    description: "S3-compatible object storage, and the buckets applications keep files in",
    chart: { repo: "https://seaweedfs.github.io/seaweedfs-operator/", name: "seaweedfs-operator" },
    // Pinned, unlike most. The operator is young and its resources
    // still change between releases, and the ones this relies on —
    // buckets, and the keys to them — are among the newest.
    version: "0.1.43",
    namespace: "seaweedfs",
    valuesFile: "embed://storage/SeaweedFS/SeaweedFSOperator.values.yaml",

    // The chart's own, which it makes unless told not to and can only
    // put in its release's namespace
    dashboards: true,

    // Not "seaweedfs", which is what the SeaweedFS chart this replaced
    // was installed as. Upgrading that release to this chart would have
    // Helm delete the old cluster, its volume claim included.
    releaseName: "seaweedfs-operator",

    // Its volumes are claims on "cc-local-ssd-fast", which wait
    // forever for a class nothing has made
    requires: ["topolvm"],

    // The chart is the operator. The cluster it runs, which
    // namespaces may keep buckets in it, and the way in from outside
    // are ours.
    manifests: {
      // Ahead of the chart, which would otherwise make the namespace
      // without the label the cluster Gateway looks for
      before: ["embed://storage/SeaweedFS/SeaweedFS.namespace.yaml"],

      after: [
        "embed://storage/SeaweedFS/SeaweedFS.yaml",
        "embed://storage/SeaweedFS/SeaweedFS.network.yaml",

        // Only S3 for anyone outside its namespace
        "embed://networking/policies/SeaweedFS.policy.yaml",
      ],
    },

    ready: ["seaweeds.seaweed.seaweedfs.com/seaweed"],

    // The hostname browsers reach S3 on, for the links applications
    // sign for their buckets
    values: ["domain.storage"],
  },
  {
    name: "monitoring",
    description: "Prometheus, Alertmanager and Grafana, signed into through Authentik",
    chart: { repo: "https://prometheus-community.github.io/helm-charts", name: "kube-prometheus-stack" },
    // Pinned. Helm leaves a chart's CRDs alone on upgrade, so moving
    // this means applying the new ones first, which should be a move
    // somebody chose. See k8s/monitoring/README.md.
    version: "92.17.1",
    // A tool for running the cluster, not one of the applications on it
    namespace: CLUSTER_NAMESPACE,
    valuesFile: "embed://monitoring/Monitoring.values.yaml",

    // Its volumes are TopoLVM's. Grafana's data is on one of them
    // rather than in cc-postgres, so that a Postgres outage doesn't
    // take the graphs of it away too.
    requires: ["topolvm"],

    // The monitors below watch these, and any that are installed by
    // the same run are better up first than alerting from the start.
    // SeaweedFS and CloudNativePG have to be: Monitoring.rbac.yaml
    // puts a Role in each one's namespace, for the dashboard its
    // chart keeps there, and can't until the namespace exists.
    after: ["authentik", "cert-manager", "cloudnative-pg", "seaweedfs"],

    manifests: {
      // The namespace, which the gateway bundle makes too, for the
      // label the cluster Gateway looks for. Then what Grafana may
      // read, ahead of the chart: its own RBAC is switched off, so
      // Grafana's sidecars would otherwise start with nothing and
      // complain until this arrived.
      before: [
        "embed://networking/cilium/gateway/Gateway.namespace.yaml",
        "embed://monitoring/Monitoring.rbac.yaml",
      ],

      // After the chart, whose CRDs the monitors and rules are written
      // in
      after: [
        "embed://monitoring/Monitoring.monitors.yaml",
        "embed://monitoring/Monitoring.rules.yaml",
        "embed://monitoring/Monitoring.dashboards.yaml",
        "embed://monitoring/Monitoring.network.yaml",
      ],
    },

    secrets: [
      {
        name: "grafana-oidc",
        description: "the client Grafana signs in to Authentik as",
      },
      // For when Authentik is what's broken
      {
        name: "grafana-admin",
        description: "Grafana's own administrator",
        username: "admin",
      },
    ],

    // Alertmanager sends what it has through the namespace's server
    mail: true,

    values: ["domain.grafana", "domain.auth", "adminEmail"],

    app: {
      title: "Grafana",
      url: "domain.grafana",
      signIn: SignIn.Authentik,
      admin: { secret: "grafana-admin" },
      note: "Members of the app-grafana group in Authentik can sign in and look, and the cluster admin group are administrators. The account in the Secret is for when Authentik is down: its username is admin, and it signs in at /login?disableAutoLogin.",
    },

    authentik: {
      blueprint: "embed://monitoring/Monitoring.blueprint.yaml",
      secret: "grafana-oidc",
      slug: "grafana",
    },
  },
  {
    name: "headlamp",
    description: "A web interface for the cluster, signed into through Authentik",
    chart: { repo: "https://kubernetes-sigs.github.io/headlamp/", name: "headlamp" },
    version: "0.46.0",
    // A tool for running the cluster, not one of the applications on it
    namespace: CLUSTER_NAMESPACE,
    valuesFile: "embed://apps/headlamp/Headlamp.values.yaml",

    // It signs in through Authentik, which goes first when it's being
    // installed too. Enabling it also has K3s's API server trust
    // Authentik, which is what lets Headlamp act as whoever signed in;
    // see ClusterSignIn.ts.
    after: ["authentik"],

    manifests: {
      // The namespace, which the gateway bundle makes too, for the label
      // the cluster Gateway looks for; and the plugins, which Headlamp
      // mounts and won't start without
      before: [
        "embed://networking/cilium/gateway/Gateway.namespace.yaml",
        "embed://apps/headlamp/Headlamp.plugins.yaml",
      ],

      after: [
        "embed://apps/headlamp/Headlamp.rbac.yaml",
        "embed://apps/headlamp/Headlamp.network.yaml",
      ],
    },

    secrets: [
      // The username is the client ID, and it's fixed: the API server
      // is told it when K3s is installed. Only the secret is made up.
      {
        name: "headlamp-oidc",
        description: "the client Headlamp signs in to Authentik as",
        username: CLUSTER_CLIENT_ID,
      },
    ],

    authentik: {
      blueprint: "embed://apps/headlamp/Headlamp.blueprint.yaml",
      secret: "headlamp-oidc",
      slug: CLUSTER_CLIENT_ID,
    },

    values: ["domain.headlamp", "domain.auth"],
  },
  {
    name: "cirrus",
    description: "Cirrus, which runs WebApplications and rolls out what their forges publish",
    namespace: CLUSTER_NAMESPACE,

    // Cirrus provisions through the cluster's own services and nothing
    // else, so an application asking for a database, a bucket or a
    // queue needs them there. Its webhook endpoint's certificate is
    // cert-manager's.
    requires: ["cert-manager", "cloudnative-pg", "seaweedfs", "rabbitmq-operator"],

    // It puts organizations' people in their groups in Authentik, with
    // an account made there when there's an Authentik to make it in; see
    // CirrusAuthentik.ts. It runs without one.
    after: ["authentik"],

    // No chart: Cirrus is ours, and its manifests are the whole of it.
    // The namespace again, for the label the cluster Gateway looks for,
    // as for Headlamp; then the CRD, so the operator finds it when it
    // starts watching. The image is pinned in Cirrus.yaml, beside the
    // CRD it matches.
    manifests: {
      before: [
        "embed://networking/cilium/gateway/Gateway.namespace.yaml",
        "embed://operators/cirrus/Cirrus.crd.yaml",
        "embed://operators/cirrus/Cirrus.rbac.yaml",
      ],
      after: [
        // Before Cirrus, which may have an invitation to send as it starts
        "embed://operators/cirrus/Mailer.yaml",
        "embed://operators/cirrus/Cirrus.yaml",
        "embed://operators/cirrus/Cirrus.network.yaml",
      ],
    },

    rollout: ["deployment/cirrus-mailer", "deployment/cirrus"],

    // Its mailer sends invitations to organizations, when the
    // namespace has been given a mail server
    mail: true,

    // Where GitLab sends its webhooks, and the domain that keeps the
    // records its DnsProviders' ExternalDNS instances make apart from
    // another cluster's
    values: ["domain.cirrus", "domain.main"],
  },
  {
    name: "meteorologist",
    description: "Meteorologist, Community Cloud's web interface, signed into through Authentik",
    // Beside Headlamp: a way into the cluster, not an application on it
    namespace: CLUSTER_NAMESPACE,

    // It signs in through Authentik, and acts as whoever signed in, so
    // it needs the API server to trust its client. Enabling it adds
    // that client to the API server's settings, which the k3s and
    // cluster-sign-in bundles write; see ClusterSignIn.ts. It shows
    // and makes WebApplications, so Cirrus is what gives it anything
    // to do, but it runs without it.
    after: ["authentik", "cirrus"],

    // No chart: Meteorologist is ours. The namespace again, for the
    // label the cluster Gateway looks for, as for Headlamp. The image
    // is pinned in Meteorologist.yaml.
    manifests: {
      before: ["embed://networking/cilium/gateway/Gateway.namespace.yaml"],
      after: [
        "embed://apps/meteorologist/Meteorologist.yaml",
        "embed://apps/meteorologist/Meteorologist.network.yaml",
      ],
    },

    secrets: [
      // The username is the client ID, and it's fixed, as Headlamp's
      // is: the API server is told it. Only the secret is made up.
      {
        name: "meteorologist-oidc",
        description: "the client Meteorologist signs in to Authentik as",
        username: METEOROLOGIST_CLIENT_ID,
      },
      // What session cookies are sealed with. Made once, so a restart
      // doesn't sign everybody out.
      {
        name: "meteorologist-session",
        description: "the key Meteorologist seals its session cookies with",
        keyBytes: 32,
      },
    ],

    authentik: {
      blueprint: "embed://apps/meteorologist/Meteorologist.blueprint.yaml",
      secret: "meteorologist-oidc",
      slug: METEOROLOGIST_CLIENT_ID,
    },

    rollout: ["deployment/meteorologist"],

    values: ["domain.meteorologist", "domain.auth"],
  },
  {
    name: "tailscale-operator",
    description: "Exposes cluster services on a tailnet",
    chart: { repo: "https://pkgs.tailscale.com/helmcharts", name: "tailscale-operator" },
    namespace: "tailscale",
    valuesFile: "embed://networking/tailscale/Tailscale.values.yaml",
  },
];

/**
 * Everything that can be installed: what shipped, plus what plugins
 * added.
 */
// Said wherever a package isn't found, since the likeliest reason for
// one that's spelled right is a plugin that isn't loaded: its packages
// only exist once it is, and having the file isn't enough
export const PLUGIN_HINT =
  'If it comes from a plugin, enable the plugin under "plugins" — a plugin\'s packages only exist once it\'s loaded, and being in ~/.community-cloud/plugins isn\'t enough.';

export const packageCatalogue: PackageDefinition[] = [...builtInPackages];

/**
 * Add a package from a plugin.
 *
 * @param definition
 * @param plugin the plugin adding it
 */
export function registerPackage(definition: PackageDefinition, plugin: string) {
  const existing = getPackage(definition.name);

  if (existing !== undefined) {
    throw new Error(
      existing.plugin === undefined
        ? `The plugin "${plugin}" tried to add a package called "${definition.name}", which is one this installer ships. A plugin can add packages and can't replace them.`
        : `The plugin "${plugin}" has two packages called "${definition.name}".`,
    );
  }

  packageCatalogue.push({ ...definition, plugin });
}

/**
 * Forget every package a plugin added.
 */
export function resetPackages() {
  packageCatalogue.length = 0;
  packageCatalogue.push(...builtInPackages);
}

/**
 * Read the packages section of a configuration.
 *
 * @param config
 * @returns
 */
export function getPackageSelections(
  config: CloudConfig,
): Record<string, PackageSelection> {
  const { packages } = config.getConfig();

  if (packages === undefined || packages === null) {
    return {};
  }

  const selections: Record<string, PackageSelection> = {};
  for (const [name, selection] of Object.entries(packages)) {
    // The key this file has always carried a "description" string,
    // which isn't a package
    if (typeof selection === "string") {
      continue;
    }
    // One Community Cloud no longer has, which a configuration from
    // before still names; the schema warns about it
    if (RETIRED_PACKAGES.includes(name)) {
      continue;
    }

    selections[name] = selection === true ? { enabled: true } : (selection as PackageSelection);
  }

  return selections;
}

/**
 * Packages Community Cloud used to have, which a configuration may
 * still name: they're ignored, with a warning from the schema, rather
 * than refused as unknown. What they installed is left on the cluster.
 *
 * - plane: replaced by Methods
 */
export const RETIRED_PACKAGES: readonly string[] = ["plane"];

/**
 * Find a package in the catalogue.
 *
 * @param name
 * @returns
 */
export function getPackage(name: string): PackageDefinition | undefined {
  return packageCatalogue.find((definition) => definition.name === name);
}

/**
 * Merge what the catalogue knows with what a configuration asked for.
 *
 * @param name
 * @param selection
 * @returns
 */
export function resolvePackage(
  name: string,
  selection: PackageSelection = {},
): PackageDefinition {
  const catalogued = getPackage(name);

  if (catalogued === undefined) {
    // Not in the catalogue, so the configuration has to say everything
    if (selection.repo === undefined || selection.chart === undefined) {
      throw new Error(
        `"${name}" isn't a package Community Cloud knows about. Either use one of: ${packageCatalogue.map((entry) => entry.name).join(", ")}, or give it a "repo" and a "chart" in the configuration. ${PLUGIN_HINT}`,
      );
    }

    return {
      name,
      description: selection.description !== undefined ? selection.description : name,
      chart: { repo: selection.repo, name: selection.chart },
      version: selection.version,
      namespace: selection.namespace !== undefined ? selection.namespace : name,
      releaseName: selection.releaseName,
      valuesFile: selection.valuesFile,
      requires: selection.requires,
    };
  }

  return {
    ...catalogued,
    version: selection.version !== undefined ? selection.version : catalogued.version,
    namespace: selection.namespace !== undefined ? selection.namespace : catalogued.namespace,
    releaseName:
      selection.releaseName !== undefined ? selection.releaseName : catalogued.releaseName,
    valuesFile:
      selection.valuesFile !== undefined ? selection.valuesFile : catalogued.valuesFile,
    requires: selection.requires !== undefined ? selection.requires : catalogued.requires,
  };
}

/**
 * Whether a values file came from the configuration rather than from
 * the catalogue, which decides what a relative path is relative to:
 * the working directory for one, the repository for the other.
 *
 * @param selection
 * @returns
 */
export function valuesFileIsFromConfig(selection: PackageSelection = {}): boolean {
  return selection.valuesFile !== undefined;
}

// Where a dashboard is kept by something that isn't a package: Cilium,
// which every cluster has and whose chart puts its two in the
// namespace it's installed in.
const STANDING_DASHBOARD_NAMESPACES = ["kube-system"];

/**
 * The namespaces Grafana reads dashboards from: its own first, then
 * the ones a chart on this cluster keeps a dashboard in, sorted.
 *
 * Grafana used to read ConfigMaps and Secrets in every namespace to
 * find them. It's now given ConfigMaps alone, in the namespaces
 * listed here, so the list is as short as the configuration allows:
 * a package that isn't enabled, or required by one that is, has no
 * namespace to read. A package the catalogue doesn't know is passed
 * over rather than refused, because this is worked out for every
 * template and refusing it is resolveInstallOrder's job.
 *
 * @param config
 * @returns
 */
export function getDashboardNamespaces(config: CloudConfig): string[] {
  const selections = getPackageSelections(config);
  const namespaces = new Set<string>(STANDING_DASHBOARD_NAMESPACES);
  const seen = new Set<string>();

  const visit = (name: string) => {
    if (seen.has(name) || getPackage(name) === undefined) {
      return;
    }
    seen.add(name);

    const definition = resolvePackage(name, selections[name]);
    if (definition.dashboards === true) {
      namespaces.add(definition.namespace);
    }
    for (const required of definition.requires !== undefined ? definition.requires : []) {
      visit(required);
    }
  };

  for (const [name, selection] of Object.entries(selections)) {
    if (selection.enabled !== false) {
      visit(name);
    }
  }

  namespaces.delete(CLUSTER_NAMESPACE);
  return [CLUSTER_NAMESPACE, ...[...namespaces].sort()];
}

/**
 * Work out what to install, and in what order.
 *
 * Everything enabled, plus anything those packages require, sorted so
 * nothing is installed before the things it depends on — or before
 * anything it asked to come "after" that is also enabled. A package
 * pulled in as a dependency is reported as such, since being installed
 * without having been asked for is worth saying out loud, unless the
 * caller is only installing some of them and it wouldn't be true.
 *
 * @param config
 * @param quiet don't report dependencies
 * @returns
 */
export function resolveInstallOrder(config: CloudConfig, quiet = false): PackageDefinition[] {
  const selections = getPackageSelections(config);

  const enabled = Object.entries(selections)
    .filter(([, selection]) => selection.enabled !== false)
    .map(([name]) => name);

  const ordered: PackageDefinition[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();

  const visit = (name: string, path: string[]) => {
    if (done.has(name)) {
      return;
    }

    if (visiting.has(name)) {
      throw new Error(
        `The packages depend on each other in a loop: ${[...path, name].join(" → ")}.`,
      );
    }

    visiting.add(name);

    const definition = resolvePackage(name, selections[name]);
    for (const required of definition.requires !== undefined ? definition.requires : []) {
      if (!quiet && !enabled.includes(required) && !done.has(required)) {
        console.log(`  ${required} will be installed because ${name} requires it`);
      }

      visit(required, [...path, name]);
    }

    // Only when it's being installed anyway. Anything else is either
    // there already or not this installer's to put there.
    for (const preceding of definition.after !== undefined ? definition.after : []) {
      if (enabled.includes(preceding)) {
        visit(preceding, [...path, name]);
      }
    }

    visiting.delete(name);
    done.add(name);
    ordered.push(definition);
  };

  for (const name of enabled) {
    visit(name, []);
  }

  return ordered;
}
