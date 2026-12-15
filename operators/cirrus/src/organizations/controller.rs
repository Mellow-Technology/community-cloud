//! @file
//! The Organization controller: its namespaces, then their limits,
//! then who's let in, in that order, so nobody has a namespace before
//! it has a quota.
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
//! does, and when the organization's plan does.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use k8s_openapi::api::core::v1::{LimitRange, Namespace, ResourceQuota};
use k8s_openapi::api::rbac::v1::RoleBinding;
use kube::api::{Api, DeleteParams, ListParams, Patch, PatchParams, PostParams};
use kube::runtime::controller::{self, Action, Controller};
use kube::runtime::reflector::ObjectRef;
use kube::runtime::watcher;
use kube::{Client, Resource, ResourceExt};
use serde_json::json;

use super::ledger::Ledger;
use super::pool::{self, Amounts};
use super::{
    ContainerDefaults, NamespaceState, ORGANIZATION_LABEL, Organization, OrganizationGroupStatus,
    OrganizationNamespaceStatus, OrganizationPlan, OrganizationStatus, POOLED_LABEL, amounts, objects,
};
use crate::conditions::{self, ACCESS_BOUND, LIMITS_APPLIED, NAMESPACES_READY, READY, WITHIN_LIMITS};
use crate::error::{Error, Result};
use crate::forge::builder::is_builds_namespace;
use crate::isolation::is_platform;
use crate::resources::{self, FIELD_MANAGER, is_not_found};
use crate::settings::Settings;

// Once settled. What changes is watched; this catches a missed event.
const SETTLED_REQUEUE: Duration = Duration::from_secs(5 * 60);

// For problems a person has to fix, some of them where nothing is
// watched: a namespace that isn't the organization's has no label to
// find it by
const BLOCKED_REQUEUE: Duration = Duration::from_secs(60);

pub struct Context {
    pub client: Client,
    pub settings: Settings,
    pub ledger: Arc<Ledger>,
}

pub async fn run(client: Client, settings: Settings, ledger: Arc<Ledger>) {
    let context = Arc::new(Context {
        client: client.clone(),
        settings,
        ledger: ledger.clone(),
    });
    let labelled = || watcher::Config::default().labels(ORGANIZATION_LABEL);
    let organizations_controller =
        Controller::new(Api::<Organization>::all(client.clone()), watcher::Config::default());
    let organizations = organizations_controller.store();
    organizations_controller
        .watches(Api::<Namespace>::all(client.clone()), labelled(), |each| owner(&each))
        .watches(Api::<ResourceQuota>::all(client.clone()), labelled(), |each| {
            owner(&each)
        })
        .watches(Api::<LimitRange>::all(client.clone()), labelled(), |each| owner(&each))
        .watches(Api::<RoleBinding>::all(client.clone()), labelled(), |each| owner(&each))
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

async fn reconcile(organization: Arc<Organization>, ctx: Arc<Context>) -> Result<Action> {
    if organization.metadata.deletion_timestamp.is_some() {
        return Ok(Action::await_change());
    }
    let name = organization.name_any();
    let generation = organization.metadata.generation;
    let mut status = organization.status.clone().unwrap_or_default();
    let current = in_force(organization.status.as_ref());
    let wanted = wanted(&ctx, &organization).await?;

    status.namespaces = namespaces(&ctx, &organization, wanted.is_ok()).await?;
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
        Some(asked) => Some(share_limits(&ctx, &name, &members, asked, current.as_ref()).await?),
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
        grant_access(&ctx, &organization, &open).await?;
    }
    // Whatever else is wrong: a mistake in one line of the spec mustn't
    // hold up taking someone out of a namespace on another
    revoke_access(&ctx, &name, &open).await?;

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

    let conditions = &mut status.conditions;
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
                (None, None) => Ok(()),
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
    status.groups = objects::ROLES
        .iter()
        .map(|(role, _)| OrganizationGroupStatus {
            role: role.to_string(),
            group: objects::group(&name, role),
        })
        .collect();

    // Applied rather than merged: a merge would keep a limit in the
    // status after it was taken off the plan
    Api::<Organization>::all(ctx.client.clone())
        .patch_status(
            &name,
            &PatchParams::apply(FIELD_MANAGER).force(),
            &Patch::Apply(json!({
                "apiVersion": Organization::api_version(&()),
                "kind": Organization::kind(&()),
                "metadata": { "name": name },
                "status": status,
            })),
        )
        .await?;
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
