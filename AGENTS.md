# AGENTS.md

Guidance for AI coding agents working in this repository. People should
start with the [README](./README.md), which also holds the project's
policy on AI-assisted contributions: the person opening the pull request
is responsible for it, must understand it, and writes the pull request
themselves.

## What this is

Community Cloud is a multi-node, multi-site Kubernetes platform built on
K3s. The repository holds several projects that are built, tested and
released separately:

| Path | What | Stack | Licence |
|---|---|---|---|
| `installer/` | The CLI that provisions and inspects clusters | Bun, TypeScript | LGPL-3.0-or-later |
| `k8s/` | Manifests and Helm values, compiled into the installer | YAML templates | MIT |
| `operators/cirrus/` | Cirrus, the operator behind WebApplications, builds and DNS | Rust | AGPL-3.0-or-later |
| `ui/meteorologist/` | Meteorologist, the web interface for applications and namespaces | Next.js, Bun | AGPL-3.0-or-later |
| `headlamp/plugins/` | Headlamp plugins (each has its own `AGENTS.md`) | TypeScript, npm | LGPL-3.0-or-later |
| `images/` | Images built here for other people's software | Dockerfiles | MIT |
| `scripts/release/` | Tagging releases of the installer, Cirrus and Meteorologist | Bun | MIT |
| `docs/` | Documentation | Markdown | MIT |

Each project has a README that goes further than this file:
[installer](./installer/README.md), [k8s](./k8s/README.md),
[Cirrus](./operators/cirrus/README.md),
[Meteorologist](./ui/meteorologist/README.md). The
[documentation index](./docs/index.md) lists the rest.

## Checks

Run the checks for every project a change touches. These are the same
commands CI runs (`.github/workflows/`), and a pull request isn't ready
until they pass.

**Installer** (from `installer/`):

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test
bun test ../scripts/release   # only when scripts/release changes
```

**Cirrus** (from `operators/cirrus/`):

```bash
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

**Meteorologist** (from `ui/meteorologist/`):

```bash
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run format:check
bun run test
```

`bun run dev:fixtures` serves Meteorologist against canned data, with no
cluster needed.

**Headlamp plugins**: `npm run check` in the plugin's directory. Read
the plugin's own `AGENTS.md` first; the stock `headlamp-plugin` CLI
doesn't start on newer Node versions.

A change to `k8s/` is a change to the installer: run the installer's
checks.

## How the pieces fit

- **The installer carries `k8s/`.** Everything under `k8s/` is compiled
  into the installer binary (`installer/src/generated/`, rebuilt by
  `bun run build:embedded` and on `bun install`). Code refers to a file
  as `embed://path/under/k8s`.
- **Manifests are templates.** They use Helm-style `{{ .Values.x }}`
  placeholders, rendered against the cluster's configuration by
  `installer/src/util/template.ts`. A value a manifest uses has to be
  set by `buildTemplateValues`; `installer/src/test/templates.test.ts`
  fails when one isn't.
- **Manifests live in `k8s/`, not in code.** Don't build YAML as a
  string in TypeScript. Add a template under `k8s/` and render it.
- **File naming in `k8s/`.** `Thing.values.yaml` is Helm values;
  anything else is applied with `kubectl`. An application's pieces are
  split by what they are: `.database.yaml`, `.storage.yaml`,
  `.config.yaml`, `.network.yaml`, `.rbac.yaml`.
- **Packages and namespaces.** Applications and the shared databases
  they use go in `cc-office`. Operators and cluster tools go in
  `community-cloud`, unless their own project names a namespace. The
  reasoning is at the top of `installer/src/cli/commands/packages.ts`,
  and `installer/src/test/namespaces.test.ts` enforces it.
- **Cirrus's manifests are in two places.** The operator's code is in
  `operators/cirrus/`; what the installer applies to run it (CRDs, RBAC,
  Deployment) is in `k8s/operators/cirrus/`. A change to what Cirrus
  reads or writes usually needs a matching RBAC change there, with a
  test in `installer/src/test/cirrus.test.ts`.
- **Values shared across projects are pinned by tests.** Where
  Meteorologist and Cirrus must agree on a name or an image, one side
  has a test that reads the other's source. Keep those tests when
  changing either side.

## Code conventions

New code anywhere in the repository follows the installer's style. Good
examples are `installer/src/util/storage.ts` and
`installer/src/topology/regions.ts`.

- Each module opens with a `/** @file */` block: a one-line summary,
  then prose on why the module exists, what it decided between, and
  whether it's a stopgap.
- Exported functions get a short prose comment, then bare `@param name`
  and `@returns` lines. Descriptions go in the prose, not on the tags.
- A constant gets a `//` comment above it giving the reason for its
  value, never restating the value.
- Comments explain why, in plain and concrete language, and wrap near
  72 columns.
- Don't reformat a project to match another. Meteorologist, Cirrus and
  the Headlamp plugins each keep their own formatter's output.

The same goes for Rust in Cirrus: `//!` module docs that give the
reasoning, and reasons above constants.

## Things to be careful with

- **`installer/src/plugins/approval.ts` contains two literal NUL bytes**
  inside a template string. They are separators in the hash that
  identifies an approved plugin, not corruption. Removing or escaping
  them invalidates every approved plugin. Edit that file with a tool
  that preserves bytes, and confirm there are still two afterwards.
- **`community-cloud run-template` applies what it renders** with
  whatever kubeconfig the machine has. Pass `--dry-run` to only render.
- **Never change a running cluster unless asked.** Reading from one, and
  server-side dry runs, are fine. `install`, `run-bundle`, `uninstall`
  and `clean` all change nodes over SSH.
- **Configurations hold secrets.** `*.config.json` is gitignored. Don't
  commit one, print one, or paste values from one into a pull request.
- **Keep real clusters out of public text.** In commit messages and pull
  request descriptions use generic names (`node-a`, `namespace-example`)
  rather than a real cluster's nodes, namespaces or hostnames.
- **Say what was and wasn't tested.** Much of this code only proves
  itself on real hardware. If a change was checked with unit tests or a
  local K3s only, say so in the pull request.

## Commits, pull requests and releases

- Work on a branch; `main` takes changes through pull requests, which
  are squash-merged. After a squash merge, start the next change from
  `main` again rather than stacking on the merged branch.
- Commit subjects name the projects touched, then what changed:
  `installer: SeaweedFS at a home site, with SSD and HDD tiers` or
  `Cirrus, Meteorologist: a GitLab runner on the cluster for a namespace`.
- Update the documentation a change makes wrong, in the same pull
  request: the project's README, `docs/`, and the `README.md` beside any
  `k8s/` directory that gains or loses a file.
- Versions are bumped and tagged by `scripts/release/`, as their own
  change. Don't bump a version as part of a feature.
