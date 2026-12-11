# Builds

Community Cloud builds container images from repositories on its own
Forgejo. A push to a repository's branch builds its Dockerfile and pushes
the image, tagged with the commit, to Forgejo's registry. Cirrus then
rolls it out.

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
  4 GiB of memory for BuildKit, and 20 GiB of cache.

A builder made before this, in the namespace itself, is moved by
Cirrus. Its runner registration is carried over, so it isn't registered
again.

BuildKit's cache is on the builder's node, in a directory limited to
20 GiB. BuildKit trims it to about 15 GB itself, and sooner if the node's
disk drops below 5 GB free, so builds stay quick without the cache
filling the node.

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
| Capabilities | the runtime's default | `SYS_ADMIN`, inside its user namespace only |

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

Then run `nodeLabels` and `build-node` for it:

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
- **Its network.** A build needs to reach Forgejo, its registry and
  wherever its dependencies come from, and nothing else. Default-deny
  network policy (CC-50) covers the cluster side.

## What isn't covered yet

- **Bake files.** `cc-build` builds one Dockerfile. Set `CC_CONTEXT` or
  `CC_DOCKERFILE` in the workflow for one elsewhere in the repository.
- **Repositories on another Forgejo, or on GitLab,** build on their own CI;
  Cirrus rolls out what they push.
- **Pod Security Admission (CC-66).** The builder needs `SYS_ADMIN` and,
  off a build node, AppArmor off. Both are refused at the `baseline` level,
  so namespaces with builds need an exception when that lands.
