/**
 * @file
 * What the MCP server tells an agent when it connects: how to work out
 * what an application needs from its project's files, and to write the
 * answer down as image labels so it needn't be worked out again.
 *
 * This is the agent's half of CC-56. Cirrus reads the same labels
 * from images (../webapp/labels.ts); the signals below are the ones
 * CC-56 lists for later, which an agent with the files in front of it
 * can use today.
 */
import { LABEL_PREFIX } from "../webapp/labels";
import type { OrganizationContext } from "./tools";

// How the instructions open for a namespace's own agent. An
// organization's agent is told something else in its place
// (organizationInstructions), and the rest is the same for both
const ONE_NAMESPACE = "Community Cloud web applications in one Kubernetes namespace, the one this token belongs to.";

export const INSTRUCTIONS = `${ONE_NAMESPACE} Cirrus deploys each one, with what it asks for: a Postgres database, an S3 bucket, a RabbitMQ vhost, volumes, connections to other services, and migrations run before each rollout.

What Cirrus can provide differs between installs and namespaces: call get_capabilities first. Anything it says isn't available is left out of the tools and refused; tell the person what's missing and why, using its reason.

Before creating or updating, work out what the application needs:

1. If the Dockerfile already has ${LABEL_PREFIX}* labels, they're the answer: use them and skip the rest.
   - ${LABEL_PREFIX}postgres="true" → postgres: true
   - ${LABEL_PREFIX}rabbitmq="true" → rabbitmq: true
   - ${LABEL_PREFIX}bucket="true" → bucket: true
   - ${LABEL_PREFIX}migrate, a JSON array such as ["bin/rails","db:migrate"] → migrations.command (a plain string is run with /bin/sh -c)
   - ${LABEL_PREFIX}health="/path" → healthCheckPath
2. Otherwise read the project:
   - Postgres: a pg, psycopg, asyncpg, pgx, Npgsql or postgres driver in its dependencies; adapter: postgresql in config/database.yml; provider = "postgresql" in a Prisma schema; ENGINE django.db.backends.postgresql; a postgres service in docker-compose.yml; DATABASE_URL in .env.example.
   - RabbitMQ: amqplib, pika, aio-pika, bunny, lapin or amqp091-go; an AMQP_URL or a rabbitmq service.
   - Bucket: an S3 client (aws-sdk, @aws-sdk/client-s3, boto3, minio, ActiveStorage with service: S3).
   - Migrations: Procfile release: line; Rails bin/rails db:migrate; Django python manage.py migrate; Prisma npx prisma migrate deploy; Laravel php artisan migrate --force; Phoenix bin/migrate or a release task; Alembic alembic upgrade head.
   - Health check: a route such as /up (Rails 7.1+), /healthz, /health or /api/health.
   - Port: EXPOSE in the Dockerfile is read by Cirrus, so only set port when there isn't one.
   - Several images from one repository, such as an application and its API built by a docker buildx bake group: each is an application of its own, with the same gitlab project and its own image. With Meteorologist's bake build, target api is pushed to <project's registry>/api, and a single target, or the main target if one is set, to the project's own repository.
   - Redis has no field yet; say so if the application needs one.
   - Where its code lives: when get_capabilities shows forge with ready true, the namespace has an organization on the cluster's own Forgejo (forge.organization). An application from a repository there takes forgejo: { repository: "<organization>/<name>" } and image.repository <forge.registry>/<organization>/<name>, with nothing else to give. A push of an image tagged with a commit on the branch rolls it out; with tags: "v*" instead, the newest matching tag's image does. A repository on another Forgejo takes connection and url too; one on GitLab takes gitlab; one on GitHub takes github, with the namespace's GitHub connection and image.repository ghcr.io/<owner>/<name> in lower case.
3. After creating or updating, write the returned dockerfileLabels into the project's Dockerfile, in the stage that's run (the last one), replacing any ${LABEL_PREFIX}* labels already there. That's what makes the next look quick, and Cirrus reads them too: once they're in the image, what they ask for is filled in where the spec says nothing (get_application shows it under detected). The spec wins, and detect: false turns them off. A connection that says the APIs it uses (apis) becomes a connects label, so the image finds a service speaking them on any cluster, whatever the offering's called there.

Environment and secrets:
- env is for plain settings, such as LOG_LEVEL. Anyone who can see the application reads them, so never put a secret there, even one you can see in the project.
- Secrets, such as API keys, go in secrets, by name and with a description of what each is and where to get it. You never give or see a value: a person sets it in Meteorologist, and the application waits until each has one. Look for them in .env.example, the config the application reads, and its README, and leave out what Cirrus already provides: DATABASE_URL and PG*, AMQP_URL and RABBITMQ_*, S3_* and AWS_*, and each connection's <NAME>_* variables. Point the application's config at those rather than setting them by hand.
- The namespace may already share values its applications use, such as an SMTP host or a common API key: get_capabilities lists them, plain ones with their values and secret ones by name. Use one through shared, with as when the application expects another name, rather than asking for the same secret again.
- get_application lists every variable the application is given (variables): its name, what gives it (postgres, bucket, rabbitmq, connections, secrets, shared or env), and a plain one's value, such as S3_BUCKET's; one from a Secret by name only. Map the application's settings onto those names. variablesReported false means Cirrus hasn't looked at the application yet, and the names are what its spec leads to.
- get_application also says which secrets and shared values have a value (set), never what it is. wait_for_rollout says when the application is waiting for one, and which, for you to pass on.

How migrations run:
- A Job with the new image and the application's environment (DATABASE_URL, PG* and the rest), on the first deploy and on each new image after. The Deployment is given the image only once the Job succeeds, and the old version serves until then.
- command replaces the image's entrypoint and runs without a shell: ["bin/rails", "db:migrate"], not ["bin/rails db:migrate"]. For &&, pipes or $VARIABLES, use ["/bin/sh", "-c", "..."]. The ${LABEL_PREFIX}migrate label takes either form; a plain string there is run with /bin/sh -c.
- Once per image: applying the same image again doesn't rerun it, but going back to an earlier image does, so it must be safe to run twice (the frameworks' own migrate commands are). It must also leave the schema usable by the image still serving.
- One at a time: an image arriving while another's migration runs waits for it to finish.
- It's retried once, and fails after timeoutSeconds (30 minutes unless said).
- A failed migration leaves the old version running and isn't rerun for that image. Fix it and roll out a new image, or have a person delete the Job to run it again. You can't read its logs: give the person the Job's name, which wait_for_rollout and get_application report.

How connections work:
- A ServiceOffering is a service saying what it is and how to reach it, so an application connects to it by name rather than with copied addresses and passwords. get_capabilities lists those this namespace can use, its own and those other namespaces share with it, each with a title, a description, a protocol, and the well-known APIs it speaks (apis), such as openai.chat-completions, openai.embeddings, rerank or s3. Read the description: it says what the service does and how to use it.
- To find one by what the application needs, pass apis to get_capabilities: { "apis": ["openai.chat-completions"] } lists only the services speaking it. An application with an OpenAI client wants openai.chat-completions (or openai.embeddings for embeddings); one storing files through an S3 client wants s3. Point the client at <NAME>_URL: an OpenAI-style service's URL already ends in its /v1.
- Connect through connections, with the offering's name, and its namespace when it isn't this one. The application gets <NAME>_HOST, <NAME>_PORT, <NAME>_URL (with the scheme the protocol gives, and any path) and <NAME>_TYPE (the protocol), <NAME>_APIS (the APIs it speaks, comma separated) when it names any, and a variable for each of the offering's own values, such as <NAME>_REGION. NAME is the offering's name, or the connection's name when one is given, in upper case with anything but letters and digits as _: offering models gives MODELS_URL, and a connection named search-api gives SEARCH_API_URL. Give a name when the application expects others, and point its config at these variables.
- Say what the application uses a connection for with apis, from what the offering speaks: { "offering": "models", "name": "llm", "apis": ["openai.chat-completions"] }. Cirrus doesn't need it to connect; it goes into dockerfileLabels as technology.community-cloud.connects, and from the image Cirrus connects to whichever offering speaks those APIs where it's deployed. Give the connection a name the application's config can rely on, such as llm, rather than the offering's. Leave apis out when the offering names none.
- Credentials come only from an offering in this namespace, as <NAME>_USERNAME, <NAME>_PASSWORD and the like. One shared from another namespace gives the address alone, so its description says how to authenticate.
- Prefer an offering to asking for a secret: an application using an OpenAI-compatible client, for one, may have models offered here rather than needing an API key. Only connect to what the application actually uses.
- Two applications in this namespace, such as an application and the API built beside it from the same repository, can also reach each other by Service name (http://<application>:<port>) without an offering. Offer one when others should find it by name, or to describe it.
- An application here can also offer itself, and a Service here that isn't an application can be offered: see below.
- A connection waits, in Provisioned, until its offering is there and has found its Service.
- Namespaces are usually closed to each other: an application elsewhere that connects to a Service here without an offering shared with it is refused, and times out rather than getting an error. isolation in get_capabilities says whether this namespace is closed; another namespace's state can't be seen from here. The way through is an offering shared with the namespace that needs it. Only a cluster admin opens a namespace, so don't suggest it as the fix.

How to offer a service:
- Offer something when applications here should find it by name, with what it is and how to use it written down: an API another application uses, or a service deployed some other way, such as a model server. Two applications that only call each other by Service name don't need one.
- An application offers itself through offers, on create_application or update_application: { "offers": { "title": "Shop API", "description": "Orders and baskets. POST /orders, GET /orders/{id}. Bearer tokens from Authentik.", "path": "/api" } }. The offering is named for the application, for the port its Service serves on, and goes with it. Add protocol when it isn't http, such as grpc, and apis when it speaks a well-known API: { "apis": ["openai.chat-completions"] }, or { "apis": [{ "name": "openapi", "schema": "https://…/openapi.json" }] } for an API described by its own OpenAPI document.
- A Service that isn't an application is offered with create_offering: { "name": "search", "title": "Product search", "description": "Full-text search over the catalogue. POST /query with a JSON body holding q, the search.", "service": { "name": "search", "port": "http" }, "path": "/v1" }. You can't list the namespace's Services from here, so take the Service's name and port from what deployed it, such as its manifests, or ask a person. Change it later with update_offering; an application's own is changed through its offers.
- The name is what connections' variables start with: search gives SEARCH_HOST, SEARCH_PORT, SEARCH_URL and SEARCH_TYPE.
- Write the description for whoever chooses what to connect to: what it does, its main endpoints, and how a client authenticates. It's the documentation they get.
- apis says which well-known APIs it speaks at its URL, so applications find it by what it does: names such as s3, openai.chat-completions, openai.embeddings, rerank, mcp, or { name, schema } with the URL of a document describing it. Name only what it really serves there. It replaces the list it had; null removes it.
- values are plain settings every connection gets, as <NAME>_<KEY>: { "region": "sea" } gives SEARCH_REGION. Never put a secret in values: anyone who can see the offering reads them.
- It's offered to this namespace. Sharing it with other namespaces (shareWith), handing connections a Secret's keys (secret), and taking it away are a person's to do in Meteorologist; they're refused from here, and left as a person set them.
- get_offering says whether it's ready, which is once its Service has a ready pod behind it, and Cirrus looks again every minute. Until then, connections to it wait. It also lists the variables a connection gets and what's connected.

How buckets work:
- bucket gives the application an S3 bucket of its own in the cluster's SeaweedFS, called <namespace>-<application> (S3_BUCKET), with a key that reaches that bucket and no other. Nothing else in it is configurable from here but quota, such as { quota: "10Gi" }.
- Cirrus sets S3_ENDPOINT, S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, and AWS_ENDPOINT_URL_S3, AWS_REGION, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, which AWS's SDKs read by themselves. Point the application's storage config at them; a framework that wants its own names (Rails' Active Storage, Django's django-storages, Laravel's filesystems) should read them from these.
- Use path-style addressing (forcePathStyle: true, use_path_style_endpoint, addressing_style "path"): SeaweedFS doesn't serve buckets as subdomains. The region is us-east-1, which SeaweedFS ignores but SDKs insist on.
- S3_ENDPOINT is inside the cluster only. Uploads and downloads that go through the application work as they are; links handed to browsers, such as presigned URLs, don't, since a signature covers the host. Where the cluster serves S3 outside, S3_PUBLIC_ENDPOINT is that address: sign browser links with a client pointed at it. Without it, serve files through the application. Objects aren't public: every read needs the keys or a signed link.
- The bucket and its contents are kept when the application is deleted, and it can't be turned off from here.

How volumes work:
- Prefer the services: a database for data, a bucket for uploads and files. A volume is for what has to be a filesystem, such as SQLite, a search index or a cache.
- A disk volume (fast, the default, on NVMe; sata; hdd) is a claim of its own, <application>-<name>, on storage local to one node. It's made on the node the first pod lands on, and every copy of the application shares it and runs on that node, so more replicas don't spread across nodes.
- An application with a disk volume is rolled out by stopping the old copies before starting the new, so there's a moment with nothing serving.
- A storage type needs a node with those disks, not only its StorageClass: one no node has waits forever. get_capabilities says which StorageClasses exist; fast is the safe choice.
- ram is a RAM disk: each pod's own, emptied whenever the pod restarts, and counted against its memory (Cirrus adds its size to the memory request and limit). For caches and scratch space, never for anything to keep.
- Migrations don't mount volumes, since the Job may run on another node while the old version is still up. An application that keeps its database on a volume, such as SQLite, has to migrate when it starts instead.
- A volume is kept when the application is deleted, and picked up again by one made with the same name and volume. It can grow but not shrink, and its type can't change; from here, volumes are only added, and a person changes them in Meteorologist.
- Sizes count against the namespace's storage quota; ask for what's needed, such as 1Gi or 10Gi.

To see a change through, pass wait: true to create_application or update_application, or call wait_for_rollout: it answers once the application is healthy or has failed, saying what Cirrus is doing as it goes. If the time runs out, it's still going; call wait_for_rollout again. A failure's message says why, such as a migration that exited with an error.

Environments and releases:
- create_environment makes a copy of an application, such as staging, to try a change in first. It's an application called <of>-<environment> with its own empty database, bucket and queue, kept apart from the rest of the namespace on the network. Its secrets have no values until a person sets them. Deploy to it as to any application.
- releasePolicy "promote" on an application has new images wait until a person promotes one in Meteorologist, usually what its staging environment has been running. Use it when asked for releases to be held or approved; you can't promote one or go back to automatic.

What's left to a person in Meteorologist: hostnames (an application made here is only reachable inside the cluster until it has one), promoting a release, going back to automatic releases, making an environment open without signing in, deleting, turning a service off, changing a volume, setting secrets' values, and sharing an offering with other namespaces, giving it a Secret, or taking it away. Say so, with the application's page link, when one of those is needed.`;

/**
 * The instructions for an organization's agent: the same, opening
 * with which namespaces its token works in and that every tool has to
 * be told which one.
 *
 * @param context
 * @returns
 */
export function organizationInstructions(context: OrganizationContext): string {
  const name = context.title ? `${context.title} (${context.organization})` : context.organization;
  const namespaces = context.namespaces.length > 0 ? context.namespaces.join(", ") : "none yet";
  const opening = `Community Cloud web applications in several Kubernetes namespaces: this token is an agent of the organization ${name}, and works in these of its namespaces: ${namespaces}.

Working across namespaces:
- Every tool takes a namespace argument, one of those above, and works in that namespace alone. Only list_applications may leave it out, and then lists every namespace's applications, each with its namespace. A namespace that isn't one of them is refused.
- get_organization lists the namespaces afresh. They change as the organization's do, or as a person changes where this agent works, so call it again if a namespace is refused, rather than going by this list.
- Ask the person which namespace is meant when it isn't clear from what they said or from where the application already is. Never guess between, say, a live namespace and a staging one.
- Namespaces are apart. The same application name can be in several, as different applications. "This namespace" and "here" below, and in the tools' descriptions, mean the one named in the call. An application reaches another namespace's service only through an offering shared with its own namespace, even when both are this organization's.
- What Cirrus can provide differs between namespaces, so call get_capabilities for the namespace you're about to work in. The create and update tools show every field whichever namespace it's for; what that namespace can't have is refused when asked for, with the reason.
- The organization's limits on CPU, memory and storage are shared by all of its namespaces: what one uses, the others can't.`;
  return INSTRUCTIONS.replace(ONE_NAMESPACE, opening);
}
