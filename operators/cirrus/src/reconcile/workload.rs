//! @file
//! The application itself: its Deployment and the Service in front of
//! it.
//!
//! Built as plain functions from the WebApplication and the image to
//! run, so the shape can be tested without a cluster. Which image that
//! is — the old one while migrations run, the new one after — is the
//! reconciler's decision, not this module's.

use std::collections::BTreeMap;

use k8s_openapi::api::apps::v1::{Deployment, DeploymentSpec, DeploymentStatus, DeploymentStrategy};
use k8s_openapi::api::core::v1::{
    Capabilities, Container, ContainerPort, EnvFromSource, EnvVar, HTTPGetAction, LocalObjectReference,
    PodSecurityContext, PodSpec, PodTemplateSpec, Probe, ResourceRequirements, SeccompProfile, SecretEnvSource,
    SecurityContext, Service, ServicePort, ServiceSpec,
};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::LabelSelector;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use kube::api::ObjectMeta;

use super::owner_reference;
use crate::crd::{WebApplication, labels, pod_labels, selector};

// What the first draft of this resource promised an application that
// didn't say, and enough for most small web servers
const DEFAULT_MEMORY: &str = "256Mi";

// What an application that didn't say reserves of a CPU: enough that
// the scheduler counts it and a namespace's CPU quota accepts it, and
// little enough that a node holds plenty of them. Not a limit, so an
// application that needs more for a moment isn't throttled.
const DEFAULT_CPU_REQUEST: &str = "100m";

/// The container runtime's default seccomp profile, which refuses the
/// system calls behind most container escapes (`keyctl`, `bpf`,
/// `unshare`, `mount` and the like) and that almost no application
/// notices. Asked for on every pod Cirrus makes rather than left to the
/// kubelet's `seccompDefault`, so a cluster with it off still gets it.
pub fn runtime_default_seccomp() -> SeccompProfile {
    SeccompProfile {
        type_: "RuntimeDefault".to_string(),
        localhost_profile: None,
    }
}

/// A pod's security context with nothing but the default seccomp
/// profile, for the pods that ask for nothing else.
pub fn pod_security_context() -> PodSecurityContext {
    PodSecurityContext {
        seccomp_profile: Some(runtime_default_seccomp()),
        ..Default::default()
    }
}

/// How locked down a container is, given the user its image runs as
/// (None when that isn't known). See `user`.
pub fn security_context(user: Option<&str>) -> SecurityContext {
    let non_root = user.and_then(super::user::non_root_uid).is_some();
    SecurityContext {
        allow_privilege_escalation: Some(false),
        run_as_non_root: non_root.then_some(true),
        capabilities: non_root.then(|| Capabilities {
            add: None,
            drop: Some(vec!["ALL".to_string()]),
        }),
        ..Default::default()
    }
}

/// What every container Cirrus runs for an application shares: the
/// image, the environment, the resources and how locked down it is.
pub fn container(
    app: &WebApplication,
    image: &str,
    env_from: &[String],
    env: &[EnvVar],
    user: Option<&str>,
) -> Container {
    let mut variables = env.to_vec();
    variables.extend(app.spec.env.iter().cloned());
    let resources = app.spec.resources.clone().unwrap_or_else(|| {
        let memory = BTreeMap::from([("memory".to_string(), Quantity(DEFAULT_MEMORY.to_string()))]);
        let mut requests = memory.clone();
        requests.insert("cpu".to_string(), Quantity(DEFAULT_CPU_REQUEST.to_string()));
        ResourceRequirements {
            requests: Some(requests),
            limits: Some(memory),
            ..Default::default()
        }
    });
    Container {
        name: "app".to_string(),
        image: Some(image.to_string()),
        env: (!variables.is_empty()).then_some(variables),
        env_from: (!env_from.is_empty()).then(|| {
            env_from
                .iter()
                .map(|secret| EnvFromSource {
                    secret_ref: Some(SecretEnvSource {
                        name: secret.clone(),
                        optional: None,
                    }),
                    ..Default::default()
                })
                .collect()
        }),
        resources: Some(super::volumes::with_ram_disks(app, resources)),
        security_context: Some(security_context(user)),
        ..Default::default()
    }
}

pub fn pull_secrets(app: &WebApplication) -> Option<Vec<LocalObjectReference>> {
    (!app.spec.image_pull_secrets.is_empty()).then(|| {
        app.spec
            .image_pull_secrets
            .iter()
            .map(|name| LocalObjectReference { name: name.clone() })
            .collect()
    })
}

/// Where its pods may run: its region, if it has one, and the node its
/// volumes are asked to be on, if they are, so a volume not made yet is
/// made there.
pub fn node_selector(app: &WebApplication) -> Option<BTreeMap<String, String>> {
    let mut selector = super::region::node_selector(app).unwrap_or_default();
    if let Ok(Some(node)) = super::volumes::asked_node(app) {
        selector.insert("kubernetes.io/hostname".to_string(), node);
    }
    (!selector.is_empty()).then_some(selector)
}

/// The Deployment running `image`, listening on `port`: the spec's,
/// or the one read from that image.
pub fn deployment(
    app: &WebApplication,
    image: &str,
    port: i32,
    env_from: &[String],
    env: &[EnvVar],
    user: Option<&str>,
) -> Deployment {
    let (namespace, name) = super::identity(app);
    let mut main = container(app, image, env_from, env, user);
    main.resources = main.resources.map(|resources| super::gpu::with_gpus(app, resources));
    main.volume_mounts = super::volumes::mounts(app);
    main.ports = Some(vec![ContainerPort {
        name: Some("http".to_string()),
        container_port: port,
        ..Default::default()
    }]);
    if let Some(check) = &app.spec.health_check {
        main.readiness_probe = Some(Probe {
            http_get: Some(HTTPGetAction {
                path: Some(check.path.clone()),
                port: IntOrString::String("http".to_string()),
                ..Default::default()
            }),
            period_seconds: Some(5),
            ..Default::default()
        });
    }
    Deployment {
        metadata: ObjectMeta {
            name: Some(name.clone()),
            namespace: Some(namespace),
            labels: Some(labels(&name)),
            owner_references: Some(vec![owner_reference(app)]),
            ..Default::default()
        },
        spec: Some(DeploymentSpec {
            replicas: Some(app.spec.replicas),
            selector: LabelSelector {
                match_labels: Some(selector(&name)),
                ..Default::default()
            },
            template: PodTemplateSpec {
                metadata: Some(ObjectMeta {
                    labels: Some(labels(&name).into_iter().chain(pod_labels(app)).collect()),
                    ..Default::default()
                }),
                spec: Some(PodSpec {
                    containers: vec![main],
                    image_pull_secrets: pull_secrets(app),
                    runtime_class_name: super::gpu::runtime_class(app),
                    volumes: super::volumes::pod_volumes(app),
                    node_selector: node_selector(app),
                    security_context: Some(pod_security_context()),
                    // An application has no business with the cluster's
                    // API, and a token left in every pod is one more
                    // thing to steal
                    automount_service_account_token: Some(false),
                    ..Default::default()
                }),
            },
            // A volume on disk is on one node and shared by every copy,
            // so a rolling update's extra copy could wait for room on
            // that node forever: the old copies go first instead. A RAM
            // disk is each pod's own, so it doesn't need this. GPUs are
            // the same: the extra copy would wait for a card the old
            // ones hold, and a cluster may have only the one
            strategy: (super::volumes::has_disks(app) || app.spec.gpu.is_some()).then(|| DeploymentStrategy {
                type_: Some("Recreate".to_string()),
                rolling_update: None,
            }),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// The Service in front of it. Its port is the application's, so
/// other applications reach it where it says it listens; it forwards
/// to the container's named port, so the two can differ for a moment
/// while a new image with a new port rolls out.
pub fn service(app: &WebApplication, port: i32) -> Service {
    let (namespace, name) = super::identity(app);
    Service {
        metadata: ObjectMeta {
            name: Some(name.clone()),
            namespace: Some(namespace),
            labels: Some(labels(&name)),
            owner_references: Some(vec![owner_reference(app)]),
            ..Default::default()
        },
        spec: Some(ServiceSpec {
            selector: Some(selector(&name)),
            ports: Some(vec![ServicePort {
                name: Some("http".to_string()),
                port,
                target_port: Some(IntOrString::String("http".to_string())),
                ..Default::default()
            }]),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Whether every copy is running the newest template and available.
pub fn rolled_out(deployment: &Deployment, replicas: i32) -> bool {
    let generation = deployment.metadata.generation.unwrap_or_default();
    let Some(status) = &deployment.status else { return false };
    let DeploymentStatus {
        observed_generation,
        updated_replicas,
        available_replicas,
        replicas: total,
        ..
    } = status;
    observed_generation.unwrap_or_default() >= generation
        && updated_replicas.unwrap_or_default() == replicas
        && available_replicas.unwrap_or_default() == replicas
        && total.unwrap_or_default() == replicas
}

/// When a Deployment last rolled out, from its Progressing condition,
/// which Kubernetes updates as each rollout moves and leaves alone
/// after.
///
/// @param deployment
/// @returns
pub fn last_rollout(deployment: &Deployment) -> Option<String> {
    deployment
        .status
        .as_ref()?
        .conditions
        .as_ref()?
        .iter()
        .find(|condition| condition.type_ == "Progressing")?
        .last_update_time
        .as_ref()
        .map(|time| time.0.to_string())
}

/// When the image now running was given to the Deployment: now if it
/// just changed, otherwise what was recorded. One deployed before
/// this was recorded takes its Deployment's last rollout, which is
/// the nearest thing known.
///
/// @param previous the image and time in the status before this pass
/// @param deployed the image the Deployment runs after it
/// @param rollout when the Deployment last rolled out
/// @param now
/// @returns
pub fn deployed_at(
    previous: (Option<&str>, Option<&str>),
    deployed: Option<&str>,
    rollout: Option<String>,
    now: &str,
) -> Option<String> {
    let (previous_image, previous_at) = previous;
    deployed?;
    if previous_image != deployed {
        return Some(now.to_string());
    }
    previous_at.map(str::to_string).or(rollout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reconcile::tests::app;

    #[test]
    fn never_gains_privileges_or_a_service_account_token() {
        let pod = deployment(&app(), "img", 8080, &[], &[], None)
            .spec
            .unwrap()
            .template
            .spec
            .unwrap();
        assert_eq!(pod.automount_service_account_token, Some(false));
        let security = pod.containers[0].security_context.clone().unwrap();
        assert_eq!(security.allow_privilege_escalation, Some(false));
        // Nothing said about the user, so nothing assumed
        assert!(security.run_as_non_root.is_none());
        assert!(security.capabilities.is_none());
    }

    #[test]
    fn an_image_running_as_a_numbered_user_gets_no_capabilities() {
        let pod = deployment(&app(), "img", 8080, &[], &[], Some("1000:1000"))
            .spec
            .unwrap()
            .template
            .spec
            .unwrap();
        let security = pod.containers[0].security_context.clone().unwrap();
        assert_eq!(security.run_as_non_root, Some(true));
        assert_eq!(security.capabilities.unwrap().drop, Some(vec!["ALL".to_string()]));

        // Root, or a name the kubelet can't check, keeps its capabilities
        for user in ["", "0", "nginx"] {
            let pod = deployment(&app(), "img", 8080, &[], &[], Some(user))
                .spec
                .unwrap()
                .template
                .spec
                .unwrap();
            let security = pod.containers[0].security_context.clone().unwrap();
            assert!(security.run_as_non_root.is_none(), "{user}");
            assert!(security.capabilities.is_none(), "{user}");
        }
    }

    #[test]
    fn spec_env_comes_after_provided_env() {
        let mut app = app();
        app.spec.env = vec![EnvVar {
            name: "S3_REGION".into(),
            value: Some("eu".into()),
            value_from: None,
        }];
        let provided = vec![EnvVar {
            name: "S3_REGION".into(),
            value: Some("us-east-1".into()),
            value_from: None,
        }];
        let built = deployment(&app, "img@sha256:1", 8080, &["shop-postgres".into()], &provided, None);
        let pod = built.spec.unwrap().template.spec.unwrap();
        let env = pod.containers[0].env.clone().unwrap();
        assert_eq!(env.last().unwrap().value.as_deref(), Some("eu"));
        assert_eq!(pod.containers[0].image.as_deref(), Some("img@sha256:1"));
        let env_from = pod.containers[0].env_from.clone().unwrap();
        assert_eq!(env_from[0].secret_ref.as_ref().unwrap().name, "shop-postgres");
    }

    #[test]
    fn asks_for_the_runtime_default_seccomp_profile() {
        let built = deployment(&app(), "img@sha256:1", 8080, &[], &[], None);
        let pod = built.spec.unwrap().template.spec.unwrap();
        let profile = pod.security_context.unwrap().seccomp_profile.unwrap();
        assert_eq!(profile.type_, "RuntimeDefault");
    }

    #[test]
    fn gives_its_copies_gpus_and_replaces_them_to_roll_out() {
        let mut app = app();
        app.spec.gpu = Some(crate::crd::GpuSpec {
            vendor: crate::crd::GpuVendor::Nvidia,
            count: 1,
        });
        let spec = deployment(&app, "img", 8080, &[], &[], None).spec.unwrap();
        assert_eq!(spec.strategy.unwrap().type_.as_deref(), Some("Recreate"));
        let pod = spec.template.spec.unwrap();
        assert_eq!(pod.runtime_class_name.as_deref(), Some("nvidia"));
        let limits = pod.containers[0].resources.clone().unwrap().limits.unwrap();
        assert_eq!(limits["nvidia.com/gpu"].0, "1");
        assert_eq!(limits["memory"].0, "256Mi");
    }

    #[test]
    fn runs_in_the_region_it_asks_for() {
        let mut app = app();
        let anywhere = deployment(&app, "img", 8080, &[], &[], None);
        assert_eq!(anywhere.spec.unwrap().template.spec.unwrap().node_selector, None);

        app.spec.region = Some("eur".into());
        let placed = deployment(&app, "img", 8080, &[], &[], None);
        let selector = placed.spec.unwrap().template.spec.unwrap().node_selector.unwrap();
        assert_eq!(selector["topology.kubernetes.io/region"], "eur");
    }

    #[test]
    fn defaults_to_256mi() {
        let built = deployment(&app(), "img", 8080, &[], &[], None);
        let container = &built.spec.unwrap().template.spec.unwrap().containers[0];
        let limits = container.resources.as_ref().unwrap().limits.as_ref().unwrap();
        assert_eq!(limits["memory"].0, "256Mi");
    }

    #[test]
    fn reserves_some_cpu_without_limiting_it() {
        let built = deployment(&app(), "img", 8080, &[], &[], None);
        let container = &built.spec.unwrap().template.spec.unwrap().containers[0];
        let resources = container.resources.as_ref().unwrap();
        assert_eq!(resources.requests.as_ref().unwrap()["cpu"].0, "100m");
        assert_eq!(resources.requests.as_ref().unwrap()["memory"].0, "256Mi");
        assert!(!resources.limits.as_ref().unwrap().contains_key("cpu"));
    }

    #[test]
    fn an_application_that_says_keeps_what_it_said() {
        let mut app = app();
        app.spec.resources = Some(ResourceRequirements {
            limits: Some(BTreeMap::from([("memory".to_string(), Quantity("1Gi".to_string()))])),
            ..Default::default()
        });
        let built = deployment(&app, "img", 8080, &[], &[], None);
        let container = &built.spec.unwrap().template.spec.unwrap().containers[0];
        let resources = container.resources.as_ref().unwrap();
        assert_eq!(resources.requests, None);
        assert_eq!(resources.limits.as_ref().unwrap()["memory"].0, "1Gi");
    }

    #[test]
    fn its_pods_go_to_the_node_its_volumes_are_asked_to_be_on() {
        let mut app = app();
        assert_eq!(node_selector(&app), None);
        app.spec.volumes = vec![crate::crd::VolumeSpec {
            name: "data".into(),
            mount_path: "/data".into(),
            size: "1Gi".into(),
            node: Some("guandi".into()),
            ..Default::default()
        }];
        app.spec.region = Some("sea".into());
        let selector = node_selector(&app).unwrap();
        assert_eq!(selector["kubernetes.io/hostname"], "guandi");
        assert_eq!(selector.len(), 2);
    }

    #[test]
    fn notes_when_the_image_changed_and_not_otherwise() {
        let now = "2026-12-26T06:00:00Z";
        let then = "2026-12-20T09:00:00Z";
        // First rollout, and a new image
        assert_eq!(
            deployed_at((None, None), Some("app:2"), None, now).as_deref(),
            Some(now)
        );
        assert_eq!(
            deployed_at((Some("app:1"), Some(then)), Some("app:2"), None, now).as_deref(),
            Some(now)
        );
        // The same image, pass after pass
        assert_eq!(
            deployed_at((Some("app:2"), Some(then)), Some("app:2"), Some(now.to_string()), now).as_deref(),
            Some(then)
        );
        // Nothing deployed, nothing to say
        assert_eq!(deployed_at((Some("app:2"), Some(then)), None, None, now), None);
    }

    #[test]
    fn one_deployed_before_this_was_kept_takes_its_last_rollout() {
        let now = "2026-12-26T06:00:00Z";
        let rollout = "2026-12-22T21:10:00Z".to_string();
        assert_eq!(
            deployed_at((Some("app:2"), None), Some("app:2"), Some(rollout.clone()), now),
            Some(rollout)
        );
        // No rollout known either: left empty rather than guessed
        assert_eq!(deployed_at((Some("app:2"), None), Some("app:2"), None, now), None);
    }

    #[test]
    fn reads_a_deployments_last_rollout() {
        let deployment: Deployment = serde_json::from_value(serde_json::json!({
            "metadata": { "name": "shop" },
            "status": { "conditions": [
                { "type": "Available", "status": "True", "lastUpdateTime": "2026-12-01T00:00:00Z" },
                { "type": "Progressing", "status": "True", "reason": "NewReplicaSetAvailable",
                  "lastUpdateTime": "2026-12-22T21:10:00Z" }
            ] }
        }))
        .unwrap();
        assert_eq!(last_rollout(&deployment).as_deref(), Some("2026-12-22T21:10:00Z"));
        assert_eq!(last_rollout(&Deployment::default()), None);
    }
}
