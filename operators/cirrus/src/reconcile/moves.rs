//! @file
//! Moving a volume to another node, when its spec's `node` says one
//! other than where it is.
//!
//! A volume on a node's disks can't leave the node (TopoLVM), so the
//! application's pods can only run there. Moving it is a copy: Cirrus
//! makes a new claim on the other node and copies the data into it with
//! rsync, then points the application at the new claim. Step by step,
//! each recorded in `status.volumes[].moving` so a restart of Cirrus
//! picks up where it was:
//!
//! 1. Stopping: the application is held at no copies, so nothing
//!    writes to the volume while it's copied. Its migrations and new
//!    images wait with it.
//! 2. Copying: a new claim, <application>-<volume>-2 (or -1, moving one
//!    that's already been moved), is made on the new node by the pod
//!    that copies into it. A Job on the old node serves the old volume
//!    read only with an rsync daemon, behind a password made for the
//!    move, and a Job on the new node pulls from it, picking up where
//!    it left off when the copy is interrupted, then checks with a
//!    second, checksummed pass that nothing differs.
//! 3. Then the application's claim is the new one, and it's started
//!    again; its pods go where the claim is. The old claim is kept, and
//!    named in `status.volumes[].previous`: Cirrus never deletes a
//!    volume's data, and removing it is an admin's to do once the new
//!    copy is known to be right.
//!
//! A copy that fails leaves the application on the old volume, running
//! again, with the move marked Failed and why. Changing the
//! application's move-attempt annotation tries it again; taking `node`
//! off, or setting it back to where the volume is, gives it up.
//!
//! The copy Jobs run as root, so files keep their owners and modes.
//! Their image is Cirrus's own rsync image, for the same version.

use std::collections::BTreeMap;

use k8s_openapi::api::apps::v1::Deployment;
use k8s_openapi::api::batch::v1::{Job, JobSpec};
use k8s_openapi::api::core::v1::{
    Container, EnvVar, EnvVarSource, Node, PersistentVolumeClaimVolumeSource, PodSecurityContext, PodSpec,
    PodTemplateSpec, Secret, SecretKeySelector, Service, ServicePort, ServiceSpec, Volume, VolumeMount,
};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use k8s_openapi::jiff::Timestamp;
use kube::Api;
use kube::api::{DeleteParams, Patch, PatchParams};

use super::migrations::{JobState, state};
use super::{Context, owner_reference, volumes};
use crate::crd::{PreviousVolume, VolumeMove, VolumeSpec, VolumeStatus, WebApplication};
use crate::error::Result;
use crate::naming::short_hash;
use crate::resources;

/// Changed to anything new, tries a failed move again.
pub const ATTEMPT_ANNOTATION: &str = "cirrus.community-cloud.technology/move-attempt";

// The label listing the TopoLVM device classes a node has, dot separated
const CLASSES_LABEL: &str = "storage.community-cloud.technology/classes";
const HOSTNAME_LABEL: &str = "kubernetes.io/hostname";

pub const STOPPING: &str = "Stopping";
pub const COPYING: &str = "Copying";
pub const FAILED: &str = "Failed";

// What the copy pods are labelled, apart from the application's own
const PART_OF: &str = "app.kubernetes.io/part-of";
const COMPONENT: &str = "app.kubernetes.io/component";
const MOVE_LABEL: &str = "cirrus.community-cloud.technology/volume-move";
const ROLE_LABEL: &str = "cirrus.community-cloud.technology/move-role";

const RSYNC_PORT: i32 = 873;
const RSYNC_USER: &str = "cirrus";
// A copy can take long across regions, but not forever
const COPY_DEADLINE_SECONDS: i64 = 24 * 60 * 60;

/// What one volume's move means for this pass.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Decision {
    /// The volume's status, as it's to be recorded.
    pub status: VolumeStatus,
    /// Whether the application is held at no copies.
    pub holding: bool,
    /// Whether the copy is to be running: its claim, Jobs and Service.
    pub copying: bool,
    /// Whether to take the copy's Jobs, Service and Secret away.
    pub cleanup: bool,
    /// What's happening, or wrong, for the VolumesPlaced condition.
    pub note: Option<String>,
}

/// What can be known about one volume's move, for deciding it.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    /// The node the spec asks for, if any.
    pub target: Option<String>,
    /// Why the volume can't go there, if it can't.
    pub target_problem: Option<String>,
    /// The application's move-attempt annotation.
    pub attempt: Option<String>,
    /// Whether any of the application's pods are still there.
    pub pods_running: bool,
    /// The copy Job's state, when there is one.
    pub copy: Option<JobState>,
    pub now: String,
}

/// The claim a move copies to: <base>-2, or <base>-1 from one that's
/// already -2, so moving back and forth alternates between the two.
pub fn next_claim(base: &str, current: &str) -> String {
    if current == format!("{base}-2") {
        format!("{base}-1")
    } else {
        format!("{base}-2")
    }
}

/// What's to happen to one volume this pass.
pub fn decide(app_name: &str, volume: &VolumeSpec, current: &VolumeStatus, facts: &Facts) -> Decision {
    let mut status = current.clone();
    let target = facts.target.as_deref();
    let start = |status: &mut VolumeStatus, to: &str| {
        status.moving = Some(VolumeMove {
            to: to.to_string(),
            from_claim: status.claim.clone(),
            to_claim: next_claim(&volumes::claim_name(app_name, volume), &status.claim),
            phase: STOPPING.to_string(),
            message: None,
            attempt: facts.attempt.clone(),
            started: Some(facts.now.clone()),
        });
    };

    if let Some(moving) = current.moving.clone() {
        // Asked for somewhere else now, or nowhere: given up
        if target != Some(moving.to.as_str()) {
            status.moving = None;
            let mut decision = decide(
                app_name,
                volume,
                &status,
                &Facts {
                    copy: None,
                    ..facts.clone()
                },
            );
            decision.cleanup = moving.phase != FAILED;
            return decision;
        }
        match moving.phase.as_str() {
            FAILED if facts.attempt != moving.attempt => {
                start(&mut status, &moving.to);
                return Decision {
                    status,
                    holding: true,
                    note: Some(format!("Moving {} to {}: trying again", volume.name, moving.to)),
                    ..Default::default()
                };
            }
            FAILED => {
                let why = moving.message.clone().unwrap_or_default();
                return Decision {
                    status,
                    note: Some(format!(
                        "Moving {} to {} failed, so it's still on {}: {why}. Change the {ATTEMPT_ANNOTATION} annotation to try again, or take node off to leave it",
                        volume.name,
                        moving.to,
                        current.node.as_deref().unwrap_or("its node")
                    )),
                    ..Default::default()
                };
            }
            STOPPING if facts.pods_running => {
                return Decision {
                    status,
                    holding: true,
                    note: Some(format!(
                        "Moving {} to {}: waiting for the application's pods to stop",
                        volume.name, moving.to
                    )),
                    ..Default::default()
                };
            }
            _ => {}
        }
        // Copying, or about to be
        match &facts.copy {
            Some(JobState::Succeeded) => {
                status.previous = Some(PreviousVolume {
                    claim: moving.from_claim.clone(),
                    node: current.node.clone(),
                });
                status.claim = moving.to_claim.clone();
                status.node = Some(moving.to.clone());
                status.moving = None;
                Decision {
                    status,
                    cleanup: true,
                    note: Some(format!(
                        "Moved {} to {}. The old copy, {}, is kept on {}",
                        volume.name,
                        moving.to,
                        moving.from_claim,
                        current.node.as_deref().unwrap_or("its node")
                    )),
                    ..Default::default()
                }
            }
            Some(JobState::Failed(why)) => {
                status.moving = Some(VolumeMove {
                    phase: FAILED.to_string(),
                    message: Some(why.clone()),
                    ..moving.clone()
                });
                Decision {
                    status,
                    cleanup: true,
                    note: Some(format!(
                        "Moving {} to {} failed, so it's still on {}: {why}",
                        volume.name,
                        moving.to,
                        current.node.as_deref().unwrap_or("its node")
                    )),
                    ..Default::default()
                }
            }
            _ => {
                status.moving = Some(VolumeMove {
                    phase: COPYING.to_string(),
                    ..moving.clone()
                });
                Decision {
                    status,
                    holding: true,
                    copying: true,
                    note: Some(format!(
                        "Moving {} to {}: copying its data from {}",
                        volume.name,
                        moving.to,
                        current.node.as_deref().unwrap_or("its node")
                    )),
                    ..Default::default()
                }
            }
        }
    } else {
        let Some(to) = target else {
            return Decision {
                status,
                ..Default::default()
            };
        };
        // Not made yet: it's made there, since the pods are kept to it
        let Some(here) = current.node.as_deref() else {
            return Decision {
                status,
                ..Default::default()
            };
        };
        if here == to {
            return Decision {
                status,
                ..Default::default()
            };
        }
        if let Some(problem) = &facts.target_problem {
            return Decision {
                status,
                note: Some(format!("{} can't be moved to {to}: {problem}", volume.name)),
                ..Default::default()
            };
        }
        start(&mut status, to);
        Decision {
            status,
            holding: true,
            note: Some(format!(
                "Moving {} from {here} to {to}: stopping the application first",
                volume.name
            )),
            ..Default::default()
        }
    }
}

/// Why a volume of this type can't be on a node, if it can't: there's
/// no such node, it hasn't that kind of disk, or it's outside the
/// region the application's pods are held to, where neither the copy
/// nor the application could run.
pub fn target_problem(volume: &VolumeSpec, node: Option<&Node>, region: Option<&str>) -> Option<String> {
    let Some(node) = node else {
        return Some("there's no node by that name".to_string());
    };
    if let Some(region) = region {
        let in_region = node
            .metadata
            .labels
            .as_ref()
            .and_then(|labels| labels.get(super::region::REGION_LABEL))
            .map(String::as_str);
        if in_region != Some(region) {
            return Some(format!(
                "it's in {}, and the application's pods are held to {region}",
                in_region.unwrap_or("no region")
            ));
        }
    }
    let wanted = volume.storage_type.device_class()?;
    let classes = node
        .metadata
        .labels
        .as_ref()
        .and_then(|labels| labels.get(CLASSES_LABEL))
        .map(String::as_str)
        .unwrap_or_default();
    (!classes.split('.').any(|class| class == wanted)).then(|| {
        format!(
            "it has no {} disks ({CLASSES_LABEL} is {:?})",
            volume.storage_type.name(),
            classes
        )
    })
}

/// The name of a move's Jobs, Service and Secret: per volume and per
/// claim copied to, so a move back the other way is a different one.
pub fn copy_name(app_name: &str, volume: &str, to_claim: &str) -> String {
    let prefix: String = app_name.chars().take(30).collect();
    format!("{prefix}-move-{}", short_hash(&format!("{volume}/{to_claim}"), 8))
}

fn copy_labels(app_name: &str, copy: &str, role: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        (PART_OF.to_string(), app_name.to_string()),
        (COMPONENT.to_string(), "volume-move".to_string()),
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
        (MOVE_LABEL.to_string(), copy.to_string()),
        (ROLE_LABEL.to_string(), role.to_string()),
    ])
}

fn meta(app: &WebApplication, name: &str, labels: BTreeMap<String, String>) -> ObjectMeta {
    let (namespace, _) = super::identity(app);
    ObjectMeta {
        name: Some(name.to_string()),
        namespace: Some(namespace),
        labels: Some(labels),
        owner_references: Some(vec![owner_reference(app)]),
        ..Default::default()
    }
}

/// A copy pod's spec: on one node, as root, with one claim mounted.
fn copy_pod(
    app: &WebApplication,
    image: &str,
    node: &str,
    claim: &str,
    read_only: bool,
    script: String,
    secret: &str,
) -> PodSpec {
    PodSpec {
        containers: vec![Container {
            name: "rsync".to_string(),
            // Root, to keep every file's owner, but nothing more
            security_context: Some(super::workload::security_context(None)),
            image: Some(image.to_string()),
            command: Some(vec!["/bin/sh".to_string(), "-c".to_string(), script]),
            env: Some(vec![EnvVar {
                name: "RSYNC_PASSWORD".to_string(),
                value_from: Some(EnvVarSource {
                    secret_key_ref: Some(SecretKeySelector {
                        name: secret.to_string(),
                        key: "password".to_string(),
                        optional: None,
                    }),
                    ..Default::default()
                }),
                value: None,
            }]),
            volume_mounts: Some(vec![VolumeMount {
                name: "data".to_string(),
                mount_path: "/data".to_string(),
                read_only: read_only.then_some(true),
                ..Default::default()
            }]),
            ..Default::default()
        }],
        volumes: Some(vec![Volume {
            name: "data".to_string(),
            persistent_volume_claim: Some(PersistentVolumeClaimVolumeSource {
                claim_name: claim.to_string(),
                read_only: read_only.then_some(true),
            }),
            ..Default::default()
        }]),
        node_selector: Some(BTreeMap::from([(HOSTNAME_LABEL.to_string(), node.to_string())])),
        restart_policy: Some("Never".to_string()),
        // So files keep their owners and modes, whoever they belong to
        security_context: Some(PodSecurityContext {
            run_as_user: Some(0),
            run_as_group: Some(0),
            // chown and chmod are allowed by the default profile
            seccomp_profile: Some(super::workload::runtime_default_seccomp()),
            ..Default::default()
        }),
        image_pull_secrets: super::workload::pull_secrets(app),
        automount_service_account_token: Some(false),
        ..Default::default()
    }
}

/// The Job serving the old volume, read only, to the copy.
pub fn source_job(app: &WebApplication, image: &str, copy: &str, from_node: &str, from_claim: &str) -> Job {
    let (_, name) = super::identity(app);
    let script = format!(
        r#"set -eu
printf '%s:%s\n' {RSYNC_USER} "$RSYNC_PASSWORD" > /tmp/rsyncd.secrets
chmod 600 /tmp/rsyncd.secrets
cat > /tmp/rsyncd.conf <<EOF
pid file = /tmp/rsyncd.pid
use chroot = false
[data]
  path = /data
  read only = true
  uid = 0
  gid = 0
  auth users = {RSYNC_USER}
  secrets file = /tmp/rsyncd.secrets
EOF
exec rsync --daemon --no-detach --port={RSYNC_PORT} --config=/tmp/rsyncd.conf"#
    );
    let labels = copy_labels(&name, copy, "source");
    Job {
        metadata: meta(app, &format!("{copy}-from"), labels.clone()),
        spec: Some(JobSpec {
            backoff_limit: Some(3),
            active_deadline_seconds: Some(COPY_DEADLINE_SECONDS),
            template: PodTemplateSpec {
                metadata: Some(ObjectMeta {
                    labels: Some(labels),
                    ..Default::default()
                }),
                spec: Some(copy_pod(app, image, from_node, from_claim, true, script, copy)),
            },
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// The Job copying into the new volume on the new node: rsync until it
/// gets through, then a checksummed pass that must find nothing to do.
pub fn copy_job(app: &WebApplication, image: &str, copy: &str, to_node: &str, to_claim: &str) -> Job {
    let (_, name) = super::identity(app);
    let source = format!("rsync://{RSYNC_USER}@{copy}:{RSYNC_PORT}/data/");
    let script = format!(
        r#"set -u
tries=0
until rsync -aH --numeric-ids --partial --delete --timeout=600 {source} /data/; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then echo "rsync didn't get through after $tries tries" >&2; exit 1; fi
  echo "rsync stopped; trying again in 10s ($tries)" >&2
  sleep 10
done
left=$(rsync -aH --numeric-ids --delete --checksum --dry-run --itemize-changes {source} /data/ | wc -l)
if [ "$left" -ne 0 ]; then echo "$left files still differ after copying" >&2; exit 1; fi
echo copied"#
    );
    let labels = copy_labels(&name, copy, "copy");
    Job {
        metadata: meta(app, &format!("{copy}-to"), labels.clone()),
        spec: Some(JobSpec {
            backoff_limit: Some(2),
            active_deadline_seconds: Some(COPY_DEADLINE_SECONDS),
            template: PodTemplateSpec {
                metadata: Some(ObjectMeta {
                    labels: Some(labels),
                    ..Default::default()
                }),
                spec: Some(copy_pod(app, image, to_node, to_claim, false, script, copy)),
            },
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// The Service the copy reaches the old volume's rsync daemon by.
pub fn copy_service(app: &WebApplication, copy: &str) -> Service {
    let (_, name) = super::identity(app);
    let mut selector = copy_labels(&name, copy, "source");
    selector.remove("app.kubernetes.io/managed-by");
    Service {
        metadata: meta(app, copy, copy_labels(&name, copy, "service")),
        spec: Some(ServiceSpec {
            selector: Some(selector),
            ports: Some(vec![ServicePort {
                name: Some("rsync".to_string()),
                port: RSYNC_PORT,
                target_port: Some(IntOrString::Int(RSYNC_PORT)),
                ..Default::default()
            }]),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Everything about every one of the application's moves, this pass.
#[derive(Clone, Debug, Default)]
pub struct Moves {
    /// Its volumes' statuses, as they're to be recorded.
    pub volumes: Vec<VolumeStatus>,
    /// Whether it's to be held at no copies.
    pub holding: bool,
    /// What's happening, for the VolumesPlaced condition.
    pub notes: Vec<String>,
    /// Whether any move is under way or failed.
    pub active: bool,
}

/// Moves each volume that's asked to be somewhere it isn't, as far as
/// this pass can, and says where each one is now.
pub async fn ensure(ctx: &Context, app: &WebApplication, placed: Vec<VolumeStatus>) -> Result<Moves> {
    let (namespace, name) = super::identity(app);
    let attempt = app
        .metadata
        .annotations
        .as_ref()
        .and_then(|annotations| annotations.get(ATTEMPT_ANNOTATION))
        .cloned();
    let now = Timestamp::now().to_string();
    let pods_running = !super::pods::list(ctx, app).await?.is_empty();
    let jobs = Api::<Job>::namespaced(ctx.client.clone(), &namespace);
    let nodes = Api::<Node>::all(ctx.client.clone());
    let image = ctx.settings.rsync_image();
    // The region its pods are held to: its own, or the one its
    // namespace requires
    let region = match super::region::of(app) {
        Some(region) => Some(region.to_string()),
        None => Api::<k8s_openapi::api::core::v1::Namespace>::all(ctx.client.clone())
            .get_opt(&namespace)
            .await?
            .and_then(|ns| super::region::required(&ns.metadata.labels.unwrap_or_default())),
    };

    let mut moves = Moves::default();
    for current in placed {
        let Some(volume) = app.spec.volumes.iter().find(|volume| volume.name == current.name) else {
            continue;
        };
        let target = volume
            .node
            .as_deref()
            .map(str::trim)
            .filter(|node| !node.is_empty())
            .map(str::to_string);
        let target_problem = match &target {
            Some(node) if current.node.as_deref() != Some(node.as_str()) => {
                target_problem(volume, nodes.get_opt(node).await?.as_ref(), region.as_deref())
            }
            _ => None,
        };
        let copy = match &current.moving {
            Some(moving) if moving.phase != FAILED => {
                let copy = copy_name(&name, &volume.name, &moving.to_claim);
                jobs.get_opt(&format!("{copy}-to")).await?.as_ref().map(state)
            }
            _ => None,
        };
        let facts = Facts {
            target,
            target_problem,
            attempt: attempt.clone(),
            pods_running,
            copy,
            now: now.clone(),
        };
        let decision = decide(&name, volume, &current, &facts);

        // The move being taken down, whichever it was
        if decision.cleanup
            && let Some(moving) = current.moving.as_ref()
        {
            remove_copy(ctx, &namespace, &copy_name(&name, &volume.name, &moving.to_claim)).await?;
        }
        if decision.copying
            && let Some(moving) = decision.status.moving.as_ref()
            && let Some(from_node) = current.node.as_deref()
        {
            let copy = copy_name(&name, &volume.name, &moving.to_claim);
            start_copy(ctx, app, volume, &image, &copy, from_node, moving).await?;
        }

        // Stopped here rather than by the rollout, which anything else
        // holding the application back would keep from happening
        if decision.holding && !moves.holding {
            stop(ctx, &namespace, &name).await?;
        }
        moves.holding |= decision.holding;
        moves.active |= decision.status.moving.is_some();
        moves.notes.extend(decision.note);
        moves.volumes.push(decision.status);
    }
    Ok(moves)
}

/// The application's Deployment scaled to no copies, if it has one.
async fn stop(ctx: &Context, namespace: &str, name: &str) -> Result<()> {
    let deployments = Api::<Deployment>::namespaced(ctx.client.clone(), namespace);
    if deployments.get_opt(name).await?.is_some() {
        deployments
            .patch(
                name,
                &PatchParams::default(),
                &Patch::Merge(serde_json::json!({ "spec": { "replicas": 0 } })),
            )
            .await?;
    }
    Ok(())
}

/// The copy's claim, Secret, Service and Jobs, made once each.
async fn start_copy(
    ctx: &Context,
    app: &WebApplication,
    volume: &VolumeSpec,
    image: &str,
    copy: &str,
    from_node: &str,
    moving: &VolumeMove,
) -> Result<()> {
    let (namespace, name) = super::identity(app);
    let claims = Api::<k8s_openapi::api::core::v1::PersistentVolumeClaim>::namespaced(ctx.client.clone(), &namespace);
    if claims.get_opt(&moving.to_claim).await?.is_none() {
        resources::apply(
            &claims,
            &moving.to_claim,
            &volumes::named_claim(app, volume, &moving.to_claim),
        )
        .await?;
    }
    let secrets = Api::<Secret>::namespaced(ctx.client.clone(), &namespace);
    if secrets.get_opt(copy).await?.is_none() {
        let secret = Secret {
            metadata: meta(app, copy, copy_labels(&name, copy, "secret")),
            string_data: Some(BTreeMap::from([(
                "password".to_string(),
                super::postgres::generate_password(),
            )])),
            ..Default::default()
        };
        resources::apply(&secrets, copy, &secret).await?;
    }
    let services = Api::<Service>::namespaced(ctx.client.clone(), &namespace);
    resources::apply(&services, copy, &copy_service(app, copy)).await?;
    let jobs = Api::<Job>::namespaced(ctx.client.clone(), &namespace);
    for job in [
        source_job(app, image, copy, from_node, &moving.from_claim),
        copy_job(app, image, copy, &moving.to, &moving.to_claim),
    ] {
        let job_name = job.metadata.name.clone().unwrap_or_default();
        // A Job's template can't change once it's made
        if jobs.get_opt(&job_name).await?.is_none() {
            jobs.create(&Default::default(), &job).await?;
        }
    }
    Ok(())
}

/// A move's Jobs, their pods, its Service and its Secret, gone. Its
/// claims stay, the one copied to included: data is never deleted here.
async fn remove_copy(ctx: &Context, namespace: &str, copy: &str) -> Result<()> {
    let background = DeleteParams::background();
    let jobs = Api::<Job>::namespaced(ctx.client.clone(), namespace);
    for job in [format!("{copy}-from"), format!("{copy}-to")] {
        if jobs.get_opt(&job).await?.is_some() {
            jobs.delete(&job, &background).await?;
        }
    }
    let services = Api::<Service>::namespaced(ctx.client.clone(), namespace);
    if services.get_opt(copy).await?.is_some() {
        services.delete(copy, &background).await?;
    }
    let secrets = Api::<Secret>::namespaced(ctx.client.clone(), namespace);
    if secrets.get_opt(copy).await?.is_some() {
        secrets.delete(copy, &background).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::StorageType;

    fn volume(node: Option<&str>) -> VolumeSpec {
        VolumeSpec {
            name: "data".into(),
            mount_path: "/data".into(),
            size: "20Gi".into(),
            storage_type: StorageType::Fast,
            node: node.map(str::to_string),
        }
    }

    fn on(node: Option<&str>) -> VolumeStatus {
        VolumeStatus {
            name: "data".into(),
            claim: "shop-data".into(),
            node: node.map(str::to_string),
            ..Default::default()
        }
    }

    fn facts(target: Option<&str>) -> Facts {
        Facts {
            target: target.map(str::to_string),
            now: "2026-12-01T00:00:00Z".into(),
            ..Default::default()
        }
    }

    #[test]
    fn claims_alternate_between_two_names() {
        assert_eq!(next_claim("shop-data", "shop-data"), "shop-data-2");
        assert_eq!(next_claim("shop-data", "shop-data-2"), "shop-data-1");
        assert_eq!(next_claim("shop-data", "shop-data-1"), "shop-data-2");
    }

    #[test]
    fn nothing_moves_where_its_already_or_not_made_yet_or_not_asked() {
        for (target, here) in [(None, Some("a")), (Some("a"), Some("a")), (Some("a"), None)] {
            let decision = decide("shop", &volume(target), &on(here), &facts(target));
            assert_eq!(decision.status.moving, None);
            assert!(!decision.holding);
        }
    }

    #[test]
    fn a_move_starts_by_stopping_the_application() {
        let decision = decide(
            "shop",
            &volume(Some("guandi")),
            &on(Some("cleverswing")),
            &facts(Some("guandi")),
        );
        let moving = decision.status.moving.unwrap();
        assert_eq!(moving.phase, STOPPING);
        assert_eq!(moving.from_claim, "shop-data");
        assert_eq!(moving.to_claim, "shop-data-2");
        assert!(decision.holding);
        assert!(!decision.copying);
    }

    #[test]
    fn it_copies_once_the_pods_are_gone_and_switches_when_the_copy_is_done() {
        let started = decide(
            "shop",
            &volume(Some("guandi")),
            &on(Some("cleverswing")),
            &facts(Some("guandi")),
        );
        let mut waiting = facts(Some("guandi"));
        waiting.pods_running = true;
        let still = decide("shop", &volume(Some("guandi")), &started.status, &waiting);
        assert!(still.holding && !still.copying);

        let copying = decide("shop", &volume(Some("guandi")), &started.status, &facts(Some("guandi")));
        assert!(copying.holding && copying.copying);
        assert_eq!(copying.status.moving.as_ref().unwrap().phase, COPYING);

        let mut done = facts(Some("guandi"));
        done.copy = Some(JobState::Succeeded);
        let switched = decide("shop", &volume(Some("guandi")), &copying.status, &done);
        assert!(!switched.holding && switched.cleanup);
        assert_eq!(switched.status.claim, "shop-data-2");
        assert_eq!(switched.status.node.as_deref(), Some("guandi"));
        assert_eq!(switched.status.moving, None);
        assert_eq!(
            switched.status.previous,
            Some(PreviousVolume {
                claim: "shop-data".into(),
                node: Some("cleverswing".into())
            })
        );
    }

    #[test]
    fn a_failed_copy_goes_back_to_the_old_volume_until_tried_again() {
        let started = decide(
            "shop",
            &volume(Some("guandi")),
            &on(Some("cleverswing")),
            &facts(Some("guandi")),
        );
        let copying = decide("shop", &volume(Some("guandi")), &started.status, &facts(Some("guandi")));
        let mut broke = facts(Some("guandi"));
        broke.copy = Some(JobState::Failed("no route to host".into()));
        let failed = decide("shop", &volume(Some("guandi")), &copying.status, &broke);
        assert!(!failed.holding && failed.cleanup);
        assert_eq!(failed.status.claim, "shop-data");
        assert_eq!(failed.status.moving.as_ref().unwrap().phase, FAILED);

        // Left failed while the attempt is the same
        let still = decide("shop", &volume(Some("guandi")), &failed.status, &facts(Some("guandi")));
        assert!(!still.holding);
        assert!(still.note.unwrap().contains(ATTEMPT_ANNOTATION));

        let mut again = facts(Some("guandi"));
        again.attempt = Some("2".into());
        let retried = decide("shop", &volume(Some("guandi")), &failed.status, &again);
        assert!(retried.holding);
        assert_eq!(retried.status.moving.unwrap().phase, STOPPING);
    }

    #[test]
    fn taking_node_off_gives_a_move_up() {
        let started = decide(
            "shop",
            &volume(Some("guandi")),
            &on(Some("cleverswing")),
            &facts(Some("guandi")),
        );
        let copying = decide("shop", &volume(Some("guandi")), &started.status, &facts(Some("guandi")));
        let given_up = decide("shop", &volume(None), &copying.status, &facts(None));
        assert!(given_up.cleanup && !given_up.holding);
        assert_eq!(given_up.status.moving, None);
        assert_eq!(given_up.status.claim, "shop-data");
    }

    #[test]
    fn it_wont_move_to_a_node_without_the_disks() {
        let mut nowhere = facts(Some("krishna"));
        nowhere.target_problem = Some("it has no fast disks".into());
        let decision = decide("shop", &volume(Some("krishna")), &on(Some("cleverswing")), &nowhere);
        assert_eq!(decision.status.moving, None);
        assert!(decision.note.unwrap().contains("can't be moved to krishna"));

        let node = |classes: &str| Node {
            metadata: ObjectMeta {
                labels: Some(BTreeMap::from([(CLASSES_LABEL.to_string(), classes.to_string())])),
                ..Default::default()
            },
            ..Default::default()
        };
        assert_eq!(target_problem(&volume(None), Some(&node("hdd.ssd")), None), None);
        assert!(target_problem(&volume(None), Some(&node("hdd")), None).is_some());
        assert!(target_problem(&volume(None), None, None).unwrap().contains("no node"));

        let mut in_sea = node("ssd");
        in_sea
            .metadata
            .labels
            .as_mut()
            .unwrap()
            .insert(super::super::region::REGION_LABEL.to_string(), "sea".to_string());
        assert_eq!(target_problem(&volume(None), Some(&in_sea), Some("sea")), None);
        assert!(
            target_problem(&volume(None), Some(&in_sea), Some("eur"))
                .unwrap()
                .contains("it's in sea, and the application's pods are held to eur")
        );
    }

    #[test]
    fn the_copy_reads_the_old_volume_only_and_pulls_with_a_password() {
        let app = crate::reconcile::tests::app();
        let copy = copy_name("shop", "data", "shop-data-2");
        let source = source_job(&app, "rsync:1", &copy, "cleverswing", "shop-data");
        let pod = source.spec.unwrap().template.spec.unwrap();
        assert_eq!(pod.node_selector.unwrap()[HOSTNAME_LABEL], "cleverswing");
        assert_eq!(
            pod.volumes.unwrap()[0]
                .persistent_volume_claim
                .as_ref()
                .unwrap()
                .read_only,
            Some(true)
        );
        assert!(pod.containers[0].command.as_ref().unwrap()[2].contains("read only = true"));

        let into = copy_job(&app, "rsync:1", &copy, "guandi", "shop-data-2");
        let pod = into.spec.unwrap().template.spec.unwrap();
        assert_eq!(pod.node_selector.unwrap()[HOSTNAME_LABEL], "guandi");
        let script = &pod.containers[0].command.as_ref().unwrap()[2];
        assert!(script.contains(&format!("rsync://cirrus@{copy}:873/data/")));
        assert!(script.contains("--checksum --dry-run"));
        let security = pod.security_context.unwrap();
        assert_eq!(security.run_as_user, Some(0));
        assert_eq!(security.seccomp_profile.unwrap().type_, "RuntimeDefault");
        assert_eq!(pod.automount_service_account_token, Some(false));
        let container = pod.containers[0].security_context.clone().unwrap();
        assert_eq!(container.allow_privilege_escalation, Some(false));
    }
}
