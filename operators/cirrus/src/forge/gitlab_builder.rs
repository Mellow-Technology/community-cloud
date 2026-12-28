//! @file
//! A namespace's GitLab builder: a GitLab Runner for projects on a
//! GitLab somewhere else, which runs each job in a pod of its own.
//!
//! It's GitLab Runner's Kubernetes executor, the usual way to run one
//! on a cluster, in the same place as the builder for the cluster's own
//! Forgejo (./builder.rs): the namespace's builds namespace,
//! `cirrus-builds-<namespace>`, which is Cirrus's alone. The runner is
//! one unprivileged Deployment there, `cirrus-gitlab-builder`. It asks
//! GitLab for jobs and makes a pod for each, in the builds namespace,
//! which goes when the job ends.
//!
//! A job's pod is sandboxed the way the Forgejo builder is
//! (docs/builds.md has the reasoning), from the runner's settings, which
//! a job can't change:
//!
//! - **a user namespace** (`host_users = false`), so root in the pod,
//!   and the `SYS_ADMIN` BuildKit needs, reach only the pod's own;
//! - **the capabilities a container has by default**, and `SYS_ADMIN`.
//!   GitLab Runner takes `NET_RAW` out of the default set, and
//!   BuildKit gives each build step that set, which it can only do
//!   while holding all of it, so it's asked for back by name;
//! - **the runtime's default seccomp profile**, and never privileged;
//! - **AppArmor:** the `cc-buildkit` profile on build nodes that have
//!   it, off elsewhere;
//! - **placement:** on build nodes when the cluster has any;
//! - **no Kubernetes token** in the pod.
//!
//! A job that names no image runs in BuildKit's, with Cirrus's scripts
//! at /opt/cc. `sh /opt/cc/cc-build` there builds the Dockerfile and
//! pushes the image to the project's own registry tagged with the
//! commit; the pipeline succeeding is what tells Cirrus (./gitlab.rs).
//! Other jobs can name any image, as on any GitLab runner, and get the
//! same sandbox.
//!
//! No pod there is privileged, so there's no Docker in Docker. A job
//! that wants `docker buildx` (a bake file, say) has BuildKit beside it
//! instead, as a service started with `sh /opt/cc/cc-buildkitd`, and
//! runs `sh /opt/cc/cc-buildx` first, which points buildx at it. A
//! job's services share its pod, so they share its sandbox.
//!
//! Cirrus is no administrator of that GitLab, as it is of the cluster's
//! Forgejo, so it can't make the runner there itself. Someone makes one
//! in GitLab, for a group or a project, and puts what GitLab gives them
//! in a Secret in the namespace, `cirrus-gitlab-runner`:
//!
//! - `token`: the runner's authentication token (it starts "glrt-");
//! - `url`: the GitLab, https://gitlab.com when left out.
//!
//! That Secret is the switch. While it's there the namespace has a
//! GitLab builder; taking it away takes the builder away. A runner made
//! that way needs no registering: the token is the registration,
//! written into GitLab Runner's settings, which are kept as a Secret in
//! the builds namespace since the token is in them. A job's pod isn't
//! given them.
//!
//! The runner's tags are set in GitLab when it's made, not here. The
//! job Meteorologist commits asks for `cc-build`, so that's the tag to
//! give it.
//!
//! To make pods the runner has a ServiceAccount, bound in the builds
//! namespace alone to the ClusterRole `cirrus-gitlab-runner`
//! (k8s/operators/cirrus/Cirrus.rbac.yaml): pods, and the Secrets and
//! Services the executor makes for a job.

use std::collections::BTreeMap;
use std::time::Duration;

use k8s_openapi::ByteString;
use k8s_openapi::api::apps::v1::{Deployment, DeploymentSpec, DeploymentStrategy};
use k8s_openapi::api::core::v1::{
    Capabilities, ConfigMap, Container, EnvVar, PodSecurityContext, PodSpec, PodTemplateSpec, ResourceRequirements,
    SeccompProfile, Secret, SecretVolumeSource, SecurityContext, ServiceAccount, Volume, VolumeMount,
};
use k8s_openapi::api::rbac::v1::{RoleBinding, RoleRef, Subject};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::LabelSelector;
use kube::api::{DeleteParams, ObjectMeta, Patch, PatchParams};
use kube::{Api, Client};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::builder::{self, BUILDKIT_IMAGE, BuildsReport, Placement};
use super::provision::MANAGED_BY;
use crate::error::{Error, Result};
use crate::naming::{builds_namespace, short_hash};
use crate::offerings::policy::CILIUM_NETWORK_POLICY;
use crate::resources::is_not_found;
use crate::settings::Settings;

/// The Secret someone makes in a namespace to give it a GitLab
/// builder, and its keys.
pub const RUNNER_SECRET: &str = "cirrus-gitlab-runner";
pub const TOKEN_KEY: &str = "token";
pub const URL_KEY: &str = "url";

/// The builder: its Deployment, ServiceAccount and RoleBinding, its
/// scripts' ConfigMap, and the Secret with GitLab Runner's settings,
/// all in the builds namespace.
pub const BUILDER: &str = "cirrus-gitlab-builder";

/// What the runner may do in its builds namespace, as the installer
/// makes it (k8s/operators/cirrus/Cirrus.rbac.yaml).
pub const RUNNER_ROLE: &str = "cirrus-gitlab-runner";

// The runner's own network policy, beside the builds namespace's
pub const RUNNER_POLICY: &str = "cirrus-gitlab-runner";

/// Where a job finds Cirrus's scripts, and so how it runs a build.
pub const SCRIPTS_PATH: &str = "/opt/cc";

// The runner runs as this user rather than root. Nothing in its image
// has to be its own: it writes only under /tmp.
const RUNNER_UID: i64 = 1000;

// How many jobs run at once, each in a pod of up to 4 GiB
const CONCURRENT: u32 = 2;
const CONFIG_KEY: &str = "config.toml";

/// The tag a job asks for, as Meteorologist's .gitlab-ci.yml does. Set
/// on the runner in GitLab, by whoever makes it.
pub const RUNS_ON: &str = "cc-build";

const DEFAULT_URL: &str = "https://gitlab.com";

// GitLab Runner, pinned. 19.6 is the first that can put a job's pod
// in a user namespace.
pub const RUNNER_IMAGE: &str = "gitlab/gitlab-runner:alpine-v19.6.2";

const CC_BUILD: &str = include_str!("builder/cc-build-gitlab");
const CC_BUILDKITD: &str = include_str!("builder/cc-buildkitd");
const CC_BUILDX: &str = include_str!("builder/cc-buildx");
const RUNC_WRAPPER: &str = include_str!("builder/runc-nokeyring");

// GitLab is asked whether it knows the token before a runner is
// started with it. Not long: it's asked again in a few minutes.
const VERIFY_TIMEOUT: Duration = Duration::from_secs(15);

/// What the capabilities report says about a namespace's GitLab
/// builder.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitLabBuilderReport {
    /// The GitLab its runner answers to
    pub url: String,
    /// The tag its jobs ask for
    pub tag: String,
    pub builds: BuildsReport,
}

/// What the namespace's Secret says: the GitLab, and the runner's
/// token for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Registration {
    pub url: String,
    pub token: String,
}

fn text(secret: &Secret, key: &str) -> Option<String> {
    let value = secret.data.as_ref()?.get(key)?;
    let text = String::from_utf8(value.0.clone()).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// Read the namespace's Secret, refusing what GitLab Runner couldn't
/// use, with what to put there instead.
pub fn registration(secret: &Secret) -> Result<Registration> {
    let token = text(secret, TOKEN_KEY).ok_or_else(|| {
        Error::Config(format!(
            "the Secret {RUNNER_SECRET} has no \"{TOKEN_KEY}\": it's the runner authentication token GitLab \
             shows when a runner is made, starting \"glrt-\""
        ))
    })?;
    let url = text(secret, URL_KEY).unwrap_or_else(|| DEFAULT_URL.to_string());
    let url = url.trim_end_matches('/').to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(Error::Config(format!(
            "\"{URL_KEY}\" in the Secret {RUNNER_SECRET} isn't an address: it should be the GitLab's, such as \
             {DEFAULT_URL}"
        )));
    }
    // Both go into a file as quoted text
    if url.chars().chain(token.chars()).any(char::is_control) {
        return Err(Error::Config(format!(
            "the Secret {RUNNER_SECRET} has a line break or control character in its \"{TOKEN_KEY}\" or \
             \"{URL_KEY}\""
        )));
    }
    Ok(Registration { url, token })
}

/// Text as TOML writes it between double quotes.
fn toml_string(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}

/// GitLab Runner's settings: one runner, each job in a pod in the
/// builds namespace, sandboxed and placed as the Forgejo builder is.
pub fn config_toml(
    registration: &Registration,
    name: &str,
    builds: &str,
    placement: &Placement,
    cache_gib: u32,
) -> String {
    let cache_limit = builder::cache_limit(cache_gib);
    let mut lines = vec![
        "# Made by Cirrus (operators/cirrus/src/forge/gitlab_builder.rs) from the".to_string(),
        format!("# Secret {RUNNER_SECRET} in the namespace this builds for."),
        format!("concurrent = {CONCURRENT}"),
        "check_interval = 5".to_string(),
        String::new(),
        "[[runners]]".to_string(),
        format!("  name = {}", toml_string(name)),
        format!("  url = {}", toml_string(&registration.url)),
        format!("  token = {}", toml_string(&registration.token)),
        "  executor = \"kubernetes\"".to_string(),
        "  [runners.kubernetes]".to_string(),
        format!("    namespace = {}", toml_string(builds)),
        "    # What a job that names no image runs in: where cc-build works".to_string(),
        format!("    image = {}", toml_string(BUILDKIT_IMAGE)),
        "    # Root in the pod is nobody on the node, so SYS_ADMIN, which".to_string(),
        "    # BuildKit mounts each step's filesystem with, reaches only the pod".to_string(),
        "    host_users = false".to_string(),
        "    privileged = false".to_string(),
        "    # NET_RAW is one a container has by default and GitLab Runner".to_string(),
        "    # takes away. BuildKit gives each build step the default set,".to_string(),
        "    # and can't give one it doesn't hold: every RUN fails with".to_string(),
        "    # \"unable to apply caps\" without it".to_string(),
        "    cap_add = [\"SYS_ADMIN\", \"NET_RAW\"]".to_string(),
        "    automount_service_account_token = false".to_string(),
        "    cpu_request = \"250m\"".to_string(),
        "    memory_request = \"512Mi\"".to_string(),
        "    memory_limit = \"4Gi\"".to_string(),
        format!("    ephemeral_storage_limit = {}", toml_string(&cache_limit)),
        "    helper_cpu_request = \"50m\"".to_string(),
        "    helper_memory_request = \"64Mi\"".to_string(),
        "    helper_memory_limit = \"512Mi\"".to_string(),
        "    [runners.kubernetes.pod_security_context.seccomp_profile]".to_string(),
        "      type = \"RuntimeDefault\"".to_string(),
        "    [runners.kubernetes.pod_security_context.app_armor_profile]".to_string(),
    ];
    if placement.profile {
        lines.push("      type = \"Localhost\"".to_string());
        lines.push(format!("      localhost_profile = {}", toml_string(builder::PROFILE)));
    } else {
        lines.push("      type = \"Unconfined\"".to_string());
    }
    if placement.build_nodes {
        lines.push("    [runners.kubernetes.node_selector]".to_string());
        lines.push(format!("      {} = \"build\"", toml_string(builder::BUILD_ROLE_LABEL)));
        lines.push("    [runners.kubernetes.node_tolerations]".to_string());
        lines.push(format!(
            "      {} = \"NoSchedule\"",
            toml_string(&format!("{}=true", builder::BUILDS_TAINT))
        ));
    }
    lines.extend([
        "    # cc-build, and what it starts BuildKit with".to_string(),
        "    [[runners.kubernetes.volumes.config_map]]".to_string(),
        format!("      name = {}", toml_string(BUILDER)),
        format!("      mount_path = {}", toml_string(SCRIPTS_PATH)),
        "      read_only = true".to_string(),
        "    # BuildKit's layers, on the node's disk: it can't stack them on".to_string(),
        "    # the container's own filesystem".to_string(),
        "    [[runners.kubernetes.volumes.empty_dir]]".to_string(),
        "      name = \"buildkit\"".to_string(),
        "      mount_path = \"/var/lib/buildkit\"".to_string(),
        format!("      size_limit = {}", toml_string(&cache_limit)),
        String::new(),
    ]);
    lines.join("\n")
}

/// The Secret with GitLab Runner's settings, in the builds namespace.
pub fn config_secret(builds: &str, config: &str) -> Secret {
    Secret {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(builds.to_string()),
            labels: Some(builder::labels_for(BUILDER)),
            ..Default::default()
        },
        data: Some(BTreeMap::from([(
            CONFIG_KEY.to_string(),
            ByteString(config.as_bytes().to_vec()),
        )])),
        ..Default::default()
    }
}

/// The scripts a job's pod is given, and BuildKit's settings.
pub fn config_map(builds: &str, cache_gib: u32) -> ConfigMap {
    ConfigMap {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(builds.to_string()),
            labels: Some(builder::labels_for(BUILDER)),
            ..Default::default()
        },
        data: Some(BTreeMap::from([
            ("cc-build".to_string(), CC_BUILD.to_string()),
            ("cc-buildkitd".to_string(), CC_BUILDKITD.to_string()),
            ("cc-buildx".to_string(), CC_BUILDX.to_string()),
            ("runc-nokeyring".to_string(), RUNC_WRAPPER.to_string()),
            ("buildkitd.toml".to_string(), builder::buildkit_config(cache_gib)),
        ])),
        ..Default::default()
    }
}

/// Who the runner is to Kubernetes.
pub fn service_account(builds: &str) -> ServiceAccount {
    ServiceAccount {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(builds.to_string()),
            labels: Some(builder::labels_for(BUILDER)),
            ..Default::default()
        },
        // Only the runner's own pod asks for its token
        automount_service_account_token: Some(false),
        ..Default::default()
    }
}

/// What it may do: make jobs' pods, in its builds namespace and nowhere
/// else.
pub fn role_binding(builds: &str) -> RoleBinding {
    RoleBinding {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(builds.to_string()),
            labels: Some(builder::labels_for(BUILDER)),
            ..Default::default()
        },
        role_ref: RoleRef {
            api_group: "rbac.authorization.k8s.io".to_string(),
            kind: "ClusterRole".to_string(),
            name: RUNNER_ROLE.to_string(),
        },
        subjects: Some(vec![Subject {
            kind: "ServiceAccount".to_string(),
            name: BUILDER.to_string(),
            namespace: Some(builds.to_string()),
            ..Default::default()
        }]),
    }
}

/// The runner's Deployment. It builds nothing itself, so it's an
/// ordinary unprivileged pod, on any node. `config` is its settings, so
/// that a changed token or placement starts it again with them.
pub fn deployment(builds: &str, config: &str) -> Deployment {
    let env = |name: &str, value: &str| EnvVar {
        name: name.to_string(),
        value: Some(value.to_string()),
        ..Default::default()
    };
    let pod = PodSpec {
        service_account_name: Some(BUILDER.to_string()),
        // For making jobs' pods
        automount_service_account_token: Some(true),
        enable_service_links: Some(false),
        security_context: Some(PodSecurityContext {
            run_as_non_root: Some(true),
            seccomp_profile: Some(SeccompProfile {
                type_: "RuntimeDefault".to_string(),
                ..Default::default()
            }),
            ..Default::default()
        }),
        containers: vec![Container {
            name: "runner".to_string(),
            image: Some(RUNNER_IMAGE.to_string()),
            // The image's entrypoint expects to be root. The work
            // directory is made first, since GitLab Runner won't start
            // without it, and the settings are copied to where it can
            // write: it keeps an id of its own beside them.
            command: Some(vec![
                "/bin/sh".into(),
                "-c".into(),
                "mkdir -p /tmp/work /tmp/runner && cp /etc/cirrus-runner/config.toml /tmp/runner/config.toml && \
                 exec gitlab-runner run --config /tmp/runner/config.toml --working-directory /tmp/work"
                    .into(),
            ]),
            env: Some(vec![env("HOME", "/tmp")]),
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
                requests: Some(builder::quantities(&[("cpu", "50m"), ("memory", "64Mi")])),
                limits: Some(builder::quantities(&[("memory", "512Mi")])),
                ..Default::default()
            }),
            volume_mounts: Some(vec![VolumeMount {
                name: "settings".to_string(),
                mount_path: "/etc/cirrus-runner".to_string(),
                read_only: Some(true),
                ..Default::default()
            }]),
            ..Default::default()
        }],
        volumes: Some(vec![Volume {
            name: "settings".to_string(),
            secret: Some(SecretVolumeSource {
                secret_name: Some(BUILDER.to_string()),
                default_mode: Some(0o444),
                ..Default::default()
            }),
            ..Default::default()
        }]),
        ..Default::default()
    };
    let labels = builder::labels_for(BUILDER);
    Deployment {
        metadata: ObjectMeta {
            name: Some(BUILDER.to_string()),
            namespace: Some(builds.to_string()),
            labels: Some(labels.clone()),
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
                    labels: Some(labels),
                    annotations: Some(BTreeMap::from([(
                        "cirrus.community-cloud.technology/settings".to_string(),
                        short_hash(config, 12),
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

/// Ask GitLab whether it knows the runner's token. A token it refuses
/// is said so here, rather than left for the runner's log.
async fn verify(registration: &Registration) -> Result<()> {
    crate::install_crypto_provider();
    // The GitLab is whatever the namespace's Secret names
    let http = crate::outbound::client()
        .timeout(VERIFY_TIMEOUT)
        .build()
        .expect("a reqwest client builds");
    let request = http
        .post(format!("{}/api/v4/runners/verify", registration.url))
        .json(&json!({ "token": registration.token }));
    let response = crate::outbound::send(request)
        .await
        .map_err(|error| Error::Forge(format!("couldn't reach {}: {error}", registration.url)))?;
    match response.status() {
        status if status.is_success() => Ok(()),
        StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => Err(Error::Config(format!(
            "{} doesn't know the runner token in the Secret {RUNNER_SECRET}: it should be the runner \
             authentication token (starting \"glrt-\") GitLab shows when the runner is made, and the runner \
             mustn't have been deleted since",
            registration.url
        ))),
        status => Err(Error::Forge(format!(
            "{} answered {status} when asked about the runner token",
            registration.url
        ))),
    }
}

/// Make sure a namespace has its GitLab builder if it has the Secret
/// for one, and hasn't if it hasn't. Says how the builder is, or
/// nothing when the namespace hasn't asked for one.
pub async fn ensure(client: &Client, settings: &Settings, namespace: &str) -> Option<GitLabBuilderReport> {
    let wanted = match Api::<Secret>::namespaced(client.clone(), namespace)
        .get_opt(RUNNER_SECRET)
        .await
    {
        Ok(wanted) => wanted,
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't read the namespace's GitLab runner Secret");
            return None;
        }
    };
    let Some(secret) = wanted else {
        if let Err(error) = remove(client, namespace).await {
            tracing::warn!(%namespace, %error, "couldn't take the namespace's GitLab builder out");
        }
        return None;
    };
    let mut report = GitLabBuilderReport {
        url: text(&secret, URL_KEY).unwrap_or_else(|| DEFAULT_URL.to_string()),
        tag: RUNS_ON.to_string(),
        builds: BuildsReport::default(),
    };
    match build(client, namespace, &secret, settings).await {
        Ok((url, builds)) => {
            report.url = url;
            report.builds = builds;
        }
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't set the namespace's GitLab builder up");
            report.builds.problem = Some(error.to_string());
        }
    }
    Some(report)
}

/// What the runner may reach beside what every pod in a builds
/// namespace may (builder::network_policy): the API server, which it
/// makes each job's pod through. Only the runner's own pod, by its
/// label, which a job's pod doesn't carry: a job has no business there
/// and no token to use if it had.
pub fn runner_policy(builds: &str) -> serde_json::Value {
    serde_json::json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": RUNNER_POLICY,
            "namespace": builds,
            "labels": { MANAGED_BY.0: MANAGED_BY.1 },
        },
        "spec": {
            "description": "The GitLab runner reaches the API server, to make each job's pod. Written by Cirrus.",
            "endpointSelector": { "matchLabels": { "app.kubernetes.io/name": BUILDER } },
            "egress": [{ "toEntities": ["kube-apiserver"] }],
        },
    })
}

async fn build(
    client: &Client,
    namespace: &str,
    secret: &Secret,
    settings: &Settings,
) -> Result<(String, BuildsReport)> {
    let policies = settings.builder_policies;
    let registration = registration(secret)?;
    verify(&registration).await?;

    let apply = PatchParams::apply("cirrus").force();
    let (builds, placed) = builder::ensure_namespace(client, namespace, policies, &settings.s3_endpoint).await?;
    builder::ensure_policy(client, policies, runner_policy(&builds)).await?;
    let cache_gib = settings.build_cache_gib;
    let config = config_toml(
        &registration,
        &format!("cirrus-{namespace}"),
        &builds,
        &placed,
        cache_gib,
    );
    Api::<ServiceAccount>::namespaced(client.clone(), &builds)
        .patch(BUILDER, &apply, &Patch::Apply(&service_account(&builds)))
        .await?;
    Api::<RoleBinding>::namespaced(client.clone(), &builds)
        .patch(BUILDER, &apply, &Patch::Apply(&role_binding(&builds)))
        .await?;
    Api::<Secret>::namespaced(client.clone(), &builds)
        .patch(BUILDER, &apply, &Patch::Apply(&config_secret(&builds, &config)))
        .await?;
    Api::<ConfigMap>::namespaced(client.clone(), &builds)
        .patch(BUILDER, &apply, &Patch::Apply(&config_map(&builds, cache_gib)))
        .await?;
    let applied = Api::<Deployment>::namespaced(client.clone(), &builds)
        .patch(BUILDER, &apply, &Patch::Apply(&deployment(&builds, &config)))
        .await?;
    Ok((registration.url, builder::report(&applied, builds, &placed)))
}

/// Take a namespace's GitLab builder out, when there is one. Only what
/// Cirrus made: each is checked for its label first. A job running then
/// is left to end; its pod goes when the job does, or with the
/// namespace. The builds
/// namespace stays, for a Forgejo builder or the next GitLab one, and
/// goes with the namespace it builds for.
async fn remove(client: &Client, namespace: &str) -> Result<()> {
    let builds = builds_namespace(namespace);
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
    // The Deployment is what says there's one at all
    let deployments = Api::<Deployment>::namespaced(client.clone(), &builds);
    let Some(found) = deployments.get_opt(BUILDER).await? else {
        return Ok(());
    };
    if !ours(&found.metadata) {
        return Ok(());
    }
    gone(
        deployments
            .delete(BUILDER, &DeleteParams::background())
            .await
            .map(|_| ()),
    )?;
    // With the runner gone, nothing is left for its policy to select
    crate::resources::delete_dynamic(client, &CILIUM_NETWORK_POLICY, &builds, RUNNER_POLICY).await?;
    let secrets = Api::<Secret>::namespaced(client.clone(), &builds);
    if secrets
        .get_opt(BUILDER)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(secrets.delete(BUILDER, &DeleteParams::default()).await.map(|_| ()))?;
    }
    let config_maps = Api::<ConfigMap>::namespaced(client.clone(), &builds);
    if config_maps
        .get_opt(BUILDER)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(config_maps.delete(BUILDER, &DeleteParams::default()).await.map(|_| ()))?;
    }
    let bindings = Api::<RoleBinding>::namespaced(client.clone(), &builds);
    if bindings
        .get_opt(BUILDER)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(bindings.delete(BUILDER, &DeleteParams::default()).await.map(|_| ()))?;
    }
    let accounts = Api::<ServiceAccount>::namespaced(client.clone(), &builds);
    if accounts
        .get_opt(BUILDER)
        .await?
        .is_some_and(|found| ours(&found.metadata))
    {
        gone(accounts.delete(BUILDER, &DeleteParams::default()).await.map(|_| ()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secret(pairs: &[(&str, &str)]) -> Secret {
        Secret {
            data: Some(
                pairs
                    .iter()
                    .map(|(key, value)| (key.to_string(), ByteString(value.as_bytes().to_vec())))
                    .collect(),
            ),
            ..Default::default()
        }
    }

    fn shared() -> Placement {
        Placement {
            build_nodes: false,
            profile: false,
        }
    }

    #[test]
    fn the_secret_names_the_gitlab_or_means_gitlab_com() {
        let read = registration(&secret(&[("token", " glrt-abc\n")])).unwrap();
        assert_eq!(read.url, "https://gitlab.com");
        assert_eq!(read.token, "glrt-abc");
        let own = registration(&secret(&[("token", "glrt-abc"), ("url", "https://git.example.org/")])).unwrap();
        assert_eq!(own.url, "https://git.example.org");
    }

    #[test]
    fn a_secret_gitlab_runner_couldnt_use_is_refused_with_why() {
        let no_token = registration(&secret(&[("url", "https://git.example.org")])).unwrap_err();
        assert!(no_token.to_string().contains("glrt-"));
        let no_scheme = registration(&secret(&[("token", "glrt-abc"), ("url", "git.example.org")])).unwrap_err();
        assert!(no_scheme.to_string().contains("isn't an address"));
        assert!(registration(&secret(&[("token", "glrt-a\nb")])).is_err());
    }

    fn settings(placement: &Placement) -> String {
        config_toml(
            &Registration {
                url: "https://git.example.org".into(),
                token: "glrt-a\"b\\c".into(),
            },
            "cirrus-shop",
            "cirrus-builds-shop",
            placement,
            builder::DEFAULT_CACHE_GIB,
        )
    }

    #[test]
    fn the_settings_are_one_kubernetes_runner_with_the_token_quoted() {
        let config = settings(&shared());
        assert!(config.contains("executor = \"kubernetes\""));
        assert!(config.contains("namespace = \"cirrus-builds-shop\""));
        assert!(config.contains("url = \"https://git.example.org\""));
        assert!(config.contains(r#"token = "glrt-a\"b\\c""#));
        assert_eq!(config.matches("[[runners]]").count(), 1);
    }

    #[test]
    fn a_jobs_pod_is_sandboxed_as_the_forgejo_builder_is() {
        let config = settings(&shared());
        assert!(config.contains("host_users = false"));
        assert!(config.contains("privileged = false"));
        // NET_RAW too: the runner drops it unless asked, and BuildKit
        // can't start a build step without the whole default set
        assert!(config.contains("cap_add = [\"SYS_ADMIN\", \"NET_RAW\"]"));
        assert!(config.contains("automount_service_account_token = false"));
        assert!(config.contains("seccomp_profile]\n      type = \"RuntimeDefault\""));
        assert!(config.contains("app_armor_profile]\n      type = \"Unconfined\""));
        assert!(!config.contains("node_selector"));
        // Nothing a job could turn the sandbox off with
        assert!(!config.contains("overwrite_allowed"));
    }

    #[test]
    fn on_build_nodes_jobs_go_there_under_the_profile() {
        let config = settings(&Placement {
            build_nodes: true,
            profile: true,
        });
        assert!(config.contains("type = \"Localhost\"\n      localhost_profile = \"cc-buildkit\""));
        assert!(config.contains("node_selector]\n      \"node-role.kubernetes.io/build\" = \"build\""));
        assert!(
            config.contains("node_tolerations]\n      \"community-cloud.technology/builds=true\" = \"NoSchedule\"")
        );
    }

    #[test]
    fn a_job_is_given_the_scripts_buildkit_s_image_and_room_for_its_layers() {
        let config = settings(&shared());
        assert!(config.contains(&format!("image = \"{BUILDKIT_IMAGE}\"")));
        assert!(
            config.contains(
                "volumes.config_map]]\n      name = \"cirrus-gitlab-builder\"\n      mount_path = \"/opt/cc\""
            )
        );
        assert!(config.contains("mount_path = \"/var/lib/buildkit\"\n      size_limit = \"20Gi\""));
        assert!(config.contains("memory_limit = \"4Gi\""));
        assert!(config.contains("ephemeral_storage_limit = \"20Gi\""));
    }

    #[test]
    fn a_job_gets_the_disk_the_cluster_gives_builds() {
        let config = config_toml(
            &Registration {
                url: "https://git.example.org".into(),
                token: "glrt-abc".into(),
            },
            "cirrus-shop",
            "cirrus-builds-shop",
            &shared(),
            60,
        );
        assert!(config.contains("mount_path = \"/var/lib/buildkit\"\n      size_limit = \"60Gi\""));
        assert!(config.contains("ephemeral_storage_limit = \"60Gi\""));
        let scripts = config_map("cirrus-builds-shop", 60).data.unwrap();
        assert!(scripts["buildkitd.toml"].contains("maxUsedSpace = \"45GB\""));
    }

    #[test]
    fn the_settings_are_toml() {
        for placement in [
            shared(),
            Placement {
                build_nodes: true,
                profile: true,
            },
        ] {
            let parsed: toml::Value = toml::from_str(&settings(&placement)).unwrap();
            let runner = &parsed["runners"][0];
            assert_eq!(runner["token"].as_str(), Some("glrt-a\"b\\c"));
            assert_eq!(runner["kubernetes"]["host_users"].as_bool(), Some(false));
        }
    }

    #[test]
    fn the_runner_itself_is_unprivileged_and_reads_its_settings_from_the_secret() {
        let made = deployment("cirrus-builds-shop", "config");
        assert_eq!(made.metadata.name.as_deref(), Some(BUILDER));
        let pod = made.spec.unwrap().template.spec.unwrap();
        assert_eq!(pod.service_account_name.as_deref(), Some(BUILDER));
        assert_eq!(pod.security_context.clone().unwrap().run_as_non_root, Some(true));
        assert_eq!(pod.node_selector, None);
        let runner = &pod.containers[0];
        assert_eq!(runner.image.as_deref(), Some(RUNNER_IMAGE));
        let security = runner.security_context.clone().unwrap();
        assert_eq!(security.allow_privilege_escalation, Some(false));
        let capabilities = security.capabilities.unwrap();
        assert_eq!(capabilities.drop, Some(vec!["ALL".to_string()]));
        assert_eq!(capabilities.add, None);
        let volumes = pod.volumes.unwrap();
        assert_eq!(volumes[0].secret.clone().unwrap().secret_name.as_deref(), Some(BUILDER));
    }

    #[test]
    fn the_runner_may_make_pods_in_its_builds_namespace_alone() {
        let binding = role_binding("cirrus-builds-shop");
        assert_eq!(binding.metadata.namespace.as_deref(), Some("cirrus-builds-shop"));
        assert_eq!(
            (binding.role_ref.kind.as_str(), binding.role_ref.name.as_str()),
            ("ClusterRole", RUNNER_ROLE)
        );
        let subject = &binding.subjects.unwrap()[0];
        assert_eq!(subject.name, BUILDER);
        assert_eq!(subject.namespace.as_deref(), Some("cirrus-builds-shop"));
    }

    #[test]
    fn changed_settings_start_the_runner_again() {
        let stamp = |config: &str| {
            deployment("cirrus-builds-shop", config)
                .spec
                .unwrap()
                .template
                .metadata
                .unwrap()
                .annotations
                .unwrap()
        };
        assert_ne!(stamp("one"), stamp("two"));
        assert_eq!(stamp("one"), stamp("one"));
    }

    #[test]
    fn its_scripts_build_with_buildkit_and_push_to_the_projects_registry() {
        let scripts = config_map("cirrus-builds-shop", builder::DEFAULT_CACHE_GIB)
            .data
            .unwrap();
        let build = &scripts["cc-build"];
        assert!(build.contains("$CI_REGISTRY_IMAGE"));
        assert!(build.contains("$CI_COMMIT_SHA"));
        assert!(build.contains("buildkitd"));
        assert!(scripts.contains_key("runc-nokeyring"));
        assert!(scripts.contains_key("buildkitd.toml"));
    }

    #[test]
    fn buildkit_starts_one_way_for_cc_build_and_for_a_jobs_service() {
        let scripts = config_map("cirrus-builds-shop", builder::DEFAULT_CACHE_GIB)
            .data
            .unwrap();
        // The sandbox's flags are in the one script both go through
        let daemon = &scripts["cc-buildkitd"];
        assert!(daemon.contains("--oci-worker-no-process-sandbox"));
        assert!(daemon.contains("runc-nokeyring"));
        // On the pod's loopback unless told otherwise: nothing outside reaches it
        assert!(daemon.contains("tcp://127.0.0.1:1234"));
        assert!(scripts["cc-build"].contains("sh /opt/cc/cc-buildkitd"));
        let buildx = &scripts["cc-buildx"];
        assert!(buildx.contains("--driver remote"));
        assert!(buildx.contains("tcp://127.0.0.1:1234"));
    }

    #[test]
    fn only_the_runner_reaches_the_api_server() {
        let made = runner_policy("cirrus-builds-shop");
        assert_eq!(made["kind"], "CiliumNetworkPolicy");
        assert_eq!(made["metadata"]["name"], RUNNER_POLICY);
        assert_eq!(made["metadata"]["namespace"], "cirrus-builds-shop");
        // By the label the runner's pods carry and a job's don't
        assert_eq!(
            made["spec"]["endpointSelector"],
            json!({ "matchLabels": { "app.kubernetes.io/name": BUILDER } })
        );
        assert_eq!(
            deployment("cirrus-builds-shop", "")
                .spec
                .unwrap()
                .template
                .metadata
                .unwrap()
                .labels
                .unwrap()["app.kubernetes.io/name"],
            BUILDER
        );
        assert_eq!(made["spec"]["egress"], json!([{ "toEntities": ["kube-apiserver"] }]));
    }
}
