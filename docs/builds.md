# Builds

Community Cloud builds container images from repositories on its own
Forgejo. A push to a repository's branch builds its Dockerfile and pushes
the image, tagged with the commit, to Forgejo's registry. Cirrus then
rolls it out.

It can do the same for projects on a GitLab somewhere else, with a
GitLab runner on the cluster. See [GitLab](#gitlab) below.

Repositories on GitHub aren't built on the cluster. Their images are
built on GitHub's runners and rolled out from its registry. See
[GitHub](#github).

This page covers how that works, the risk it carries, and the two ways to
run it: on your ordinary nodes, or on a node kept for builds.

## How it works

- **The namespace.** Turning on the **Forgejo** capability for a
  namespace (in Meteorologist) has Cirrus give it:
  - an organization on Forgejo;
  - a bot and its token;
  - a hook for images pushed there;
  - a **builder**: the Deployment `cirrus-builder`, a Forgejo Actions
    runner registered to the organization, with BuildKit beside it. It
    runs in a namespace of its own, `cirrus-builds-<namespace>`, which
    Cirrus makes and nobody else has a role in. See below for why.
- **The repository.** On an application from a repository there,
  **Add the build workflow** commits `.forgejo/workflows/cirrus-build.yaml`.
  It runs `cc-build` on the builder for each push. `cc-build` clones the
  commit, builds the Dockerfile, and pushes
  `<registry>/<organization>/<repository>:<commit>`.
- **The rollout.** Forgejo tells Cirrus the image was pushed, and Cirrus
  rolls it out by digest.
- **Tags.** An application can follow tags matching a pattern, such as
  `v*`, instead of a branch. Its workflow then builds only those tags, and
  `cc-build` pushes each one under the tag's name as well as its commit.
  Cirrus rolls out the newest version.

Each namespace has its own builder, so a build runs only that namespace's
code and holds only that namespace's token (a copy of it, in the builds
namespace).

The builder needs more than Pod Security's `baseline` allows
(`SYS_ADMIN`, and AppArmor off where there's no build node). The
namespaces people work in are held to `baseline`, so that nobody with a
role there can run pods like it. So the builder lives in its builds
namespace instead:
- it's labelled `privileged`;
- it's owned by the namespace it builds for, and goes when that does;
- it isn't under that namespace's quota. The builder's own limits apply:
  4 GiB of memory for BuildKit, and 20 GiB of disk unless the cluster
  gives builds more.

A builder made before this, in the namespace itself, is moved by
Cirrus. Its runner registration is carried over, so it isn't registered
again.

BuildKit's cache is on the builder's node, in a directory limited to
20 GiB. BuildKit trims it to about 15 GB itself, and sooner if the node's
disk drops below 5 GB free, so builds stay quick without the cache
filling the node.

### A build that needs more disk

The limit is on everything one build writes: each stage's layers, the
image being put together, and the compressed copy that is pushed.
BuildKit can trim what earlier builds left, not what a build is using,
so a single build that needs more than the limit is evicted by its
node. On GitLab the job ends with a system failure and no error from
the build; the builds namespace's events say `Usage of EmptyDir volume
"buildkit" exceeds the limit`. An image holding a GPU's libraries is
the usual case: the Python environment is several GiB, and a
multi-stage Dockerfile holds it once in the stage that installs it and
again in the stage it's copied to.

`values.buildCacheGib` in the cluster's configuration raises the limit
for every builder (`CIRRUS_BUILD_CACHE_GIB` on Cirrus), and the figure
BuildKit trims to follows at three quarters of it. Cirrus rewrites each
builder's settings when it restarts with the new value. It's a limit,
not a reservation: nothing is set aside, and every build running at
once on a node may take that much, so keep it well under the smallest
disk builds run on.

## The risk

A build runs whatever the repository's Dockerfile says, so anyone who can
push to a repository in the namespace's organization runs code on the
cluster. Applications run code too, but builds need more room than
applications: BuildKit assembles each step's filesystem with mounts.

The builder's sandbox:

| | Applications | Builds |
|---|---|---|
| User namespace (root in the pod is nobody on the node) | — | yes |
| seccomp, the runtime's default profile | when the pod asks (see CC-96) | yes |
| AppArmor | containerd's default profile | **off**, or `cc-buildkit` on a build node |
| Capabilities | the runtime's default | the runtime's default and `SYS_ADMIN`, inside its user namespace only |

What's left is the kernel. With AppArmor off, a build can reach more
kernel code than an application can, mostly around mounting
filesystems. Kernel bugs in those paths have turned into root on the
node before. Root on a node reaches everything scheduled on it: other
namespaces' applications and their Secrets, and on a small cluster,
perhaps the control plane.

The user namespace keeps a breakout from being root on the node by
default. It doesn't help when the bug is in the kernel itself.

## The two ways to run it

### Ordinary nodes: accept the risk

With no node kept for builds, builders run wherever the scheduler puts
them, alongside everything else, with AppArmor off. This is the default,
and right for:

- a cluster whose namespaces are all one team's, where a build's code is
  as trusted as the applications';
- a cluster with no spare machine.

Meteorologist says so where it matters. The namespace's Forges tab reads:
"sharing nodes with everything else, with AppArmor off".

### A build node: keep builds apart

Give a node the `build` role in the installer's configuration, among its `nodes`:

```json
{
  "name": "builder-1",
  "address": "builder-1.local",
  "username": "ubuntu",
  "type": "agent",
  "roles": ["build"]
}
```

A new machine is then added as any other, and `add-node` does the rest
(as `install` does, for a cluster being built):

```bash
community-cloud add-node builder-1 cc.config.json
```

For a node that's already in the cluster and is being given the role,
run the two bundles that act on it:

```bash
community-cloud run-bundle nodeLabels builder-1 cc.config.json
community-cloud run-bundle build-node builder-1 cc.config.json
```

That does three things:

1. **Taints the node** `community-cloud.technology/builds=true:NoSchedule`.
   Nothing but builders is scheduled there.
2. **Loads the `cc-buildkit` AppArmor profile** (`k8s/nodes/apparmor/cc-buildkit`).
   It's containerd's default profile, with only the mounts BuildKit needs
   added. It's written to `/etc/apparmor.d`, so it's loaded again at boot,
   and it applies only to the build pods that name it. Nothing else on
   the node is affected.
3. **Labels the node** as having the profile.

Cirrus moves every namespace's builder onto build nodes, under
`cc-buildkit`. It uses the profile only when every build node has it, so
a node that's been given the role but not the bundle runs builds with
AppArmor off until it has.

A kernel bug reached from a build then reaches only the build node: other
namespaces' builds, but no application, no Secret mounted for one, and not
the control plane.

For more:

- **Two or more build nodes,** so builds don't wait on one machine.
- **No other roles on a build node.** A build node shouldn't also be a
  gateway or hold storage.
- **Its network.** A build reaches Forgejo, its registry and what's
  outside the cluster, and nothing else in it. See
  [What a build can reach](#what-a-build-can-reach).

## GitLab

A namespace whose code is on GitLab (gitlab.com, or one you run) can
have a GitLab runner on the cluster, so its pipelines build here rather
than on GitLab's runners. Cirrus isn't an administrator of that GitLab,
so someone makes the runner there, and gives the namespace its token.

### Setting it up

1. **Make the runner in GitLab.** For a group: Build → Runners → New
   group runner. For one project: Settings → CI/CD → Runners → New
   project runner. Give it the tag `cc-build`. Leave "Run untagged jobs"
   off, unless every job in those projects should run on the cluster.
2. **Give the namespace its token.** GitLab shows a runner
   authentication token, starting `glrt-`, once. In Meteorologist, paste
   it on the namespace's Forges tab, under GitLab. That keeps it in the
   Secret `cirrus-gitlab-runner` in the namespace:

   ```yaml
   apiVersion: v1
   kind: Secret
   metadata:
     name: cirrus-gitlab-runner
     namespace: shop
   stringData:
     url: https://gitlab.com
     token: glrt-...
   ```

3. **Cirrus starts the runner**, within a few minutes: the Deployment
   `cirrus-gitlab-builder`, in `cirrus-builds-<namespace>`. Its state is
   on the Forges tab. Deleting the Secret takes the runner away again.

### Building on it

The Dockerfile build Meteorologist serves (Forges tab → GitLab CI
builds) is written for the runner once the namespace has one, so a
project that already includes it needs no change. Written by hand, the
job is:

```yaml
build:
  tags: [cc-build]
  inherit:
    default: false
  script:
    - sh /opt/cc/cc-build
```

`cc-build` builds the Dockerfile and pushes the image to the project's
own registry as `$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA`, and under a tag's
name on a tag's pipeline. Cirrus rolls it out when the pipeline
succeeds. Variables on the job change what it does:

| Variable | |
|---|---|
| `CC_CONTEXT` | the directory to build, when it isn't the repository's top |
| `CC_DOCKERFILE` | the Dockerfile, when it isn't `Dockerfile` |
| `CC_TAGS` | more tags to push, with spaces between them |
| `CC_IMAGE` | the repository to push to, when it isn't the project's own |
| `CC_CACHE` | `off` to build from nothing every time |

The job mustn't name an `image`: `cc-build` needs the runner's own,
which is BuildKit's. `inherit: default: false` keeps a default image
set for the whole file off it.

Other jobs can use the runner too, with any image, as on any GitLab
runner. They get the same sandbox.

### docker buildx, and bake

No pod on the runner is privileged, so there's no Docker in Docker, and
nothing that needs a Docker daemon works: `docker run`, `docker compose
up`, a plain `docker build`. `docker buildx` doesn't need one. It builds
with a BuildKit running beside the job, as a service:

```yaml
build:
  tags: [cc-build]
  inherit:
    default: false
  image: docker:27-cli
  services:
    - name: moby/buildkit:v0.34.2
      alias: buildkit
      entrypoint: ["sh", "/opt/cc/cc-buildkitd"]
  before_script:
    - sh /opt/cc/cc-buildx
  script:
    - docker buildx bake --push
```

`cc-buildkitd` starts BuildKit as the sandbox allows, listening only
inside the job's pod. `cc-buildx` points `docker buildx` at it and signs
`docker` in to the project's registry. After that `docker buildx build`
and `docker buildx bake` work as usual, `--push` included.

The bake build Meteorologist serves is written this way once the
namespace has a runner, as the Dockerfile one is, so a project that
includes it needs no change.

A job's tests that need a database or the like can have it as one of
GitLab's `services`, which work here as on any runner.

### How it differs from the Forgejo builder

It's GitLab Runner's Kubernetes executor. The runner itself is a small
unprivileged pod, and it makes a new pod for each job, in the builds
namespace, which goes when the job ends. The Forgejo builder is one
pod that runs every build in its namespace.

| | Forgejo builder | GitLab runner |
|---|---|---|
| A build runs in | the builder's one pod | a pod of its own |
| Builds at once | 1 | 2 |
| User namespace, default seccomp, `SYS_ADMIN` inside it only | yes | yes, on each job's pod |
| AppArmor, and build nodes | as above | the same |
| The runner's token | readable by a build | not in a job's pod |
| BuildKit's cache | on the builder's node | in the project's registry, at `<image>/cache` |
| Limits | 4 GiB memory, 20 GiB cache | 4 GiB memory and 20 GiB disk for each job |
| With `values.buildCacheGib` | that much cache | that much disk for each job |

So one project's build can't reach another's on GitLab, where on
Forgejo the builds of one namespace share a pod. The risk is otherwise
the same: a job runs what the repository says, with
more of the kernel in reach than an application has, and with AppArmor
off unless the cluster has a build node. See [The risk](#the-risk) and
[The two ways to run it](#the-two-ways-to-run-it) above.

To make pods, the runner has a ServiceAccount, bound in its builds
namespace alone to the ClusterRole `cirrus-gitlab-runner`: pods, and
the Secrets and Services the executor makes for a job. That reaches
the other Secrets in the builds namespace too, a Forgejo builder's
among them. It's the runner that holds it, not the jobs: a job's pod is
given no Kubernetes token.

## GitHub

Nothing on GitHub is built on the cluster: Cirrus keeps no GitHub
Actions runner. An application from a GitHub repository is rolled out
when an image for one of its commits is in a registry, whatever built
it.

Meteorologist can add a workflow that does the build on GitHub's own
runners: `.github/workflows/cirrus-build.yaml`, from the application's
"Building on GitHub" section. It builds the repository's Dockerfile and
pushes `ghcr.io/<owner>/<repository>:<commit>`, and under a tag's name
for a tag, with the workflow's own token. `CONTEXT` and `DOCKERFILE`
under `env` point it at a Dockerfile elsewhere in the repository.

So none of this page's risk applies to it: the build's code never runs
on the cluster's nodes. What does apply is that the image is private
when first pushed, and the namespace needs a pull Secret for
`ghcr.io`, made from a classic token with `read:packages`.

## What a build can reach

A build runs whatever a repository says, on its pod's network:
BuildKit's steps share it. So each builds namespace has a
CiliumNetworkPolicy from Cirrus, `cirrus-builds`, on every pod in it,
and a build can reach:

| What | Why |
|---|---|
| The cluster's DNS | names |
| Everything outside the cluster | base images, packages, GitLab |
| The Gateway, on 443 and 80 | the push to the cluster's own registry, and its token, go by the public name |
| The cluster's object store, on its S3 port | a public bucket, fetched from as anyone on the internet can; anything else there needs its keys |
| The cluster's Forgejo, inside the cluster, on its HTTP port (the Forgejo builder's pod alone, `cirrus-builder-forgejo`) | the runner asking for work, and the clone |
| The API server (a GitLab runner's own pod alone, `cirrus-gitlab-runner`) | making each job's pod. A job's pod doesn't get this |

and nothing else in the cluster:

- not the namespace it builds for, its applications or its Postgres;
- not any other namespace;
- not the API server, the nodes or their kubelets;
- not the cloud provider's metadata service, which no pod reaches.

The Gateway is no way round it. Cilium's Envoy asks again whether the
pod may reach what a route leads to, and answers 403 when it may not.
So a build can push to Forgejo's registry through the Gateway, because
its policy lets it reach Forgejo, and can't fetch another namespace's
application by its public name. That includes a GitLab job, which
can't pull from the cluster's own Forgejo registry either.

The object store is in the table for the same reason. It's published
through the Gateway for everyone, so without a rule of its own a build
would be the one caller its public name refuses. The refusal is
Envoy's and not the object store's, which is worth knowing when
reading a failed job: Envoy's 403 says `Access denied` in plain text,
and the object store's is XML with an S3 error code.

Nothing connects in to a builds namespace but the kubelet.

Two limits:

- **Outside the cluster isn't limited.** A build can send what it can
  read to anywhere on the internet, and reach machines on the nodes'
  own networks that aren't part of the cluster. Narrowing that to a
  list of hosts for each namespace is planned (CC-116).
- **It needs Cilium.** On a cluster without it there are no policies
  and builds reach what they always could. `CIRRUS_BUILDER_POLICIES=false`
  turns them off where Cilium is there.

Forgejo's own policy (`k8s/networking/policies/Forgejo.policy.yaml`)
is the other half: it lets each namespace's builder in on HTTP, which
`cc-office` being closed to other namespaces would otherwise stop. See
[Closed to other namespaces](../operators/cirrus/README.md#closed-to-other-namespaces).

## What isn't covered yet

- **Bake files.** `cc-build` builds one Dockerfile. Set `CC_CONTEXT` or
  `CC_DOCKERFILE` in the workflow for one elsewhere in the repository.
- **Repositories on another Forgejo** build on their own CI; Cirrus
  rolls out what they push.
