//! @file
//! A namespace's builder: a Forgejo Actions runner, and BuildKit beside
//! it, for its organization on the cluster's own Forgejo.
//!
//! A repository's workflow (Meteorologist commits one) runs `cc-build`
//! on the builder for each push. That clones the commit, builds its
//! Dockerfile, and pushes the image to Forgejo's registry tagged with the
//! commit, where the namespace's hook tells Cirrus, which rolls it out.
//!
//! The builder is one Deployment, `cirrus-builder`, for each namespace,
//! so its builds are the namespace's: its code, its token. It runs in a
//! namespace of its own, `cirrus-builds-<namespace>`, rather than the
//! one it builds for. It needs more than Pod Security's baseline allows
//! (SYS_ADMIN, and AppArmor off where there's no build node), and the
//! namespaces people work in are held to baseline, so that they can't
//! run pods like it themselves. The builds namespace is Cirrus's alone:
//! nobody is given a role in it, it's labelled privileged, and it's
//! owned by the namespace it builds for, so it goes when that does.
//!
//! Its runner is registered to the namespace's organization by Cirrus
//! (../forge/forgejo.rs, register_runner), and the registration is
//! kept in the Secret `cirrus-builder-runner`, so a restarted pod
//! doesn't register again. The namespace's Forgejo token is copied in
//! beside it, for pushing.
//!
//! A builder made before it moved, in the namespace itself, is taken
//! out once its replacement is in place, its registration carried
//! over rather than made again.
//!
//! How it's sandboxed (docs/builds.md has the reasoning):
//!
//! - **A user namespace** (`hostUsers: false`). Root in the pod is an
//!   unprivileged user on the node, so `SYS_ADMIN`, which BuildKit needs
//!   to mount each step's filesystem, only reaches the pod's own.
//! - **The runtime's default seccomp profile.** BuildKit's runc is told
//!   not to make a session keyring or pivot_root (`runc-nokeyring`),
//!   the two things the profile refuses that it would otherwise do.
//!   BuildKit's own process sandbox is off, so the pod, not each step,
//!   is the boundary; it builds only this namespace's code.
//! - **AppArmor:** containerd's default profile refuses mounts, so on a
//!   build node with the `cc-buildkit` profile (the installer's
//!   build-node bundle) it's that profile, which is the default with
//!   mounts allowed, and elsewhere it's off.
//! - **Placement:** on build nodes (role `build`, tainted for builds)
//!   when the cluster has any, so a build can't reach anything else's
//!   node; anywhere when it hasn't.
//!
//! Tested on K3s 1.36 with containerd 2.3, on 6.8 and 7.0 kernels.

use std::collections::BTreeMap;

use k8s_openapi::ByteString;
use k8s_openapi::api::apps::v1::{Deployment, DeploymentSpec, DeploymentStrategy};
use k8s_openapi::api::core::v1::{
    AppArmorProfile, Capabilities, ConfigMap, ConfigMapVolumeSource, Container, EmptyDirVolumeSource, EnvVar,
    Namespace, Node, PodSecurityContext, PodSpec, PodTemplateSpec, ResourceRequirements, SeccompProfile, Secret,
    SecretVolumeSource, SecurityContext, Toleration, Volume, VolumeMount,
};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::LabelSelector;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::OwnerReference;
use kube::api::{DeleteParams, ListParams, ObjectMeta, Patch, PatchParams};
use kube::{Api, Client};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::builtin::BuiltinForgejo;
use super::forgejo::Forgejo;
use super::provision::{CONNECTION_SECRET, MANAGED_BY};
use crate::error::Result;
use crate::naming::{builds_namespace, short_hash};
use crate::offerings::policy::CILIUM_NETWORK_POLICY;
use crate::resources::{self, is_not_found};
use crate::settings::Settings;

/// The builder, its runner's registration, and its scripts.
pub const BUILDER: &str = "cirrus-builder";
pub const RUNNER_SECRET: &str = "cirrus-builder-runner";
const RUNNER_KEY: &str = ".runner";

/// On a builds namespace: the namespace it builds for.
pub const BUILDS_FOR_LABEL: &str = "cirrus.community-cloud.technology/builds-for";

// The policies on a builds namespace: every pod's, and the Forgejo
// builder's own beside it
pub const BUILDS_POLICY: &str = "cirrus-builds";
pub const FORGEJO_POLICY: &str = "cirrus-builder-forgejo";

// The object store's S3 gateway, by the name and component its pods
// carry. The component matters: the filer, master and volume servers
// share the name, and a build has no business with them.
const OBJECT_STORE: (&str, &str) = ("seaweedfs", "s3");

/// The label jobs run on, as a workflow's `runs-on` names it.
pub const RUNS_ON: &str = "cc-build";

/// How a node says it's kept for builds, has the profile, and keeps
/// everything else off: as the installer sets them
/// (installer/src/cli/commands/BuildNode.ts).
pub const BUILD_ROLE_LABEL: &str = "node-role.kubernetes.io/build";
pub const PROFILE_LABEL: &str = "community-cloud.technology/buildkit-apparmor";
pub const BUILDS_TAINT: &str = "community-cloud.technology/builds";
pub const PROFILE: &str = "cc-buildkit";

// The images: Forgejo's runner, and BuildKit, both pinned
pub const RUNNER_IMAGE: &str = "code.forgejo.org/forgejo/runner:13.2.1";
pub const BUILDKIT_IMAGE: &str = "moby/buildkit:v0.34.2";

// The runner runs as this user, and BuildKit's socket is its group's
const RUNNER_UID: i64 = 1000;

/// What a builder's runner and its build script are given.
const CC_BUILD: &str = include_str!("builder/cc-build");
const RUNC_WRAPPER: &str = include_str!("builder/runc-nokeyring");
const RUNNER_CONFIG: &str = include_str!("builder/config.yaml");
const BUILDKIT_CONFIG: &str = include_str!("builder/buildkitd.toml");

// What a build may take of the node's disk unless the cluster says
// otherwise, in GiB: enough for an ordinary image with its layers kept
// for the next build, on a node with a small disk
pub const DEFAULT_CACHE_GIB: u32 = 20;

// The least that leaves BuildKit room over what it always keeps
// (builder/buildkitd.toml), so a smaller figure is taken as a mistake
pub const LEAST_CACHE_GIB: u32 = 10;

/// The hard stop on a build's disk, as Kubernetes writes a size: the
/// kubelet evicts the pod that goes over it.
///
/// @param gib
/// @returns
pub fn cache_limit(gib: u32) -> String {
    format!("{gib}Gi")
}

/// BuildKit's settings, with what it trims its cache to: three
/// quarters of the limit, so what earlier builds left never fills it.
///
/// @param gib
/// @returns
pub fn buildkit_config(gib: u32) -> String {
    BUILDKIT_CONFIG.replace("@TRIM@", &(u64::from(gib) * 3 / 4).to_string())
}

/// Where a builder runs, and how.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildsReport {
    /// Whether its pod is up
    pub ready: bool,
    /// The namespace it runs in
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub namespace: String,
    /// "build-node" when the cluster keeps nodes for builds, "shared"
    /// when builds share nodes with everything else
    pub placement: String,
    /// The AppArmor profile builds run under: cc-buildkit, or
    /// "unconfined" where it isn't loaded
    pub apparmor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// Where builds go, from the cluster's nodes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placement {
    /// Build nodes exist, so builds go only there
    pub build_nodes: bool,
    /// Every build node has the cc-buildkit profile
    pub profile: bool,
}

/// Work out placement from the nodes.
pub fn placement(nodes: &[Node]) -> Placement {
    let label = |node: &Node, key: &str| {
        node.metadata
            .labels
            .as_ref()
            .and_then(|labels| labels.get(key))
            .cloned()
    };
    let build: Vec<&Node> = nodes
        .iter()
        .filter(|node| label(node, BUILD_ROLE_LABEL).is_some())
        .collect();
    Placement {
        build_nodes: !build.is_empty(),
        profile: !build.is_empty()
            && build
                .iter()
                .all(|node| label(node, PROFILE_LABEL).as_deref() == Some(PROFILE)),
    }
}

/// The `.runner` file forgejo-runner reads, for a registration.
pub fn runner_file(runner: &super::forgejo::RegisteredRunner, name: &str, address: &str) -> String {
    json!({
        "WARNING": "Made by Cirrus (operators/cirrus/src/forge/builder.rs). Deleting this Secret registers the runner again.",
        "id": runner.id.parse::<i64>().unwrap_or_default(),
        "uuid": runner.uuid,
        "name": name,
        "token": runner.token,
        "address": address,
        "labels": [format!("{RUNS_ON}:host")],
    })
    .to_string()
}

/// What a builder's objects are labelled: its name, and as Cirrus's.
pub(super) fn labels_for(name: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/name".to_string(), name.to_string()),
        (MANAGED_BY.0.to_string(), MANAGED_BY.1.to_string()),
    ])
}

fn labels() -> BTreeMap<String, String> {
    labels_for(BUILDER)
}

/// The namespace a namespace's builder runs in: owned by it, and
/// labelled privileged for Pod Security, which the builder needs.
pub fn namespace_for(tenant: &Namespace) -> Namespace {
    let name = tenant.metadata.name.clone().unwrap_or_default();
    let mut labels = labels();
    labels.insert(BUILDS_FOR_LABEL.to_string(), name.clone());
    labels.insert(
        "pod-security.kubernetes.io/enforce".to_string(),
        "privileged".to_string(),
    );
    // Still said, for anyone looking, of what it does that baseline wouldn't
    labels.insert("pod-security.kubernetes.io/warn".to_string(), "baseline".to_string());
    labels.insert("pod-security.kubernetes.io/audit".to_string(), "baseline".to_string());
    Namespace {
        metadata: ObjectMeta {
            name: Some(builds_namespace(&name)),
            labels: Some(labels),
            owner_references: tenant.metadata.uid.clone().map(|uid| {
                vec![OwnerReference {
                    api_version: "v1".to_string(),
                    kind: "Namespace".to_string(),
                    name,
                    uid,
                    ..Default::default()
                }]
            }),
            ..Default::default()
        },
        ..Default::default()
    }
}

/// Whether a namespace is one Cirrus made for a builder.
pub fn is_builds_namespace(labels: Option<&BTreeMap<String, String>>) -> bool {
    labels.is_some_and(|labels| labels.contains_key(BUILDS_FOR_LABEL))
}

/// A copy of a Secret's data, as Cirrus's, in another namespace.
fn copied(secret: &Secret, namespace: &str) -> Secret {
    Secret {
        metadata: ObjectMeta {
            name: secret.metadata.name.clone(),
            namespace: Some(namespace.to_string()),
            labels: Some(labels()),
            ..Default::default()
        },
        type_: secret.type_.clone(),
        data: secret.data.clone(),
        ..Default::default()
    }
}

/// The scripts and the runner's settings.
pub fn config_map(namespace: &str, cache_gib: u32) -> ConfigMap {
    ConfigMap {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(namespace.to_string()),
            labels: Some(labels()),
            ..Default::default()
        },
        data: Some(BTreeMap::from([
            ("cc-build".to_string(), CC_BUILD.to_string()),
            ("runc-nokeyring".to_string(), RUNC_WRAPPER.to_string()),
            ("config.yaml".to_string(), RUNNER_CONFIG.to_string()),
            ("buildkitd.toml".to_string(), buildkit_config(cache_gib)),
        ])),
        ..Default::default()
    }
}

fn mount(name: &str, path: &str, read_only: bool) -> VolumeMount {
    VolumeMount {
        name: name.to_string(),
        mount_path: path.to_string(),
        read_only: read_only.then_some(true),
        ..Default::default()
    }
}

fn empty_dir(name: &str) -> Volume {
    Volume {
        name: name.to_string(),
        empty_dir: Some(EmptyDirVolumeSource::default()),
        ..Default::default()
    }
}

pub(super) fn quantities(pairs: &[(&str, &str)]) -> BTreeMap<String, Quantity> {
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), Quantity(value.to_string())))
        .collect()
}

/// The builder's Deployment.
pub fn deployment(namespace: &str, forge: &BuiltinForgejo, placement: &Placement, cache_gib: u32) -> Deployment {
    let buildkit = buildkit_config(cache_gib);
    let scripts_hash = short_hash(&format!("{CC_BUILD}{RUNC_WRAPPER}{RUNNER_CONFIG}{buildkit}"), 12);
    let app_armor = if placement.profile {
        AppArmorProfile {
            type_: "Localhost".to_string(),
            localhost_profile: Some(PROFILE.to_string()),
        }
    } else {
        AppArmorProfile {
            type_: "Unconfined".to_string(),
            localhost_profile: None,
        }
    };
    let env = vec![
        EnvVar {
            name: "CC_REGISTRY".to_string(),
            value: Some(forge.registry.clone()),
            ..Default::default()
        },
        EnvVar {
            name: "CC_FORGEJO_URL".to_string(),
            value: Some(forge.api_url.clone()),
            ..Default::default()
        },
        EnvVar {
            name: "PATH".to_string(),
            value: Some("/opt/cc:/opt/tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string()),
            ..Default::default()
        },
        EnvVar {
            name: "HOME".to_string(),
            value: Some("/tmp".to_string()),
            ..Default::default()
        },
    ];

    let pod = PodSpec {
        host_users: Some(false),
        automount_service_account_token: Some(false),
        enable_service_links: Some(false),
        security_context: Some(PodSecurityContext {
            seccomp_profile: Some(SeccompProfile {
                type_: "RuntimeDefault".to_string(),
                ..Default::default()
            }),
            app_armor_profile: Some(app_armor),
            ..Default::default()
        }),
        node_selector: placement
            .build_nodes
            .then(|| BTreeMap::from([(BUILD_ROLE_LABEL.to_string(), "build".to_string())])),
        tolerations: placement.build_nodes.then(|| {
            vec![Toleration {
                key: Some(BUILDS_TAINT.to_string()),
                operator: Some("Exists".to_string()),
                effect: Some("NoSchedule".to_string()),
                ..Default::default()
            }]
        }),
        init_containers: Some(vec![Container {
            name: "tools".to_string(),
            image: Some(BUILDKIT_IMAGE.to_string()),
            command: Some(vec![
                "cp".into(),
                "/usr/bin/buildctl".into(),
                "/opt/tools/buildctl".into(),
            ]),
            volume_mounts: Some(vec![mount("tools", "/opt/tools", false)]),
            ..Default::default()
        }]),
        containers: vec![
            Container {
                name: "buildkitd".to_string(),
                image: Some(BUILDKIT_IMAGE.to_string()),
                args: Some(vec![
                    "--config".into(),
                    "/opt/cc/buildkitd.toml".into(),
                    "--addr".into(),
                    "unix:///run/buildkit/buildkitd.sock".into(),
                    "--group".into(),
                    RUNNER_UID.to_string(),
                    // Root in a user namespace counts as rootless, which
                    // this needs: the pod is the sandbox
                    "--oci-worker-no-process-sandbox".into(),
                    "--oci-worker-binary=/opt/cc/runc-nokeyring".into(),
                ]),
                security_context: Some(SecurityContext {
                    run_as_user: Some(0),
                    capabilities: Some(Capabilities {
                        add: Some(vec!["SYS_ADMIN".to_string()]),
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                resources: Some(ResourceRequirements {
                    requests: Some(quantities(&[("cpu", "250m"), ("memory", "512Mi")])),
                    limits: Some(quantities(&[("memory", "4Gi")])),
                    ..Default::default()
                }),
                volume_mounts: Some(vec![
                    mount("socket", "/run/buildkit", false),
                    mount("scripts", "/opt/cc", true),
                    mount("state", "/var/lib/buildkit", false),
                ]),
                ..Default::default()
            },
            Container {
                name: "runner".to_string(),
                image: Some(RUNNER_IMAGE.to_string()),
                command: Some(vec![
                    "forgejo-runner".into(),
                    "daemon".into(),
                    "--config".into(),
                    "/opt/cc/config.yaml".into(),
                ]),
                env: Some(env),
                security_context: Some(SecurityContext {
                    run_as_user: Some(RUNNER_UID),
                    run_as_group: Some(RUNNER_UID),
                    allow_privilege_escalation: Some(false),
                    capabilities: Some(Capabilities {
                        drop: Some(vec!["ALL".to_string()]),
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                resources: Some(ResourceRequirements {
                    requests: Some(quantities(&[("cpu", "50m"), ("memory", "64Mi")])),
                    limits: Some(quantities(&[("memory", "512Mi")])),
                    ..Default::default()
                }),
                volume_mounts: Some(vec![
                    mount("socket", "/run/buildkit", false),
                    mount("scripts", "/opt/cc", true),
                    mount("tools", "/opt/tools", true),
                    mount("registration", "/etc/cirrus-runner", true),
                    mount("connection", "/var/run/cirrus/forgejo", true),
                ]),
                ..Default::default()
            },
        ],
        volumes: Some(vec![
            empty_dir("socket"),
            empty_dir("tools"),
            // BuildKit's cache, on the node's disk, limited
            Volume {
                name: "state".to_string(),
                empty_dir: Some(EmptyDirVolumeSource {
                    size_limit: Some(Quantity(cache_limit(cache_gib))),
                    ..Default::default()
                }),
                ..Default::default()
            },
            Volume {
                name: "scripts".to_string(),
                config_map: Some(ConfigMapVolumeSource {
                    name: BUILDER.to_string(),
                    default_mode: Some(0o755),
                    ..Default::default()
                }),
                ..Default::default()
            },
            Volume {
                name: "registration".to_string(),
                secret: Some(SecretVolumeSource {
                    secret_name: Some(RUNNER_SECRET.to_string()),
                    default_mode: Some(0o444),
                    ..Default::default()
                }),
                ..Default::default()
            },
            Volume {
                name: "connection".to_string(),
                secret: Some(SecretVolumeSource {
                    secret_name: Some(CONNECTION_SECRET.to_string()),
                    default_mode: Some(0o444),
                    ..Default::default()
                }),
                ..Default::default()
            },
        ]),
        ..Default::default()
    };

    Deployment {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(namespace.to_string()),
            labels: Some(labels()),
            ..Default::default()
        },
        spec: Some(DeploymentSpec {
            replicas: Some(1),
            selector: LabelSelector {
                match_labels: Some(BTreeMap::from([(
                    "app.kubernetes.io/name".to_string(),
                    BUILDER.to_string(),
                )])),
                ..Default::default()
            },
            // One runner at a time: two would both answer for it
            strategy: Some(DeploymentStrategy {
                type_: Some("Recreate".to_string()),
                ..Default::default()
            }),
            template: PodTemplateSpec {
                metadata: Some(ObjectMeta {
                    labels: Some(labels()),
                    annotations: Some(BTreeMap::from([(
                        "cirrus.community-cloud.technology/scripts".to_string(),
                        scripts_hash,
                    )])),
                    ..Default::default()
                }),
                spec: Some(pod),
            },
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Make sure a namespace has its builds namespace, and say where
/// builds go on this cluster. Each forge's builder starts here.
pub(super) async fn ensure_namespace(
    client: &Client,
    namespace: &str,
    policies: bool,
    s3_endpoint: &str,
) -> Result<(String, Placement)> {
    let nodes = Api::<Node>::all(client.clone())
        .list(&ListParams::default())
        .await?
        .items;
    let tenant = Api::<Namespace>::all(client.clone()).get(namespace).await?;
    let builds = builds_namespace(namespace);
    Api::<Namespace>::all(client.clone())
        .patch(
            &builds,
            &PatchParams::apply("cirrus").force(),
            &Patch::Apply(&namespace_for(&tenant)),
        )
        .await?;
    // Before any builder is there to run something
    let object_store = service_address(s3_endpoint);
    ensure_policy(client, policies, network_policy(&builds, object_store.as_ref())).await?;
    Ok((builds, placement(&nodes)))
}

// The label Cilium gives every endpoint for its namespace
const NAMESPACE_LABEL: &str = "k8s:io.kubernetes.pod.namespace";

/// What every pod in a builds namespace may reach, and what may reach
/// it (CC-50).
///
/// A build runs whatever a repository's Dockerfile says, as root in its
/// own user namespace, on the pod's network: BuildKit's steps share it.
/// So the pod's policy is every build step's. Nothing connects to a
/// builder but the kubelet; a runner asks its forge for work. Going
/// out, a build gets:
///
/// - the cluster's DNS;
/// - everything outside the cluster (`world`): base images, packages,
///   and a forge somewhere else;
/// - the Gateway (Cilium's `ingress` identity), on the ports it serves
///   HTTP on, which is how a push to the cluster's own registry and its
///   token request arrive, by the public name. That's its identity even
///   where the Gateway answers on a node's own address. Cilium's Envoy
///   then asks again whether the pod may reach what the route leads to,
///   and refuses with a 403 when it may not. So the Gateway is no way
///   round this policy: the Forgejo builder's push goes through because
///   its own policy below lets it reach Forgejo, and a build asking the
///   Gateway for another namespace's application is refused, as it
///   would be asking the application itself;
/// - the cluster's object store, on its S3 port: `object_store`, its
///   namespace and port. It's published through the Gateway for anyone
///   on the internet, with keys for whatever isn't public, and a build
///   fetches from a public bucket there as it would from anywhere.
///   Envoy's second question is why this is a rule of its own: without
///   it a build is the one caller the public name refuses. Asking the
///   Service directly is let through as well, since that's the same
///   question. None when the cluster's S3 isn't a Service of its own,
///   and then builds don't reach it.
///
/// And nothing else in the cluster: not another namespace's pods, not
/// its own namespace's applications or Postgres, not the nodes'
/// kubelets, not the API server. What's outside the cluster isn't
/// limited here; that takes a list of names for each namespace, which
/// is a later piece of work.
pub fn network_policy(builds: &str, object_store: Option<&(String, String)>) -> Value {
    let mut policy = json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": BUILDS_POLICY,
            "namespace": builds,
            "labels": { MANAGED_BY.0: MANAGED_BY.1 },
        },
        "spec": {
            "description": "A build reaches DNS, the Gateway and what's outside the cluster, and nothing else in it. Written by Cirrus.",
            "endpointSelector": {},
            "ingress": [
                { "fromEntities": ["host"] },
            ],
            "egress": [
                {
                    "toEndpoints": [{
                        "matchLabels": { NAMESPACE_LABEL: "kube-system", "k8s-app": "kube-dns" },
                    }],
                    "toPorts": [{ "ports": [
                        { "port": "53", "protocol": "UDP" },
                        { "port": "53", "protocol": "TCP" },
                    ] }],
                },
                { "toEntities": ["world"] },
                {
                    "toEntities": ["ingress"],
                    "toPorts": [{ "ports": [
                        { "port": "443", "protocol": "TCP" },
                        { "port": "80", "protocol": "TCP" },
                    ] }],
                },
            ],
        },
    });
    if let Some((namespace, port)) = object_store {
        let rule = json!({
            "toEndpoints": [{
                "matchLabels": {
                    NAMESPACE_LABEL: namespace,
                    "app.kubernetes.io/name": OBJECT_STORE.0,
                    "app.kubernetes.io/component": OBJECT_STORE.1,
                },
            }],
            "toPorts": [{ "ports": [{ "port": port, "protocol": "TCP" }] }],
        });
        if let Some(egress) = policy["spec"]["egress"].as_array_mut() {
            egress.push(rule);
        }
    }
    policy
}

/// Where a URL inside the cluster goes: its Service's namespace and
/// its port, from `http://forgejo.cc-office.svc.cluster.local:3000/`.
/// None for anything that isn't a Service's own name.
pub fn service_address(url: &str) -> Option<(String, String)> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, port.to_string()),
        None => (authority, if scheme == "https" { "443" } else { "80" }.to_string()),
    };
    let mut labels = host.split('.');
    let (_service, namespace, kind) = (labels.next()?, labels.next()?, labels.next()?);
    (kind == "svc" && !namespace.is_empty() && port.parse::<u16>().is_ok()).then(|| (namespace.to_string(), port))
}

/// What the Forgejo builder may reach beside that: the cluster's own
/// Forgejo, where it is inside the cluster, for the runner's calls and
/// `cc-build`'s clone. Only its own pod, so a GitLab job in the same
/// namespace gets nothing from it.
pub fn forgejo_policy(builds: &str, forgejo_namespace: &str, port: &str) -> Value {
    json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": FORGEJO_POLICY,
            "namespace": builds,
            "labels": { MANAGED_BY.0: MANAGED_BY.1 },
        },
        "spec": {
            "description": "The Forgejo builder reaches the cluster's Forgejo, inside the cluster. Written by Cirrus.",
            "endpointSelector": { "matchLabels": { "app.kubernetes.io/name": BUILDER } },
            "egress": [{
                "toEndpoints": [{ "matchLabels": { NAMESPACE_LABEL: forgejo_namespace } }],
                "toPorts": [{ "ports": [{ "port": port, "protocol": "TCP" }] }],
            }],
        },
    })
}

/// Apply one of a builder's policies, or take it away when the cluster
/// has them turned off. A cluster without Cilium has none to write, and
/// its builders run as they did. Anything else that stops a policy
/// being written stops the builder, rather than leave a build with the
/// whole cluster in reach.
pub(super) async fn ensure_policy(client: &Client, wanted: bool, object: Value) -> Result<()> {
    let namespace = object["metadata"]["namespace"].as_str().unwrap_or_default().to_string();
    let name = object["metadata"]["name"].as_str().unwrap_or_default().to_string();
    if !wanted {
        return resources::delete_dynamic(client, &CILIUM_NETWORK_POLICY, &namespace, &name).await;
    }
    match resources::apply_dynamic(client, &CILIUM_NETWORK_POLICY, object).await {
        Ok(_) => Ok(()),
        Err(crate::error::Error::MissingService(_)) => Ok(()),
        Err(error) => Err(error),
    }
}

/// A report of a builder, from its Deployment as applied.
pub(super) fn report(applied: &Deployment, builds: String, placed: &Placement) -> BuildsReport {
    let ready = applied
        .status
        .as_ref()
        .and_then(|status| status.available_replicas)
        .unwrap_or_default()
        > 0;
    BuildsReport {
        ready,
        namespace: builds,
        placement: if placed.build_nodes { "build-node" } else { "shared" }.to_string(),
        apparmor: if placed.profile { PROFILE } else { "unconfined" }.to_string(),
        problem: None,
    }
}

/// Make sure a namespace has its builder, registering its runner the
/// first time, and say how it is.
pub async fn ensure(
    client: &Client,
    namespace: &str,
    org: &str,
    forge: &BuiltinForgejo,
    admin: &Forgejo,
    settings: &Settings,
) -> Result<BuildsReport> {
    let policies = settings.builder_policies;
    let cache_gib = settings.build_cache_gib;
    let apply = PatchParams::apply("cirrus").force();

    // Its own namespace, first, and what it may reach
    let (builds, placed) = ensure_namespace(client, namespace, policies, &settings.s3_endpoint).await?;
    let (forgejo_namespace, port) = service_address(&forge.api_url).ok_or_else(|| {
        crate::error::Error::Config(format!(
            "the cluster's Forgejo is recorded at {}, which isn't a Service's address, so its builder can't be let through to it",
            forge.api_url
        ))
    })?;
    ensure_policy(client, policies, forgejo_policy(&builds, &forgejo_namespace, &port)).await?;

    let theirs = Api::<Secret>::namespaced(client.clone(), namespace);
    let ours = Api::<Secret>::namespaced(client.clone(), &builds);

    // The namespace's token, for pushing, kept current
    if let Some(connection) = theirs.get_opt(CONNECTION_SECRET).await? {
        ours.patch(CONNECTION_SECRET, &apply, &Patch::Apply(&copied(&connection, &builds)))
            .await?;
    }

    // The registration: the one there, one carried over from a builder
    // made before it moved, or a new one
    if ours.get_opt(RUNNER_SECRET).await?.is_none() {
        let registration = match theirs.get_opt(RUNNER_SECRET).await? {
            Some(earlier) => copied(&earlier, &builds),
            None => {
                let name = super::provision::bot(namespace);
                let token = admin.runner_registration_token(org).await?;
                let runner = Forgejo::with_token(&forge.api_url, "")
                    .register_runner(&token, &name, &[&format!("{RUNS_ON}:host")])
                    .await?;
                Secret {
                    metadata: ObjectMeta {
                        name: Some(RUNNER_SECRET.to_string()),
                        namespace: Some(builds.clone()),
                        labels: Some(labels()),
                        ..Default::default()
                    },
                    data: Some(BTreeMap::from([(
                        RUNNER_KEY.to_string(),
                        ByteString(runner_file(&runner, &name, &forge.api_url).into_bytes()),
                    )])),
                    ..Default::default()
                }
            }
        };
        ours.patch(RUNNER_SECRET, &apply, &Patch::Apply(&registration)).await?;
    }

    Api::<ConfigMap>::namespaced(client.clone(), &builds)
        .patch(BUILDER, &apply, &Patch::Apply(&config_map(&builds, cache_gib)))
        .await?;
    let deployments = Api::<Deployment>::namespaced(client.clone(), &builds);
    let applied = deployments
        .patch(
            BUILDER,
            &apply,
            &Patch::Apply(&deployment(&builds, forge, &placed, cache_gib)),
        )
        .await?;

    // The builder from before it moved, now that its replacement is
    // there. The Deployment first, so two runners never answer at once
    // for long.
    remove_earlier(client, namespace).await?;

    Ok(report(&applied, builds, &placed))
}

/// Take out a builder made in the namespace itself, before builders had
/// namespaces of their own. Only what Cirrus made: each is checked for
/// its label first.
async fn remove_earlier(client: &Client, namespace: &str) -> Result<()> {
    let ours = |metadata: &ObjectMeta| {
        metadata
            .labels
            .as_ref()
            .and_then(|labels| labels.get(MANAGED_BY.0))
            .map(String::as_str)
            == Some(MANAGED_BY.1)
    };
    let gone = |result: std::result::Result<(), kube::Error>| match result {
        Ok(()) => Ok(()),
        Err(error) if is_not_found(&error) => Ok(()),
        Err(error) => Err(error),
    };
    let deployments = Api::<Deployment>::namespaced(client.clone(), namespace);
    if deployments
        .get_opt(BUILDER)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(
            deployments
                .delete(BUILDER, &DeleteParams::background())
                .await
                .map(|_| ()),
        )?;
    }
    let config_maps = Api::<ConfigMap>::namespaced(client.clone(), namespace);
    if config_maps
        .get_opt(BUILDER)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(config_maps.delete(BUILDER, &DeleteParams::default()).await.map(|_| ()))?;
    }
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    if secrets
        .get_opt(RUNNER_SECRET)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(
            secrets
                .delete(RUNNER_SECRET, &DeleteParams::default())
                .await
                .map(|_| ()),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(labels: &[(&str, &str)]) -> Node {
        Node {
            metadata: ObjectMeta {
                labels: Some(labels.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn forge() -> BuiltinForgejo {
        BuiltinForgejo {
            url: "https://git.example.org".into(),
            api_url: "http://forgejo.cc-office.svc.cluster.local:3000".into(),
            registry: "git.example.org".into(),
            admin: super::super::builtin::AdminSecret {
                namespace: "cc-office".into(),
                name: "forgejo-admin".into(),
                key: "password".into(),
                username: "forgejo-admin".into(),
            },
        }
    }

    #[test]
    fn a_builder_has_a_privileged_namespace_owned_by_the_one_it_builds_for() {
        let tenant = Namespace {
            metadata: ObjectMeta {
                name: Some("shop".into()),
                uid: Some("ns-uid".into()),
                ..Default::default()
            },
            ..Default::default()
        };
        let made = namespace_for(&tenant);
        assert_eq!(made.metadata.name.as_deref(), Some("cirrus-builds-shop"));
        let labels = made.metadata.labels.clone().unwrap();
        assert_eq!(labels[BUILDS_FOR_LABEL], "shop");
        assert_eq!(labels["pod-security.kubernetes.io/enforce"], "privileged");
        assert!(is_builds_namespace(Some(&labels)));
        assert!(!is_builds_namespace(tenant.metadata.labels.as_ref()));
        let owner = &made.metadata.owner_references.unwrap()[0];
        assert_eq!(
            (owner.kind.as_str(), owner.name.as_str(), owner.uid.as_str()),
            ("Namespace", "shop", "ns-uid")
        );
    }

    #[test]
    fn a_copied_secret_keeps_its_data_and_is_cirrus_s() {
        let secret = Secret {
            metadata: ObjectMeta {
                name: Some(RUNNER_SECRET.into()),
                namespace: Some("shop".into()),
                ..Default::default()
            },
            data: Some(BTreeMap::from([(RUNNER_KEY.to_string(), ByteString(b"x".to_vec()))])),
            ..Default::default()
        };
        let copy = copied(&secret, "cirrus-builds-shop");
        assert_eq!(copy.metadata.namespace.as_deref(), Some("cirrus-builds-shop"));
        assert_eq!(copy.data, secret.data);
        assert_eq!(copy.metadata.labels.unwrap()[MANAGED_BY.0], MANAGED_BY.1);
    }

    #[test]
    fn builds_go_to_build_nodes_and_use_the_profile_only_where_every_one_has_it() {
        let worker = node(&[]);
        let build = node(&[(BUILD_ROLE_LABEL, "build"), (PROFILE_LABEL, PROFILE)]);
        let bare = node(&[(BUILD_ROLE_LABEL, "build")]);
        assert_eq!(
            placement(std::slice::from_ref(&worker)),
            Placement {
                build_nodes: false,
                profile: false
            }
        );
        assert_eq!(
            placement(&[worker.clone(), build.clone()]),
            Placement {
                build_nodes: true,
                profile: true
            }
        );
        assert_eq!(
            placement(&[worker, build, bare]),
            Placement {
                build_nodes: true,
                profile: false
            }
        );
    }

    #[test]
    fn the_pod_is_in_a_user_namespace_with_the_default_seccomp_profile() {
        let shared = deployment(
            "team",
            &forge(),
            &Placement {
                build_nodes: false,
                profile: false,
            },
            DEFAULT_CACHE_GIB,
        );
        let pod = shared.spec.unwrap().template.spec.unwrap();
        assert_eq!(pod.host_users, Some(false));
        let security = pod.security_context.unwrap();
        assert_eq!(security.seccomp_profile.unwrap().type_, "RuntimeDefault");
        assert_eq!(security.app_armor_profile.unwrap().type_, "Unconfined");
        assert!(pod.node_selector.is_none() && pod.tolerations.is_none());
        let buildkitd = &pod.containers[0];
        assert_eq!(
            buildkitd
                .security_context
                .as_ref()
                .unwrap()
                .capabilities
                .as_ref()
                .unwrap()
                .add,
            Some(vec!["SYS_ADMIN".to_string()])
        );
        assert!(buildkitd.security_context.as_ref().unwrap().privileged.is_none());
        assert!(
            buildkitd
                .args
                .as_ref()
                .unwrap()
                .windows(2)
                .any(|pair| pair == ["--config", "/opt/cc/buildkitd.toml"])
        );
    }

    #[test]
    fn the_cache_is_limited_and_trimmed_below_the_limit() {
        let pod = deployment(
            "team",
            &forge(),
            &Placement {
                build_nodes: false,
                profile: false,
            },
            DEFAULT_CACHE_GIB,
        )
        .spec
        .unwrap()
        .template
        .spec
        .unwrap();
        let state = pod
            .volumes
            .unwrap()
            .into_iter()
            .find(|volume| volume.name == "state")
            .unwrap();
        assert_eq!(state.empty_dir.unwrap().size_limit, Some(Quantity("20Gi".to_string())));
        let settings = config_map("team", DEFAULT_CACHE_GIB).data.unwrap();
        let toml = &settings["buildkitd.toml"];
        assert!(
            toml.contains("gc = true") && toml.contains("maxUsedSpace = \"15GB\""),
            "{toml}"
        );
    }

    #[test]
    fn a_cluster_that_gives_builds_more_disk_has_the_limit_and_the_trim_follow() {
        let pod = deployment(
            "team",
            &forge(),
            &Placement {
                build_nodes: false,
                profile: false,
            },
            60,
        )
        .spec
        .unwrap()
        .template
        .spec
        .unwrap();
        let state = pod
            .volumes
            .unwrap()
            .into_iter()
            .find(|volume| volume.name == "state")
            .unwrap();
        assert_eq!(state.empty_dir.unwrap().size_limit, Some(Quantity("60Gi".to_string())));
        let toml = buildkit_config(60);
        assert!(toml.contains("maxUsedSpace = \"45GB\""), "{toml}");
        assert!(!toml.contains("@TRIM@"));
        // What BuildKit reads has to stay TOML whatever the figure
        toml::from_str::<toml::Value>(&toml).unwrap();
        // A builder restarts for it: its stamp covers the settings
        let stamp = |gib| {
            deployment(
                "team",
                &forge(),
                &Placement {
                    build_nodes: false,
                    profile: false,
                },
                gib,
            )
            .spec
            .unwrap()
            .template
            .metadata
            .unwrap()
            .annotations
        };
        assert_ne!(stamp(20), stamp(60));
    }

    #[test]
    fn on_build_nodes_it_tolerates_their_taint_and_uses_the_profile() {
        let kept = deployment(
            "team",
            &forge(),
            &Placement {
                build_nodes: true,
                profile: true,
            },
            DEFAULT_CACHE_GIB,
        );
        let pod = kept.spec.unwrap().template.spec.unwrap();
        assert_eq!(
            pod.node_selector.unwrap().get(BUILD_ROLE_LABEL).map(String::as_str),
            Some("build")
        );
        assert_eq!(pod.tolerations.unwrap()[0].key.as_deref(), Some(BUILDS_TAINT));
        let armor = pod.security_context.unwrap().app_armor_profile.unwrap();
        assert_eq!(armor.type_, "Localhost");
        assert_eq!(armor.localhost_profile.as_deref(), Some(PROFILE));
    }

    #[test]
    fn the_runner_file_is_what_forgejo_runner_reads() {
        let runner = super::super::forgejo::RegisteredRunner {
            id: "7".into(),
            uuid: "u".into(),
            token: "t".into(),
        };
        let file: serde_json::Value =
            serde_json::from_str(&runner_file(&runner, "cirrus-team", "http://forgejo:3000")).unwrap();
        assert_eq!(file["id"], 7);
        assert_eq!(file["labels"][0], "cc-build:host");
        assert_eq!(file["address"], "http://forgejo:3000");
    }

    #[test]
    fn a_build_reaches_dns_the_gateway_and_outside_and_nothing_else_in_the_cluster() {
        let made = network_policy("cirrus-builds-shop", None);
        assert_eq!(made["kind"], "CiliumNetworkPolicy");
        assert_eq!(made["metadata"]["name"], BUILDS_POLICY);
        assert_eq!(made["metadata"]["namespace"], "cirrus-builds-shop");
        // Every pod in the namespace: the builder, the runner, each job
        assert_eq!(made["spec"]["endpointSelector"], json!({}));
        // Only the kubelet comes in
        assert_eq!(made["spec"]["ingress"], json!([{ "fromEntities": ["host"] }]));

        let egress = made["spec"]["egress"].as_array().unwrap();
        // Outside the cluster and the Gateway, and no other identity:
        // not the nodes, the API server or the cluster as a whole
        let entities: Vec<String> = egress
            .iter()
            .flat_map(|rule| rule["toEntities"].as_array().cloned().unwrap_or_default())
            .filter_map(|entity| entity.as_str().map(str::to_string))
            .collect();
        assert_eq!(entities, ["world", "ingress"]);
        // The Gateway on its HTTP ports alone
        let gateway = egress
            .iter()
            .find(|rule| rule["toEntities"] == json!(["ingress"]))
            .unwrap();
        assert_eq!(
            gateway["toPorts"][0]["ports"],
            json!([{ "port": "443", "protocol": "TCP" }, { "port": "80", "protocol": "TCP" }])
        );
        // The only pods it names are the cluster's DNS, on 53
        let endpoints: Vec<&Value> = egress.iter().filter(|rule| rule.get("toEndpoints").is_some()).collect();
        assert_eq!(endpoints.len(), 1);
        assert_eq!(
            endpoints[0]["toEndpoints"],
            json!([{ "matchLabels": { "k8s:io.kubernetes.pod.namespace": "kube-system", "k8s-app": "kube-dns" } }])
        );
        assert_eq!(
            endpoints[0]["toPorts"][0]["ports"],
            json!([{ "port": "53", "protocol": "UDP" }, { "port": "53", "protocol": "TCP" }])
        );
    }

    #[test]
    fn a_build_reaches_the_object_store_s_s3_port_and_no_other_part_of_it() {
        let store = service_address("http://seaweed-s3.seaweedfs.svc:8333");
        let made = network_policy("cirrus-builds-shop", store.as_ref());
        let egress = made["spec"]["egress"].as_array().unwrap();

        // One more rule than without, and the rest as they were
        let without = network_policy("cirrus-builds-shop", None);
        assert_eq!(egress.len(), without["spec"]["egress"].as_array().unwrap().len() + 1);
        assert_eq!(
            egress[..egress.len() - 1],
            without["spec"]["egress"].as_array().unwrap()[..]
        );

        // The S3 gateway's pods alone, not the filer, the master or the
        // volume servers beside them, and on the one port
        let rule = egress.last().unwrap();
        assert_eq!(
            rule["toEndpoints"],
            json!([{ "matchLabels": {
                "k8s:io.kubernetes.pod.namespace": "seaweedfs",
                "app.kubernetes.io/name": "seaweedfs",
                "app.kubernetes.io/component": "s3",
            } }])
        );
        assert_eq!(
            rule["toPorts"],
            json!([{ "ports": [{ "port": "8333", "protocol": "TCP" }] }])
        );
        assert!(rule.get("toEntities").is_none());

        // An S3 that isn't a Service in the cluster is outside it
        // already, and gets no rule
        assert_eq!(service_address("https://s3.example.test"), None);
    }

    #[test]
    fn only_the_forgejo_builder_reaches_forgejo_and_only_on_its_port() {
        let made = forgejo_policy("cirrus-builds-shop", "cc-office", "3000");
        assert_eq!(made["metadata"]["name"], FORGEJO_POLICY);
        assert_eq!(
            made["spec"]["endpointSelector"],
            json!({ "matchLabels": { "app.kubernetes.io/name": BUILDER } })
        );
        assert_eq!(
            made["spec"]["egress"],
            json!([{
                "toEndpoints": [{ "matchLabels": { "k8s:io.kubernetes.pod.namespace": "cc-office" } }],
                "toPorts": [{ "ports": [{ "port": "3000", "protocol": "TCP" }] }],
            }])
        );
        // Nothing about who reaches it: the namespace's policy says
        assert!(made["spec"].get("ingress").is_none());
    }

    #[test]
    fn a_service_s_address_gives_its_namespace_and_port() {
        let found = |url: &str| service_address(url);
        assert_eq!(
            found("http://forgejo.cc-office.svc.cluster.local:3000/"),
            Some(("cc-office".to_string(), "3000".to_string()))
        );
        assert_eq!(
            found("http://forgejo.cc-office.svc:3000"),
            Some(("cc-office".to_string(), "3000".to_string()))
        );
        assert_eq!(
            found("https://git.tools.svc/api/v1"),
            Some(("tools".to_string(), "443".to_string()))
        );
        assert_eq!(
            found("http://git.tools.svc"),
            Some(("tools".to_string(), "80".to_string()))
        );
        // Not a Service's own name, so nothing can be said of where it is
        assert_eq!(found("https://git.example.org"), None);
        assert_eq!(found("http://forgejo:3000"), None);
        assert_eq!(found("http://forgejo.cc-office.svc:http/"), None);
        assert_eq!(found("forgejo.cc-office.svc:3000"), None);
    }
}
