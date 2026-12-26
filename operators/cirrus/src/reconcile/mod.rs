//! @file
//! The reconciler: from a WebApplication to everything it asked for.
//!
//! Each pass runs the same steps in the same order, and each step is
//! safe to repeat:
//!
//! 1. What the application depends on — Postgres, a bucket, RabbitMQ.
//!    Until every one of them is ready there's nothing to roll out,
//!    since an application started without its database only crashes.
//!    A region the namespace doesn't allow holds it back here too
//!    (see region.rs).
//! 2. The forge: its webhook, and a poll for a release it missed,
//!    which settles the image to run.
//! 3. The port it listens on: the spec's, or the one the image
//!    declares (see port.rs).
//! 4. How it's reached, through the cluster Gateway.
//! 5. The rollout. When the image to run differs from the one
//!    deployed, migrations run first, and the Deployment is only
//!    given the new image once they've finished. An image whose port
//!    can't be worked out isn't rolled out, nor migrated for.
//! 6. The pods, which can go wrong after a rollout as well as during
//!    one (see pods.rs). Cirrus watches them, so a crash loop or a
//!    failed image pull is reported as it happens.
//!
//! Problems a person has to fix — a service not installed, a
//! namespace missing a label, a migration that failed — are written
//! into conditions and retried slowly. Everything else is an error,
//! retried by the controller.
//!
//! The status is written with a merge patch of only the fields this
//! pass owns. The webhook writes `release` from another task, and a
//! whole-status write here would race it and could drop a release on
//! the floor.

pub mod bucket;
pub mod cleanup;
pub mod config_hash;
pub mod connections;
pub mod environment;
pub mod events;
pub mod gate;
pub mod gpu;
pub mod labels;
pub mod migrations;
pub mod moves;
pub mod network;
pub mod pods;
pub mod port;
pub mod postgres;
pub mod rabbitmq;
pub mod region;
pub mod separation;
pub mod shared;
pub mod source;
pub mod user;
pub mod variables;
pub mod volumes;
pub mod workload;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use k8s_openapi::api::apps::v1::Deployment;
use k8s_openapi::api::batch::v1::Job;
use k8s_openapi::api::core::v1::{ConfigMap, EnvVar, Pod, Secret, Service};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::OwnerReference;
use k8s_openapi::jiff::Timestamp;
use kube::api::{Api, Patch, PatchParams};
use kube::runtime::controller::{Action, Controller};
use kube::runtime::finalizer::{Event as Finalizer, finalizer};
use kube::runtime::reflector::ObjectRef;
use kube::runtime::watcher;
use kube::{Client, Resource, ResourceExt};
use serde_json::json;

use crate::conditions::{
    self, HEALTHY, HOSTNAMES, LABELS_READ, PROMOTED, PROVISIONED, READY, RELEASE_CHECKED, ROLLED_OUT, SEPARATED,
    SIGN_IN, VOLUMES_PLACED, WEBHOOK,
};
use crate::crd::{DetectedStatus, WebApplication};
use crate::domains::Domain;
use crate::error::{Error, Result};
use crate::offerings::ServiceOffering;
use crate::resources;
use crate::settings::Settings;

pub const FINALIZER: &str = "community-cloud.technology/cirrus";

// While something is still being made, look again soon
const PENDING_REQUEUE: Duration = Duration::from_secs(15);

// Once settled, often enough for the forge poll to come due
const SETTLED_REQUEUE: Duration = Duration::from_secs(5 * 60);

// For problems a person has to fix, which won't fix themselves in
// seconds
const BLOCKED_REQUEUE: Duration = Duration::from_secs(2 * 60);

/// How long until a pass that waits on the forge: when the forge may
/// be asked again, but no later than the pass an application gets
/// anyway, and no sooner than one still rolling out is looked at.
///
/// @param until
/// @param now
/// @param ready
/// @returns
fn until_or_settled(until: Timestamp, now: Timestamp, ready: bool) -> Duration {
    let wait = Duration::try_from(until.duration_since(now)).unwrap_or(Duration::ZERO);
    if ready {
        wait.clamp(PENDING_REQUEUE, SETTLED_REQUEUE)
    } else {
        PENDING_REQUEUE
    }
}

pub struct Context {
    pub client: Client,
    pub settings: Settings,
}

/// What a dependency gives the application once it's ready: Secrets
/// to load whole, and single variables.
#[derive(Debug, Default)]
pub struct Provided {
    pub env_from: Vec<String>,
    pub env: Vec<EnvVar>,
}

#[derive(Debug)]
pub enum Outcome {
    Ready(Provided),
    Pending(String),
}

pub fn identity(app: &WebApplication) -> (String, String) {
    (app.namespace().unwrap_or_else(|| "default".to_string()), app.name_any())
}

pub fn owner_reference(app: &WebApplication) -> OwnerReference {
    app.controller_owner_ref(&())
        .expect("a WebApplication from the API has a name and uid")
}

/// Labels on what's made in another namespace, where an owner
/// reference can't say whose it is.
pub fn cross_namespace_labels(namespace: &str, name: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
        (
            "cirrus.community-cloud.technology/namespace".to_string(),
            namespace.to_string(),
        ),
        ("cirrus.community-cloud.technology/name".to_string(), name.to_string()),
    ])
}

pub async fn run(client: Client, settings: Settings) {
    let apps = Api::<WebApplication>::all(client.clone());
    let context = Arc::new(Context {
        client: client.clone(),
        settings,
    });
    let controller = Controller::new(apps, watcher::Config::default());
    // The applications as last seen, to find which read a Secret or
    // ConfigMap that changed
    let secret_readers = controller.store();
    let config_readers = controller.store();
    let waiting_for_offerings = controller.store();
    let served = controller.store();
    controller
        .owns(Api::<Deployment>::all(client.clone()), watcher::Config::default())
        .owns(Api::<Service>::all(client.clone()), watcher::Config::default())
        .owns(Api::<Job>::all(client.clone()), watcher::Config::default())
        // Pods belong to a ReplicaSet, not to the WebApplication, so
        // they're found by the labels Cirrus gives them
        .watches(
            Api::<Pod>::all(client.clone()),
            watcher::Config::default().labels("app.kubernetes.io/managed-by=cirrus"),
            |pod| {
                let name = pod.labels().get("app.kubernetes.io/name")?;
                Some(ObjectRef::<WebApplication>::new(name).within(&pod.namespace()?))
            },
        )
        // An offering's consumers are the applications its address and
        // credentials go to, so they're looked at again when it changes;
        // and so are those whose image asks for a connection no offering
        // could be found for, which this one may be (labels.rs)
        .watches(
            Api::<ServiceOffering>::all(client.clone()),
            watcher::Config::default(),
            move |offering| {
                let mut apps: Vec<ObjectRef<WebApplication>> = offering
                    .status
                    .clone()
                    .map(|status| status.consumers)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|consumer| ObjectRef::<WebApplication>::new(&consumer.name).within(&consumer.namespace))
                    .collect();
                apps.extend(labels::waiting_for(&waiting_for_offerings.state(), &offering));
                apps
            },
        )
        // A domain proved, or lapsed, changes which hostnames the
        // namespace's applications are given (domains/)
        .watches(
            Api::<Domain>::all(client.clone()),
            watcher::Config::default(),
            move |domain| {
                let namespace = domain.namespace();
                served
                    .state()
                    .iter()
                    .filter(|app| !app.spec.hostnames.is_empty() && app.namespace() == namespace)
                    .map(|app| ObjectRef::from_obj(app.as_ref()))
                    .collect::<Vec<_>>()
            },
        )
        // A value it reads changing restarts it (config_hash.rs)
        .watches(
            Api::<Secret>::all(client.clone()),
            watcher::Config::default(),
            move |secret| readers(&secret_readers, config_hash::Source::Secret, &secret),
        )
        .watches(
            Api::<ConfigMap>::all(client.clone()),
            watcher::Config::default(),
            move |config| readers(&config_readers, config_hash::Source::ConfigMap, &config),
        )
        .shutdown_on_signal()
        .run(reconcile, error_policy, context)
        .for_each(|result| async move {
            if let Err(error) = result {
                tracing::warn!(%error, "reconcile failed");
            }
        })
        .await;
}

/// The applications in an object's namespace that read from it.
fn readers<K: kube::Resource>(
    store: &kube::runtime::reflector::Store<WebApplication>,
    source: config_hash::Source,
    object: &K,
) -> Vec<ObjectRef<WebApplication>> {
    let (Some(namespace), Some(name)) = (object.meta().namespace.as_deref(), object.meta().name.as_deref()) else {
        return Vec::new();
    };
    store
        .state()
        .iter()
        .filter(|app| app.namespace().as_deref() == Some(namespace))
        .filter(|app| config_hash::references_object(app, source, name))
        .map(|app| ObjectRef::from_obj(app.as_ref()))
        .collect()
}

async fn reconcile(app: Arc<WebApplication>, ctx: Arc<Context>) -> Result<Action> {
    let namespace = app.namespace().unwrap_or_else(|| "default".to_string());
    let api = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace);
    finalizer(&api, FINALIZER, app, |event| async {
        match event {
            Finalizer::Apply(app) => apply(&ctx, &app).await,
            Finalizer::Cleanup(app) => {
                let (namespace, name) = identity(&app);
                crate::metrics::forget(&namespace, &name);
                cleanup::run(&ctx, &app).await.map(|()| Action::await_change())
            }
        }
    })
    .await
    .map_err(|error| Error::Finalizer(error.to_string()))
}

fn error_policy(_app: Arc<WebApplication>, error: &Error, _ctx: Arc<Context>) -> Action {
    tracing::warn!(%error, "will retry");
    Action::requeue(Duration::from_secs(30))
}

// A dependency's outcome, with the problems a person has to fix kept
// as messages rather than errors
fn settle(
    source: &str,
    outcome: Result<Outcome>,
    provided: &mut Provided,
    origins: &mut Vec<variables::Origin>,
    problems: &mut Vec<String>,
    pending: &mut Vec<String>,
) -> Result<()> {
    match outcome {
        Ok(Outcome::Ready(more)) => {
            origins.push(variables::Origin {
                source: source.to_string(),
                env: more.env.clone(),
                env_from: more.env_from.clone(),
            });
            provided.env_from.extend(more.env_from);
            provided.env.extend(more.env);
            Ok(())
        }
        Ok(Outcome::Pending(message)) => {
            pending.push(message);
            Ok(())
        }
        Err(Error::MissingService(message) | Error::NotPermitted(message)) => {
            problems.push(message);
            Ok(())
        }
        Err(error) => Err(error),
    }
}

async fn apply(ctx: &Context, original: &WebApplication) -> Result<Action> {
    let (namespace, name) = identity(original);
    let generation = original.metadata.generation;
    let previous = original.status.clone().unwrap_or_default();
    let mut conditions = previous.conditions.clone();

    // 0. Which image it's to run, and what that image's labels ask for.
    // First, so what a new image asks for is provisioned before its
    // migrations run (labels.rs).
    let found = source::sync(ctx, original).await;
    // How the check stands, for Prometheus (metrics.rs)
    match original.forge_name() {
        Some(forge) => crate::metrics::record(
            &namespace,
            &name,
            forge,
            found.checked_at.as_deref().or(previous.last_checked.as_deref()),
            found
                .failing
                .or(found.problem.as_ref().map(|_| crate::metrics::Reason::Other)),
        ),
        None => crate::metrics::forget(&namespace, &name),
    }
    let release = found.release.clone().or(previous.release.clone());
    let mut current = original.clone();
    current.status.get_or_insert_with(Default::default).release = release;
    let desired = current.desired_image();
    match current.promotion() {
        Some((ok, reason, message)) => conditions::set(&mut conditions, PROMOTED, ok, reason, message, generation),
        None => conditions::remove(&mut conditions, PROMOTED),
    }

    let mut detected = previous.detected.clone();
    let effective = if labels::enabled(original) {
        match labels::read(ctx, original, &desired, previous.detected.as_ref()).await? {
            Ok(read) => {
                let asked = labels::parse(&read);
                let earlier = previous
                    .detected
                    .as_ref()
                    .map(|each| each.applied.clone())
                    .unwrap_or_default();
                let offered = if labels::needs_offerings(&asked, &earlier) {
                    labels::offered(ctx, &namespace).await?
                } else {
                    Vec::new()
                };
                let labels::Filled {
                    app: effective,
                    applied,
                    unmatched,
                } = labels::fill(original, &desired, &asked, &earlier, &offered);
                let (ok, message) = labels::summary(&asked, &applied, &unmatched);
                let reason = if ok {
                    "Read"
                } else if asked.unknown.is_empty() && asked.invalid.is_empty() {
                    labels::NO_OFFERING
                } else {
                    "UnknownLabels"
                };
                conditions::set(&mut conditions, LABELS_READ, ok, reason, message, generation);
                detected = Some(DetectedStatus {
                    image: desired.clone(),
                    labels: read,
                    applied,
                });
                effective
            }
            Err(problem) => {
                // What was filled in before stands until they can be read
                conditions::set(&mut conditions, LABELS_READ, false, "NotRead", problem, generation);
                let earlier = previous
                    .detected
                    .as_ref()
                    .map(|each| each.applied.clone())
                    .unwrap_or_default();
                let offered = if labels::needs_offerings(&labels::Asked::default(), &earlier) {
                    labels::offered(ctx, &namespace).await?
                } else {
                    Vec::new()
                };
                labels::fill(original, &desired, &labels::Asked::default(), &earlier, &offered).app
            }
        }
    } else {
        detected = None;
        conditions::set(
            &mut conditions,
            LABELS_READ,
            true,
            "Off",
            "spec.detect is false, so the image's labels are ignored",
            generation,
        );
        original.clone()
    };

    // 0b. Where its volumes are, which holds its pods to their nodes,
    // and any of them asked to be elsewhere moved there (moves.rs).
    // While one's being moved, it's held at no copies, and once one's
    // moved, its claim is the new one.
    let mut effective = effective;
    let placed = volumes::placement(ctx, &effective).await?;
    let asks_for_a_node = effective.spec.volumes.iter().any(|volume| volume.node.is_some());
    let moved = if asks_for_a_node || placed.iter().any(|volume| volume.moving.is_some()) {
        moves::ensure(ctx, &effective, placed).await?
    } else {
        moves::Moves {
            volumes: placed,
            ..Default::default()
        }
    };
    effective.status.get_or_insert_with(Default::default).volumes = moved.volumes.clone();
    if moved.holding {
        effective.spec.replicas = 0;
    }
    if asks_for_a_node || moved.active {
        let failed = moved.volumes.iter().any(|volume| {
            volume
                .moving
                .as_ref()
                .is_some_and(|moving| moving.phase == moves::FAILED)
        });
        let (ok, reason) = if failed {
            (false, "MoveFailed")
        } else if moved.active {
            (false, "Moving")
        } else {
            (true, "Placed")
        };
        conditions::set(
            &mut conditions,
            VOLUMES_PLACED,
            ok,
            reason,
            moved.notes.join("; "),
            generation,
        );
    }
    let placed = moved.volumes;
    let app = &effective;

    // 1. What it depends on
    let mut provided = Provided::default();
    let mut origins = Vec::new();
    let mut problems = Vec::new();
    let mut pending = Vec::new();
    // The environment it is, kept apart from the rest of the namespace
    let was_separate = conditions.iter().any(|condition| condition.type_ == SEPARATED);
    match separation::ensure(ctx, original, was_separate).await? {
        separation::Standing::None => conditions::remove(&mut conditions, SEPARATED),
        separation::Standing::Problem(problem) => {
            conditions::set(
                &mut conditions,
                SEPARATED,
                false,
                "NotAnEnvironment",
                problem.clone(),
                generation,
            );
            problems.push(problem);
        }
        separation::Standing::Separated(ok, reason, message) => {
            conditions::set(&mut conditions, SEPARATED, ok, reason, message, generation)
        }
    }
    // Its volumes asked to be on different nodes
    if let Err(problem) = volumes::asked_node(app) {
        problems.push(problem);
    }
    // GPUs it can't be given: where a volume is asked to be is where it
    // will be, once it's moved
    let headed: Vec<_> = placed
        .iter()
        .map(|volume| {
            let asked = app
                .spec
                .volumes
                .iter()
                .find(|spec| spec.name == volume.name)
                .and_then(|spec| spec.node.clone());
            crate::crd::VolumeStatus {
                node: asked.or_else(|| volume.node.clone()),
                ..volume.clone()
            }
        })
        .collect();
    if let Some(problem) = gpu::check(app) {
        problems.push(problem);
    } else if let Some(problem) = gpu::volume_problem(ctx, app, &headed).await? {
        problems.push(problem);
    }
    // Where it runs, which a namespace requiring its region overrules
    match region::ensure(ctx, app).await {
        Ok(()) => {}
        Err(Error::NotPermitted(message)) => problems.push(message),
        Err(error) => return Err(error),
    }
    if app.spec.postgres.is_some() {
        settle(
            "postgres",
            postgres::ensure(ctx, app).await,
            &mut provided,
            &mut origins,
            &mut problems,
            &mut pending,
        )?;
    }
    if app.spec.bucket.is_some() {
        settle(
            "bucket",
            bucket::ensure(ctx, app).await,
            &mut provided,
            &mut origins,
            &mut problems,
            &mut pending,
        )?;
    }
    if app.spec.rabbitmq.is_some() {
        settle(
            "rabbitmq",
            rabbitmq::ensure(ctx, app).await,
            &mut provided,
            &mut origins,
            &mut problems,
            &mut pending,
        )?;
    }
    if !app.spec.volumes.is_empty() {
        settle(
            "volumes",
            volumes::ensure(ctx, app).await,
            &mut provided,
            &mut origins,
            &mut problems,
            &mut pending,
        )?;
    }
    if !app.spec.connections.is_empty() {
        settle(
            "connections",
            connections::ensure(ctx, app).await,
            &mut provided,
            &mut origins,
            &mut problems,
            &mut pending,
        )?;
    }
    // Its secrets and the namespace's shared values, which hold the
    // rollout until each has a value
    let mut environment_status = None;
    let mut given_env = Vec::new();
    if !app.spec.secrets.is_empty() || !app.spec.shared.is_empty() {
        let (outcome, status) = environment::ensure(ctx, app).await;
        if let Ok(Outcome::Ready(ready)) = &outcome {
            given_env.clone_from(&ready.env);
        }
        environment_status = Some(status);
        settle(
            "environment",
            outcome,
            &mut provided,
            &mut origins,
            &mut problems,
            &mut pending,
        )?;
    }
    // Its own offering, which waits on nothing: the offering's status
    // says when its Service is there
    connections::ensure_offered(ctx, app).await?;

    // 2. The forge, as found above
    if app.has_forge() {
        match &found.webhook_problem {
            None => conditions::set(&mut conditions, WEBHOOK, true, "Registered", "", generation),
            Some(problem) => conditions::set(
                &mut conditions,
                WEBHOOK,
                false,
                "NotRegistered",
                problem.clone(),
                generation,
            ),
        }
    }
    if let Some(problem) = &found.problem {
        let forge = app.forge_name().unwrap_or("the forge");
        // A wait is logged once where it starts (forge/pace.rs), not
        // by every application keeping it on every pass
        let message = if found.waiting_until.is_some() {
            tracing::debug!(%namespace, %name, %problem, "waiting to check the forge");
            format!("couldn't check {forge} for the newest release: {problem}")
        } else {
            tracing::warn!(%namespace, %name, %problem, "couldn't check the forge");
            format!("couldn't check {forge} for the newest release, so it's tried again shortly: {problem}")
        };
        conditions::set(
            &mut conditions,
            RELEASE_CHECKED,
            false,
            "CheckFailed",
            message,
            generation,
        );
    } else if found.checked_at.is_some() {
        match &found.no_image {
            None => conditions::set(&mut conditions, RELEASE_CHECKED, true, "Checked", "", generation),
            // The forge answered, so this waits for the next poll rather
            // than being tried again shortly
            Some(why) => conditions::set(
                &mut conditions,
                RELEASE_CHECKED,
                false,
                "NoImage",
                why.clone(),
                generation,
            ),
        }
    }

    // 3. The port, for the image about to run. The Service and the
    // route follow it, or keep the port they had while it isn't known.
    let mut image_ports = previous.image_ports.clone();
    let desired_port = port::resolve(ctx, app, &desired, &mut image_ports).await?;
    let port_problem = desired_port.as_ref().err().cloned();
    let service_port = desired_port.as_ref().ok().copied().or(previous.port);
    let mut image_users = previous.image_users.clone();
    let desired_user = user::resolve(ctx, app, &desired, &mut image_users).await?;

    // An environment's sign-in, before its route: one that's meant to
    // be behind it and can't be is given no route
    let had_sign_in = conditions.iter().any(|condition| condition.type_ == SIGN_IN);
    let (serve, gated) = match gate::ensure(ctx, original, had_sign_in).await? {
        Some(standing) => {
            conditions::set(
                &mut conditions,
                SIGN_IN,
                standing.required,
                standing.reason,
                standing.message,
                generation,
            );
            (standing.serve, standing.gated)
        }
        None => {
            conditions::remove(&mut conditions, SIGN_IN);
            (true, false)
        }
    };

    // 4. How it's reached, on the hostnames it's given. One refused
    // doesn't hold the rollout up: the application runs, and is served
    // on the rest.
    let mut hostnames_refused = conditions
        .iter()
        .any(|condition| condition.type_ == HOSTNAMES && condition.status == "False");
    let url = match service_port {
        Some(port) => match network::ensure(ctx, app, port, serve, gated).await {
            Ok(reached) => {
                let hostnames = &reached.hostnames;
                hostnames_refused = !hostnames.refused.is_empty();
                // Served for now, where enforcing would refuse
                let unheld = format!(
                    "{}. It's served for now; a cluster that enforces domains wouldn't. A domain is held by proving it, on the namespace's DNS tab in Meteorologist or with a Domain.",
                    hostnames.warnings()
                );
                let (reason, message) = if hostnames_refused && !hostnames.unheld.is_empty() {
                    ("Refused", format!("{}. Also: {unheld}", hostnames.refusals()))
                } else if hostnames_refused {
                    ("Refused", hostnames.refusals())
                } else if !hostnames.unheld.is_empty() {
                    ("NotHeld", unheld)
                } else {
                    ("Accepted", String::new())
                };
                conditions::set(
                    &mut conditions,
                    HOSTNAMES,
                    !hostnames_refused,
                    reason,
                    message,
                    generation,
                );
                reached.url
            }
            Err(Error::MissingService(message) | Error::NotPermitted(message)) => {
                problems.push(message);
                None
            }
            Err(error) => return Err(error),
        },
        // Nothing to point a route at until there's a port
        None => previous.url.clone(),
    };

    let provisioned = problems.is_empty() && pending.is_empty();
    let (reason, message) = if !problems.is_empty() {
        ("Blocked", problems.join("; "))
    } else if !pending.is_empty() {
        ("Waiting", pending.join("; "))
    } else {
        ("Provisioned", String::new())
    };
    conditions::set(&mut conditions, PROVISIONED, provisioned, reason, message, generation);

    // 5. The rollout
    let mut deployed = previous.deployed_image.clone();
    let mut migration_job = None;
    let mut rolled_out = false;
    // When the Deployment last rolled out, for an application whose
    // status doesn't say when it was deployed
    let mut last_rollout = None;
    if provisioned {
        if let Some(port) = service_port {
            resources::apply(
                &Api::<Service>::namespaced(ctx.client.clone(), &namespace),
                &name,
                &workload::service(app, port),
            )
            .await?;
        }

        let mut run = deployed.clone();
        if deployed.as_deref() != Some(desired.as_str()) {
            if let Some(problem) = &port_problem {
                // Not migrated for either: the schema shouldn't move
                // ahead of an image that can't be run
                conditions::set(
                    &mut conditions,
                    ROLLED_OUT,
                    false,
                    "PortUnknown",
                    problem.clone(),
                    generation,
                );
            } else if app.spec.migrations.is_some() {
                let (job, state) = migrations::ensure(
                    ctx,
                    app,
                    &desired,
                    &provided.env_from,
                    &provided.env,
                    desired_user.as_deref(),
                )
                .await?;
                match state {
                    migrations::JobState::Succeeded => run = Some(desired.clone()),
                    migrations::JobState::Running => {
                        conditions::set(
                            &mut conditions,
                            ROLLED_OUT,
                            false,
                            "Migrating",
                            format!("running {job} for {desired}"),
                            generation,
                        );
                        migration_job = Some(job);
                    }
                    migrations::JobState::Waiting(running) => {
                        conditions::set(
                            &mut conditions,
                            ROLLED_OUT,
                            false,
                            "Migrating",
                            format!("waiting for {running} to finish before migrating for {desired}"),
                            generation,
                        );
                        migration_job = Some(job);
                    }
                    migrations::JobState::Failed(message) => {
                        conditions::set(
                            &mut conditions,
                            ROLLED_OUT,
                            false,
                            "MigrationFailed",
                            format!("{job} failed, so {desired} wasn't rolled out: {message}"),
                            generation,
                        );
                        migration_job = Some(job);
                    }
                }
            } else {
                run = Some(desired.clone());
            }
        }

        // The port of the image actually running, which is the old
        // image's own while migrations run for a new one
        let run_port = run.as_deref().and_then(|image| {
            if image == desired {
                desired_port.as_ref().ok().copied()
            } else {
                app.spec
                    .port
                    .or_else(|| port::cached(&image_ports, image))
                    .or(previous.port)
            }
        });

        if let (Some(image), Some(port)) = (run, run_port) {
            let deployments = Api::<Deployment>::namespaced(ctx.client.clone(), &namespace);
            let run_user = if image == desired {
                desired_user.clone()
            } else {
                user::cached(&image_users, &image)
            };
            let mut deployment = workload::deployment(
                app,
                &image,
                port,
                &provided.env_from,
                &provided.env,
                run_user.as_deref(),
            );
            // A changed value it reads restarts it
            config_hash::annotate(
                &mut deployment,
                config_hash::compute(&ctx.client, &namespace, app, &given_env).await?,
            );
            let applied = resources::apply(&deployments, &name, &deployment).await?;
            rolled_out = workload::rolled_out(&applied, app.spec.replicas) && image == desired;
            last_rollout = workload::last_rollout(&applied);
            deployed = Some(image);
            if migration_job.is_none() && port_problem.is_none() {
                let (reason, message) = if rolled_out {
                    ("RolledOut", String::new())
                } else {
                    ("Progressing", format!("rolling out {desired}"))
                };
                conditions::set(&mut conditions, ROLLED_OUT, rolled_out, reason, message, generation);
            }
        }
    } else {
        conditions::set(
            &mut conditions,
            ROLLED_OUT,
            false,
            "WaitingForDependencies",
            "",
            generation,
        );
    }

    // 6. The pods
    if deployed.is_some() {
        let health = pods::assess(&pods::list(ctx, app).await?, app.spec.replicas, Timestamp::now());
        conditions::set(
            &mut conditions,
            HEALTHY,
            health.state == pods::State::Healthy,
            health.reason(),
            health.message,
            generation,
        );
    } else {
        conditions::set(&mut conditions, HEALTHY, false, "NotDeployed", "", generation);
    }

    let ready = provisioned && rolled_out && !hostnames_refused;
    conditions::set(
        &mut conditions,
        READY,
        ready,
        if ready { "Ready" } else { "NotReady" },
        "",
        generation,
    );

    // Only the images still in play; the spec's own port needs none
    port::prune(&mut image_ports, &[deployed.as_deref(), Some(desired.as_str())]);
    user::prune(&mut image_users, &[deployed.as_deref(), Some(desired.as_str())]);
    // What it's given, by name and source, for whoever configures it:
    // the keys of each Secret loaded whole, never their values
    let secrets = Api::<Secret>::namespaced(ctx.client.clone(), &namespace);
    let mut secret_keys = BTreeMap::new();
    for name in origins.iter().flat_map(|origin| origin.env_from.iter()) {
        if let Some(secret) = secrets.get_opt(name).await? {
            let keys = secret.data.unwrap_or_default().into_keys().collect::<Vec<_>>();
            secret_keys.insert(name.clone(), keys);
        }
    }
    let given_variables = variables::list(&origins, &app.spec.env, &secret_keys);

    let mut status = json!({
        "observedGeneration": generation,
        "conditions": conditions,
        "deployedImage": deployed,
        "deployedAt": workload::deployed_at(
            (previous.deployed_image.as_deref(), previous.deployed_at.as_deref()),
            deployed.as_deref(),
            last_rollout,
            &Timestamp::now().to_string(),
        ),
        "migrationJob": migration_job,
        "url": url,
        "port": service_port,
        "imagePorts": image_ports,
        "imageUsers": image_users,
        // Null when it has none, so a merge patch takes away an old one
        "environment": environment_status,
        "detected": detected,
        "variables": given_variables,
        "volumes": placed,
    });
    if let Some(webhook) = &found.webhook {
        status["webhook"] = json!(webhook);
    }
    if let Some(release) = &found.release {
        status["release"] = json!(release);
    }
    if let Some(checked) = &found.checked_at {
        status["lastChecked"] = json!(checked);
    }
    let api = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace);
    api.patch_status(
        &name,
        &PatchParams::default(),
        &Patch::Merge(json!({ "status": status })),
    )
    .await?;

    // What changed in this pass, for whoever asks later what happened
    // (events.rs). After the status, so neither says what the other
    // doesn't.
    let happened = events::changes(
        &previous.conditions,
        &conditions,
        previous.deployed_image.as_deref(),
        deployed.as_deref(),
    );
    events::publish(ctx, original, &happened).await;

    // A failed forge check is tried again within minutes, not at the
    // settled pace, since the rollout may be on a stale tag until it
    // works
    Ok(if !problems.is_empty() || port_problem.is_some() || hostnames_refused {
        Action::requeue(BLOCKED_REQUEUE)
    } else if let Some(until) = found.waiting_until {
        // Nothing is asked of the forge before then, so there's
        // nothing to come back sooner for
        Action::requeue(until_or_settled(until, Timestamp::now(), ready))
    } else if found.problem.is_some() {
        Action::requeue(BLOCKED_REQUEUE)
    } else if !ready {
        Action::requeue(PENDING_REQUEUE)
    } else {
        Action::requeue(SETTLED_REQUEUE)
    })
}

#[cfg(test)]
pub mod tests {
    use super::{PENDING_REQUEUE, SETTLED_REQUEUE, until_or_settled};
    use crate::crd::{ImageSpec, WebApplication, WebApplicationSpec};
    use k8s_openapi::jiff::{SignedDuration, Timestamp};
    use std::time::Duration;

    #[test]
    fn waits_for_the_forge_no_longer_than_a_settled_pass() {
        let now: Timestamp = "2026-12-26T01:50:10Z".parse().unwrap();
        let wait = |seconds: i64, ready| until_or_settled(now + SignedDuration::from_secs(seconds), now, ready);
        // Comes back when the forge may be asked again
        assert_eq!(wait(90, true), Duration::from_secs(90));
        // An hour's wait doesn't put off everything else a pass does
        assert_eq!(wait(3600, true), SETTLED_REQUEUE);
        // One that has just ended, or ended a moment ago
        assert_eq!(wait(1, true), PENDING_REQUEUE);
        assert_eq!(wait(-5, true), PENDING_REQUEUE);
        // A rollout under way is still watched closely
        assert_eq!(wait(3600, false), PENDING_REQUEUE);
    }

    /// An application as the API would hand it over, with a uid.
    pub fn app() -> WebApplication {
        let mut app = WebApplication::new(
            "shop",
            WebApplicationSpec {
                image: ImageSpec {
                    repository: "registry.gitlab.com/acme/shop".into(),
                    tag: "main".into(),
                },
                replicas: 1,
                port: Some(8080),
                ..Default::default()
            },
        );
        app.metadata.namespace = Some("team".into());
        app.metadata.uid = Some("0000-1111".into());
        app
    }
}
