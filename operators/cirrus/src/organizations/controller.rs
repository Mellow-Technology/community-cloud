//! @file
//! The Organization controller: its namespaces, then their limits,
//! then who's let in, in that order, so nobody has a namespace before
//! it has a quota. Its agents come after its people's access, into the
//! same namespaces (agents.rs). Its people's groups in Authentik come
//! last: they're what lets someone in, and the only part that can fail
//! for a reason outside the cluster's own API.
//!
//! A namespace that can't be the organization's doesn't hold up the
//! rest. A spec that can't be read, or a plan that isn't there, does:
//! nothing new is made or opened. Access is still taken away from a
//! namespace that's off the list. And the limits already in force are
//! still shared out, since each quota is only right for what the other
//! namespaces used when it was written, and left alone they would add
//! up to more than the organization's.
//!
//! It looks again when anything it made changes, so a quota or a
//! RoleBinding edited by hand is put back, when what a namespace uses
//! does, and when the organization's plan does. Nothing tells it about
//! Authentik, so that's looked at every few minutes, and when the
//! Organization itself changes. Not every time round: a busy
//! organization's use changes with each pod, and its limits can't wait
//! while everyone in it is looked up again.
//!
//! An organization has a finalizer, for what isn't Kubernetes's to
//! clean up: deleting one waits until its groups are gone, so nobody is
//! left in a group an application may still go by.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use futures::StreamExt;
use k8s_openapi::api::core::v1::{ConfigMap, LimitRange, Namespace, ResourceQuota, ServiceAccount};
use k8s_openapi::api::rbac::v1::RoleBinding;
use k8s_openapi::jiff::Timestamp;
use kube::api::{Api, DeleteParams, ListParams, Patch, PatchParams, PostParams};
use kube::runtime::controller::{self, Action, Controller};
use kube::runtime::finalizer::{Event as Finalizer, finalizer};
use kube::runtime::reflector::ObjectRef;
use kube::runtime::watcher;
use kube::{Client, Resource, ResourceExt};
use serde_json::json;

use super::agents::{self, AGENTS_LABEL, Agents};
use super::authentik::Authentik;
use super::ledger::Ledger;
use super::people::{self, Post, Report};
use super::pool::{self, Amounts};
use super::{
    ContainerDefaults, MemberState, NamespaceState, ORGANIZATION_LABEL, Organization, OrganizationAgent,
    OrganizationGroupStatus, OrganizationMemberStatus, OrganizationNamespaceStatus, OrganizationPlan,
    OrganizationStatus, POOLED_LABEL, Role, amounts, objects,
};
use crate::conditions::{
    self, ACCESS_BOUND, AGENTS_READY, LIMITS_APPLIED, NAMESPACES_READY, PEOPLE_READY, READY, WITHIN_LIMITS,
};
use crate::error::{Error, Result};
use crate::forge::builder::is_builds_namespace;
use crate::isolation::is_platform;
use crate::mailer::client::Mailer;
use crate::naming::organization_namespace;
use crate::resources::{self, FIELD_MANAGER, is_not_found};
use crate::settings::Settings;

// Once settled. What changes is watched; this catches a missed event.
const SETTLED_REQUEUE: Duration = Duration::from_secs(5 * 60);

// For problems a person has to fix, some of them where nothing is
// watched: a namespace that isn't the organization's has no label to
// find it by
const BLOCKED_REQUEUE: Duration = Duration::from_secs(60);

// On an Organization while Cirrus may have made something for it in
// Authentik
const FINALIZER: &str = "community-cloud.technology/organization-people";

// How long what Authentik said holds. Less than the requeues above, so
// each of those does look again
const PEOPLE_SETTLED: Duration = Duration::from_secs(4 * 60);
const PEOPLE_BLOCKED: Duration = Duration::from_secs(45);

// How long before an invitation that couldn't be emailed is tried
// again. Longer: a mail server asked every minute to take something it
// has refused starts to think badly of the cluster
const PEOPLE_UNSENT: Duration = Duration::from_secs(10 * 60);

// PeopleReady's reason when that's all that's wrong
const UNSENT: &str = "InvitationsUnsent";

pub struct Context {
    pub client: Client,
    pub settings: Settings,
    pub ledger: Arc<Ledger>,
    /// What came of each organization's people last time
    people: Mutex<HashMap<String, Looked>>,
}

/// What came of looking at an organization's people, and what it was
/// then.
#[derive(Clone)]
struct Looked {
    generation: Option<i64>,
    open: bool,
    at: Instant,
    people: People,
    members: Vec<OrganizationMemberStatus>,
}

impl Looked {
    /// Whether it still holds for the organization as it is now.
    fn holds(&self, generation: Option<i64>, open: bool, now: Instant) -> bool {
        let lasts = match self.people {
            People::Problem(UNSENT, _) => PEOPLE_UNSENT,
            People::Problem(..) => PEOPLE_BLOCKED,
            People::Unused | People::Ready(_) => PEOPLE_SETTLED,
        };
        self.generation == generation && self.open == open && now.duration_since(self.at) < lasts
    }
}

pub async fn run(client: Client, settings: Settings, ledger: Arc<Ledger>) {
    let context = Arc::new(Context {
        client: client.clone(),
        settings,
        ledger: ledger.clone(),
        people: Mutex::default(),
    });
    let labelled = || watcher::Config::default().labels(ORGANIZATION_LABEL);
    // What's in an organization's agents' namespace, and the namespace
    let agents = || watcher::Config::default().labels(AGENTS_LABEL);
    let organizations_controller =
        Controller::new(Api::<Organization>::all(client.clone()), watcher::Config::default());
    let organizations = organizations_controller.store();
    let homes = organizations.clone();
    organizations_controller
        .watches(Api::<Namespace>::all(client.clone()), labelled(), |each| owner(&each))
        .watches(Api::<ResourceQuota>::all(client.clone()), labelled(), |each| {
            owner(&each)
        })
        .watches(Api::<LimitRange>::all(client.clone()), labelled(), |each| owner(&each))
        .watches(Api::<RoleBinding>::all(client.clone()), labelled(), |each| owner(&each))
        // An agent carries no label saying whose it is: its owners
        // write it, and it's the namespace that says
        .watches(
            Api::<OrganizationAgent>::all(client.clone()),
            watcher::Config::default(),
            move |agent| {
                let namespace = agent.namespace().unwrap_or_default();
                homes
                    .state()
                    .into_iter()
                    .filter(|organization| organization_namespace(&organization.name_any()) == namespace)
                    .map(|organization| ObjectRef::from_obj(organization.as_ref()))
                    .collect::<Vec<_>>()
            },
        )
        .watches(Api::<Namespace>::all(client.clone()), agents(), |each| {
            agents_owner(&each)
        })
        .watches(Api::<ServiceAccount>::all(client.clone()), agents(), |each| {
            agents_owner(&each)
        })
        .watches(Api::<ConfigMap>::all(client.clone()), agents(), |each| {
            agents_owner(&each)
        })
        .watches(Api::<RoleBinding>::all(client.clone()), agents(), |each| {
            agents_owner(&each)
        })
        .watches(
            Api::<OrganizationPlan>::all(client),
            watcher::Config::default(),
            move |plan| {
                let name = plan.name_any();
                organizations
                    .state()
                    .into_iter()
                    .filter(|organization| organization.plan() == Some(name.as_str()))
                    .map(|organization| ObjectRef::from_obj(organization.as_ref()))
                    .collect::<Vec<_>>()
            },
        )
        .shutdown_on_signal()
        .run(reconcile, error_policy, context)
        .for_each(|result| {
            let ledger = ledger.clone();
            async move {
                match result {
                    // One that was deleted, whose namespaces are still
                    // labelled as its own and so still point at it
                    Err(controller::Error::ObjectNotFound(organization)) => ledger.forget(&organization.name),
                    Ok(_) => {}
                    Err(error) => tracing::warn!(%error, "Organization reconcile failed"),
                }
            }
        })
        .await;
}

/// The organization something is labelled as.
fn owner<K: Resource>(object: &K) -> Option<ObjectRef<Organization>> {
    object
        .meta()
        .labels
        .as_ref()?
        .get(ORGANIZATION_LABEL)
        .map(|name| ObjectRef::new(name))
}

/// The organization whose agents something is labelled as being for.
fn agents_owner<K: Resource>(object: &K) -> Option<ObjectRef<Organization>> {
    object
        .meta()
        .labels
        .as_ref()?
        .get(AGENTS_LABEL)
        .map(|name| ObjectRef::new(name))
}

fn error_policy(_organization: Arc<Organization>, error: &Error, _ctx: Arc<Context>) -> Action {
    tracing::warn!(%error, "will retry");
    Action::requeue(Duration::from_secs(30))
}

/// What an organization is to have, when its spec and plan can be read.
struct Wanted {
    limits: Amounts,
    defaults: ContainerDefaults,
}

/// What the organization asks for, or why that can't be told: a
/// condition's reason and message.
async fn wanted(
    ctx: &Context,
    organization: &Organization,
) -> Result<std::result::Result<Wanted, (&'static str, String)>> {
    let problems = organization.problems(&ctx.settings);
    if !problems.is_empty() {
        return Ok(Err(("Invalid", problems.join("; "))));
    }
    let plan = match organization.plan() {
        None => None,
        Some(name) => match Api::<OrganizationPlan>::all(ctx.client.clone()).get_opt(name).await? {
            Some(plan) => Some(plan),
            None => {
                return Ok(Err((
                    "PlanNotFound",
                    format!("there's no OrganizationPlan called {name}"),
                )));
            }
        },
    };
    let limits = pool::limits(
        organization.spec.limits.as_ref(),
        plan.as_ref().map(|plan| &plan.spec.limits),
    );
    let defaults = pool::container_defaults(plan.as_ref().and_then(|plan| plan.spec.container_defaults.as_ref()));
    Ok(match (limits, defaults) {
        (Ok(limits), Ok(defaults)) => Ok(Wanted { limits, defaults }),
        (limits, defaults) => {
            let problems: Vec<String> = [limits.err(), defaults.err()].into_iter().flatten().flatten().collect();
            Err(("InvalidLimits", problems.join("; ")))
        }
    })
}

/// Why a namespace that's there isn't the organization's to have, if
/// it isn't. The label alone isn't enough: one put on the cluster's
/// own namespace by mistake would let a customer in to it.
pub fn refusal(organization: &str, namespace: &Namespace, settings: &Settings) -> Option<String> {
    let name = namespace.name_any();
    if super::is_reserved(&name, settings)
        || is_platform(&name, namespace.labels(), settings)
        || is_builds_namespace(namespace.metadata.labels.as_ref())
    {
        return Some("it's the cluster's own".to_string());
    }
    match namespace.labels().get(ORGANIZATION_LABEL) {
        Some(label) if label == organization => None,
        Some(other) => Some(format!("it belongs to the organization {other}")),
        None => Some(format!(
            "it was there already; label it {ORGANIZATION_LABEL}={organization} to give it, and what's in it, to this organization"
        )),
    }
}

/// The namespace, made if it isn't there.
async fn ensure_namespace(client: &Client, organization: &str, name: &str) -> Result<Namespace> {
    let namespaces = Api::<Namespace>::all(client.clone());
    if let Some(found) = namespaces.get_opt(name).await? {
        return Ok(found);
    }
    let made = objects::namespace(organization, name);
    match namespaces.create(&PostParams::default(), &made).await {
        Ok(made) => {
            tracing::info!(organization, namespace = name, "made a namespace");
            Ok(made)
        }
        // Someone else made it in between, and it may be theirs
        Err(kube::Error::Api(response)) if response.code == 409 => Ok(namespaces.get(name).await?),
        Err(error) => Err(error.into()),
    }
}

/// The state of each namespace asked for, making the ones that aren't
/// there, and of any other that's still labelled as the organization's.
async fn namespaces(
    ctx: &Context,
    organization: &Organization,
    make: bool,
) -> Result<Vec<OrganizationNamespaceStatus>> {
    let name = organization.name_any();
    let asked = if make { organization.namespaces() } else { Vec::new() };
    let mut found = Vec::new();
    for each in &asked {
        found.push(ensure_namespace(&ctx.client, &name, each).await?);
    }
    let labelled = Api::<Namespace>::all(ctx.client.clone())
        .list(&ListParams::default().labels(&format!("{ORGANIZATION_LABEL}={name}")))
        .await?;
    for namespace in labelled {
        if !asked.contains(&namespace.name_any().as_str()) {
            found.push(namespace);
        }
    }

    let listed = organization.namespaces();
    Ok(found
        .iter()
        .map(|namespace| {
            let own = namespace.name_any();
            let (state, message) = if let Some(why) = refusal(&name, namespace, &ctx.settings) {
                (NamespaceState::Refused, Some(why))
            } else if namespace.metadata.deletion_timestamp.is_some() {
                (NamespaceState::Terminating, Some("it's being deleted".to_string()))
            } else if listed.contains(&own.as_str()) {
                (NamespaceState::Ready, None)
            } else {
                (
                    NamespaceState::Detached,
                    Some("it isn't on the list, so nobody is let in; what runs there still counts".to_string()),
                )
            };
            OrganizationNamespaceStatus {
                name: own,
                state,
                message,
            }
        })
        .collect())
}

/// What a quota says its namespace uses. An amount that can't be read
/// counts as everything it's allowed, so it can't pass for nothing.
pub fn used(quota: &ResourceQuota) -> Amounts {
    let hard = quota.spec.as_ref().and_then(|spec| spec.hard.as_ref());
    quota
        .status
        .iter()
        .filter_map(|status| status.used.as_ref())
        .flatten()
        .map(|(key, quantity)| {
            let amount = amounts::parse(&quantity.0)
                .or_else(|| amounts::parse(&hard?.get(key)?.0))
                .unwrap_or(0);
            (key.clone(), amount)
        })
        .collect()
}

/// The limits last put in force, from the status.
pub fn in_force(status: Option<&OrganizationStatus>) -> Option<Amounts> {
    status?
        .limits
        .as_ref()?
        .iter()
        .map(|(key, quantity)| Some((key.clone(), amounts::parse(quantity)?)))
        .collect()
}

/// What the limits came to.
struct Shared {
    limits: Amounts,
    used: Amounts,
    /// Why they aren't the ones asked for, if they aren't
    kept: Option<String>,
}

/// Share the limits out between the namespaces, each quota being what
/// the others leave.
async fn share_limits(
    ctx: &Context,
    organization: &str,
    members: &[&str],
    asked: Amounts,
    current: Option<&Amounts>,
) -> Result<Shared> {
    let quotas: BTreeMap<String, ResourceQuota> = Api::<ResourceQuota>::all(ctx.client.clone())
        .list(&ListParams::default().labels(&format!("{ORGANIZATION_LABEL}={organization}")))
        .await?
        .into_iter()
        .filter(|quota| quota.name_any() == objects::LIMITS_NAME)
        .filter_map(|quota| Some((quota.namespace()?, quota)))
        .collect();
    let uses: BTreeMap<String, Amounts> = members
        .iter()
        .map(|namespace| {
            let amounts = quotas.get(*namespace).map(used).unwrap_or_default();
            (namespace.to_string(), amounts)
        })
        .collect();
    let total = pool::total(&uses);
    let (limits, kept) = pool::settle(asked, current, &total);
    ctx.ledger.record(organization, &limits, &uses, Instant::now());

    for (namespace, share) in pool::shares(&limits, &uses) {
        let quota = objects::quota(organization, &namespace, &share, members.len() > 1);
        let same = quotas.get(&namespace).is_some_and(|now| {
            now.spec == quota.spec && now.labels().get(POOLED_LABEL) == quota.labels().get(POOLED_LABEL)
        });
        if !same {
            let api = Api::<ResourceQuota>::namespaced(ctx.client.clone(), &namespace);
            resources::apply(&api, objects::LIMITS_NAME, &quota).await?;
        }
    }
    Ok(Shared {
        limits,
        used: total,
        kept,
    })
}

/// Let the organization's people in to these namespaces.
async fn grant_access(ctx: &Context, organization: &Organization, open: &[&str]) -> Result<()> {
    for namespace in open {
        let api = Api::<RoleBinding>::namespaced(ctx.client.clone(), namespace);
        for binding in objects::role_bindings(organization, namespace) {
            resources::apply(&api, &binding.name_any(), &binding).await?;
        }
    }
    Ok(())
}

/// Take the organization's people's access away from every namespace
/// but these.
async fn revoke_access(ctx: &Context, name: &str, open: &[&str]) -> Result<()> {
    let bindings = Api::<RoleBinding>::all(ctx.client.clone())
        .list(&ListParams::default().labels(&format!(
            "app.kubernetes.io/managed-by=cirrus,{ORGANIZATION_LABEL}={name}"
        )))
        .await?;
    for binding in bindings {
        let namespace = binding.namespace().unwrap_or_default();
        if open.contains(&namespace.as_str()) {
            continue;
        }
        tracing::info!(organization = %name, %namespace, "taking an organization's access away");
        match Api::<RoleBinding>::namespaced(ctx.client.clone(), &namespace)
            .delete(&binding.name_any(), &DeleteParams::default())
            .await
        {
            Ok(_) => {}
            Err(error) if is_not_found(&error) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// What became of the organization's people: nothing to say, done, or
/// a condition's reason and message.
#[derive(Clone)]
enum People {
    /// Nobody is listed, and there's no Authentik to list them in
    Unused,
    Ready(String),
    Problem(&'static str, String),
}

/// What's become of the organization's people, from Authentik or from
/// having asked it a moment ago. The status is given what goes with the
/// answer, not left as it was handed in, which may be from before.
async fn people_of(
    ctx: &Context,
    organization: &Organization,
    status: &mut OrganizationStatus,
    open: bool,
) -> Result<People> {
    let name = organization.name_any();
    let generation = organization.metadata.generation;
    let last = ctx
        .people
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&name)
        .filter(|last| last.holds(generation, open, Instant::now()))
        .cloned();
    if let Some(last) = last {
        status.members = last.members;
        return Ok(last.people);
    }
    let people = settle_people(ctx, organization, status, open).await?;
    let looked = Looked {
        generation,
        open,
        at: Instant::now(),
        people: people.clone(),
        members: status.members.clone(),
    };
    ctx.people
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(name, looked);
    Ok(people)
}

/// Put the organization's people in their groups in Authentik. What
/// goes wrong there is said in a condition and doesn't hold up the
/// rest.
async fn settle_people(
    ctx: &Context,
    organization: &Organization,
    status: &mut OrganizationStatus,
    open: bool,
) -> Result<People> {
    let name = organization.name_any();
    let members = &organization.spec.members;
    // Who was invited is read afresh: what's been handed in may be from
    // before the last invitation was written down. It's also what's kept
    // if Authentik can't be asked
    let before = Api::<Organization>::all(ctx.client.clone())
        .get_opt(&name)
        .await?
        .and_then(|fresh| fresh.status)
        .map(|status| status.members)
        .unwrap_or_default();
    status.members = before.clone();
    let authentik = match Authentik::connect(&ctx.client, &ctx.settings).await {
        Ok(Some(authentik)) => authentik,
        Ok(None) if members.is_empty() => {
            status.members.clear();
            return Ok(People::Unused);
        }
        Ok(None) => {
            return Ok(People::Problem(
                "NotSetUp",
                "Cirrus has no account in Authentik to let people in with: run the installer's cirrus package once Authentik is installed".to_string(),
            ));
        }
        Err(Error::Kube(error)) => return Err(error.into()),
        Err(error) => return Ok(People::Problem("AuthentikUnavailable", error.to_string())),
    };
    let mailer = Mailer::connect(&ctx.settings)?;
    let title = organization.spec.title.as_deref().map(str::trim).unwrap_or_default();
    let post = Post::new(mailer.as_ref(), if title.is_empty() { &name } else { title });
    match people::sync(&authentik, &name, members, &before, open, &post, Timestamp::now()).await {
        Ok(Report {
            members,
            mut problems,
            unsent,
        }) => {
            status.members = members;
            if problems.is_empty() && unsent.is_empty() {
                Ok(People::Ready(waiting_on(&status.members)))
            } else if problems.is_empty() {
                Ok(People::Problem(UNSENT, unsent.join("; ")))
            } else {
                problems.extend(unsent);
                Ok(People::Problem("PeopleRefused", problems.join("; ")))
            }
        }
        Err(Error::Kube(error)) => Err(error.into()),
        Err(error) => Ok(People::Problem("AuthentikUnavailable", error.to_string())),
    }
}

/// Who hasn't joined yet, as a sentence, or nothing.
fn waiting_on(members: &[OrganizationMemberStatus]) -> String {
    [
        (MemberState::Invited, "invited and not joined yet"),
        (MemberState::Lapsed, "whose invitation lapsed"),
        (MemberState::Gone, "whose account is gone"),
    ]
    .iter()
    .filter_map(|(state, what)| {
        let count = members.iter().filter(|member| member.state == *state).count();
        (count > 0).then(|| format!("{count} {what}"))
    })
    .collect::<Vec<_>>()
    .join("; ")
}

/// Write the status. Applied rather than merged: a merge would keep a
/// limit in the status after it was taken off the plan.
async fn write_status(ctx: &Context, name: &str, status: &OrganizationStatus) -> Result<()> {
    Api::<Organization>::all(ctx.client.clone())
        .patch_status(
            name,
            &PatchParams::apply(FIELD_MANAGER).force(),
            &Patch::Apply(json!({
                "apiVersion": Organization::api_version(&()),
                "kind": Organization::kind(&()),
                "metadata": { "name": name },
                "status": status,
            })),
        )
        .await?;
    Ok(())
}

async fn reconcile(organization: Arc<Organization>, ctx: Arc<Context>) -> Result<Action> {
    let api = Api::<Organization>::all(ctx.client.clone());
    finalizer(&api, FINALIZER, organization, |event| async {
        match event {
            Finalizer::Apply(organization) => apply(&ctx, &organization).await,
            Finalizer::Cleanup(organization) => cleanup(&ctx, &organization).await.map(|()| Action::await_change()),
        }
    })
    .await
    .map_err(|error| Error::Finalizer(error.to_string()))
}

/// End an organization that's being deleted: its people's access to its
/// namespaces and its agents', its agents themselves, then its groups.
async fn cleanup(ctx: &Context, organization: &Organization) -> Result<()> {
    let name = organization.name_any();
    ctx.people.lock().unwrap_or_else(PoisonError::into_inner).remove(&name);
    // Not left to the owner references, which wait for the organization
    // to be gone, and so for Authentik
    revoke_access(ctx, &name, &[]).await?;
    agents::remove(&ctx.client, &name).await?;
    let removed = match Authentik::connect(&ctx.client, &ctx.settings).await {
        Ok(Some(authentik)) => people::remove(&authentik, &name).await,
        // Nothing was made there, or the account that made it is gone
        // and won't be back
        Ok(None) => Ok(()),
        Err(error) => Err(error),
    };
    if let Err(error) = &removed {
        // Or the deletion would hang with nothing to say why
        let mut status = organization.status.clone().unwrap_or_default();
        conditions::set(
            &mut status.conditions,
            READY,
            false,
            "AuthentikUnavailable",
            format!("it's being deleted, and its groups in Authentik couldn't be removed: {error}"),
            organization.metadata.generation,
        );
        write_status(ctx, &name, &status).await?;
    }
    removed
}

async fn apply(ctx: &Context, organization: &Organization) -> Result<Action> {
    let name = organization.name_any();
    let generation = organization.metadata.generation;
    let mut status = organization.status.clone().unwrap_or_default();
    let current = in_force(organization.status.as_ref());
    let wanted = wanted(ctx, organization).await?;

    status.namespaces = namespaces(ctx, organization, wanted.is_ok()).await?;
    let in_state = |states: &[NamespaceState]| -> Vec<&str> {
        status
            .namespaces
            .iter()
            .filter(|namespace| states.contains(&namespace.state))
            .map(|namespace| namespace.name.as_str())
            .collect()
    };
    let members = in_state(&[NamespaceState::Ready, NamespaceState::Detached]);
    let open = in_state(&[NamespaceState::Ready]);

    let asked = match &wanted {
        Ok(wanted) => Some(wanted.limits.clone()),
        Err(_) => current.clone(),
    };
    let shared = match asked {
        Some(asked) => Some(share_limits(ctx, &name, &members, asked, current.as_ref()).await?),
        None => None,
    };

    if let Ok(wanted) = &wanted {
        for namespace in &members {
            resources::apply(
                &Api::<LimitRange>::namespaced(ctx.client.clone(), namespace),
                objects::LIMITS_NAME,
                &objects::limit_range(&name, namespace, &wanted.defaults),
            )
            .await?;
        }
        grant_access(ctx, organization, &open).await?;
    }
    // Whatever else is wrong: a mistake in one line of the spec mustn't
    // hold up taking someone out of a namespace on another
    revoke_access(ctx, &name, &open).await?;
    // After the sweep, which has taken them out of a namespace that
    // left. An agent that's gone goes whatever else is wrong, too
    let agents = if super::is_label(&name) {
        agents::settle(&ctx.client, organization, &open, wanted.is_ok()).await?
    } else {
        Agents::Unused
    };

    let waiting: Vec<String> = status
        .namespaces
        .iter()
        .filter(|namespace| matches!(namespace.state, NamespaceState::Refused | NamespaceState::Terminating))
        .map(|namespace| {
            format!(
                "{}: {}",
                namespace.name,
                namespace.message.as_deref().unwrap_or_default()
            )
        })
        .collect();

    // Not for a name that can't be one: no group could be named for it
    let people = if super::is_label(&name) {
        people_of(ctx, organization, &mut status, wanted.is_ok()).await?
    } else {
        People::Unused
    };

    let conditions = &mut status.conditions;
    let unmade = match agents {
        Agents::Unused => {
            conditions::remove(conditions, AGENTS_READY);
            status.agents_namespace = None;
            None
        }
        Agents::Ready(home) => {
            conditions::set(conditions, AGENTS_READY, true, "Done", "", generation);
            status.agents_namespace = Some(home);
            None
        }
        Agents::Problem(reason, message) => {
            conditions::set(conditions, AGENTS_READY, false, reason, message.clone(), generation);
            status.agents_namespace = None;
            Some((reason, message))
        }
    };
    let unsettled = match people {
        People::Unused => {
            conditions::remove(conditions, PEOPLE_READY);
            None
        }
        People::Ready(message) => {
            conditions::set(conditions, PEOPLE_READY, true, "Done", message, generation);
            None
        }
        People::Problem(reason, message) => {
            conditions::set(conditions, PEOPLE_READY, false, reason, message.clone(), generation);
            Some((reason, message))
        }
    };
    if let Some(shared) = &shared {
        let over = pool::exceeded(&shared.limits, &shared.used);
        let reason = if over.is_some() { "Exceeded" } else { "Within" };
        conditions::set(
            conditions,
            WITHIN_LIMITS,
            over.is_none(),
            reason,
            over.unwrap_or_default(),
            generation,
        );
    }
    let ready = match &wanted {
        Err((reason, message)) => Err((*reason, message.clone())),
        Ok(_) => {
            let kept = shared.as_ref().and_then(|shared| shared.kept.clone());
            let set = |conditions: &mut Vec<_>, kind, reason: &'static str, problem: &Option<String>| {
                let ok = problem.is_none();
                conditions::set(
                    conditions,
                    kind,
                    ok,
                    if ok { "Done" } else { reason },
                    problem.clone().unwrap_or_default(),
                    generation,
                );
            };
            let unready = (!waiting.is_empty()).then(|| waiting.join("; "));
            set(conditions, NAMESPACES_READY, "NamespacesUnavailable", &unready);
            set(conditions, LIMITS_APPLIED, "BelowUse", &kept);
            set(conditions, ACCESS_BOUND, "", &None);
            match (unready, kept) {
                (Some(message), _) => Err(("NamespacesUnavailable", message)),
                (None, Some(message)) => Err(("BelowUse", message)),
                (None, None) => unmade.or(unsettled).map_or(Ok(()), Err),
            }
        }
    };
    let requeue = match ready {
        Ok(()) => {
            conditions::set(conditions, READY, true, "Ready", "", generation);
            SETTLED_REQUEUE
        }
        Err((reason, message)) => {
            conditions::set(conditions, READY, false, reason, message, generation);
            BLOCKED_REQUEUE
        }
    };

    status.observed_generation = generation;
    if let Some(shared) = &shared {
        // Only of what's limited: a quota goes on reporting what it no
        // longer limits for a moment
        let used = shared
            .limits
            .keys()
            .map(|key| (key.clone(), shared.used.get(key).copied().unwrap_or(0)))
            .collect();
        status.limits = Some(pool::quantities(&shared.limits));
        status.used = Some(pool::quantities(&used));
    }
    status.groups = Role::ALL
        .iter()
        .map(|role| OrganizationGroupStatus {
            role: role.as_str().to_string(),
            group: objects::group(&name, *role),
        })
        .collect();

    write_status(ctx, &name, &status).await?;
    Ok(Action::requeue(requeue))
}

#[cfg(test)]
mod tests {
    use super::*;
    use k8s_openapi::api::core::v1::ResourceQuotaStatus;
    use k8s_openapi::apimachinery::pkg::api::resource::Quantity;

    fn labelled(name: &str, labels: &[(&str, &str)]) -> Namespace {
        let mut namespace = Namespace::default();
        namespace.metadata.name = Some(name.into());
        namespace.metadata.labels = Some(
            labels
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect(),
        );
        namespace
    }

    #[test]
    fn a_namespace_has_to_be_given_to_the_organization() {
        let settings = Settings::default();
        let refused = |namespace: &Namespace| refusal("acme", namespace, &settings);
        assert_eq!(refused(&labelled("acme", &[(ORGANIZATION_LABEL, "acme")])), None);
        assert!(refused(&labelled("shop", &[])).unwrap().contains("there already"));
        assert!(
            refused(&labelled("shop", &[(ORGANIZATION_LABEL, "other")]))
                .unwrap()
                .contains("other")
        );
    }

    #[test]
    fn the_label_does_not_give_away_the_clusters_own() {
        let settings = Settings::default();
        for namespace in [
            labelled("kube-system", &[(ORGANIZATION_LABEL, "acme")]),
            labelled("cc-office", &[(ORGANIZATION_LABEL, "acme")]),
            labelled(
                "storage",
                &[(ORGANIZATION_LABEL, "acme"), (crate::isolation::PLATFORM_LABEL, "true")],
            ),
        ] {
            assert!(
                refusal("acme", &namespace, &settings)
                    .unwrap()
                    .contains("cluster's own")
            );
        }
    }

    #[test]
    fn authentik_is_asked_again_when_the_organization_changes_or_a_while_has_passed() {
        let at = Instant::now();
        let looked = |people| Looked {
            generation: Some(3),
            open: true,
            at,
            people,
            members: Vec::new(),
        };
        let minute = at + Duration::from_secs(60);
        let settled = looked(People::Ready(String::new()));
        assert!(settled.holds(Some(3), true, minute));
        assert!(!settled.holds(Some(4), true, minute));
        assert!(!settled.holds(Some(3), false, minute));
        assert!(!settled.holds(Some(3), true, at + SETTLED_REQUEUE));
        // A problem is looked at again sooner
        let blocked = looked(People::Problem("AuthentikUnavailable", String::new()));
        assert!(!blocked.holds(Some(3), true, at + BLOCKED_REQUEUE));
        // One the mail server may have had enough of, later
        let unsent = looked(People::Problem(UNSENT, String::new()));
        assert!(unsent.holds(Some(3), true, at + SETTLED_REQUEUE));
        assert!(!unsent.holds(Some(4), true, minute));
    }

    #[test]
    fn use_that_can_not_be_read_counts_as_all_of_it() {
        let mut quota = objects::quota(
            "acme",
            "acme",
            &Amounts::from([(pool::CPU.to_string(), 4000), (pool::MEMORY.to_string(), 1000)]),
            false,
        );
        quota.status = Some(ResourceQuotaStatus {
            used: Some(BTreeMap::from([
                (pool::CPU.to_string(), Quantity("what".into())),
                (pool::MEMORY.to_string(), Quantity("500m".into())),
            ])),
            ..Default::default()
        });
        assert_eq!(
            used(&quota),
            Amounts::from([(pool::CPU.to_string(), 4000), (pool::MEMORY.to_string(), 500)])
        );
    }
}
