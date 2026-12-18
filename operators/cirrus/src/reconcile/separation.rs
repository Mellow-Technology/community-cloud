//! @file
//! Environments: an application that's a copy of another, for looking
//! at a change before the other gets it, and the CiliumNetworkPolicy
//! that keeps it apart.
//!
//! An environment is a WebApplication of its own that names the one
//! it's an environment of (`spec.environment`), in the same namespace.
//! Being a WebApplication, it rolls out, migrates and is deleted as any
//! other is, and gets a database, bucket and queue of its own, since
//! those are named after the application. What this adds is what a
//! shared namespace doesn't give by itself:
//!
//! - Its pods are labelled with the environment's name, migrations
//!   included.
//! - A policy refuses connections between those pods and the rest of
//!   the namespace's applications, both ways. Applications in the same
//!   environment (two applications' "staging") reach each other, so a
//!   staging front end calls the staging API and not production's.
//! - The application it's an environment of owns it, so deleting that
//!   takes its environments with it.
//!
//! The policy only refuses. It's made of deny rules and turns on no
//! default deny, so whatever else the pods may do, by the namespace's
//! policy or an offering's, is untouched, and a deny wins over any of
//! those allowing the same connection. What it refuses:
//!
//! - in: every pod in the namespace outside the environment, whoever
//!   made it, and every pod in another namespace but the ones Cirrus
//!   trusts everywhere. A copy of an application with test data and
//!   debugging on isn't for the neighbours to call;
//! - out: the namespace's other applications, which is to say pods
//!   Cirrus made that aren't in the environment. Not its database
//!   server or broker, which are shared and told apart by credentials,
//!   and not the internet.
//!
//! The Gateway isn't a pod, so it's refused nothing, and an environment
//! with a hostname is reached on it like anything else.
//!
//! Every application in an environment writes the same policy under
//! its own name, each selecting the whole environment. That's
//! redundant on purpose: each is owned by its application and goes
//! with it, and none has to know whether it's the last.

use k8s_openapi::apimachinery::pkg::apis::meta::v1::OwnerReference;
use kube::Api;
use kube::api::{Patch, PatchParams};
use serde_json::{Value, json};

use super::{Context, identity, owner_reference};
use crate::crd::WebApplication;
use crate::error::{Error, Result};
use crate::isolation;
use crate::offerings::policy::CILIUM_NETWORK_POLICY;
use crate::resources;

/// On the pods of an application that's an environment: which.
pub const ENVIRONMENT_LABEL: &str = "community-cloud.technology/environment";

// What Cirrus labels everything it makes for an application
const MANAGED_BY: &str = "app.kubernetes.io/managed-by";

// The label Cilium gives every endpoint for its namespace
const NAMESPACE_LABEL: &str = "k8s:io.kubernetes.pod.namespace";

// A label's value is at most this long, and an environment's name is
// one
const NAME_LIMIT: usize = 63;

/// The policy's name, beside the application's in its namespace.
pub fn policy_name(app: &str) -> String {
    format!("cirrus-environment-{app}")
}

/// What's wrong with an environment's name, if anything: it's a
/// label's value and part of what people read, so it's kept to
/// lowercase letters, digits and hyphens.
pub fn name_problem(name: &str) -> Option<String> {
    let plain = !name.is_empty()
        && name.len() <= NAME_LIMIT
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.starts_with('-')
        && !name.ends_with('-');
    (!plain).then(|| {
        format!(
            "spec.environment.name is {name:?}, where it can be lowercase letters, digits and hyphens, such as \
             \"staging\""
        )
    })
}

/// Why an application can't be the environment it says it is, if it
/// can't.
///
/// @param app
/// @param of the application it names, when there is one
/// @returns
pub fn problem(app: &WebApplication, of: Option<&WebApplication>) -> Option<String> {
    let environment = app.spec.environment.as_ref()?;
    let (_, name) = identity(app);
    if let Some(problem) = name_problem(&environment.name) {
        return Some(problem);
    }
    if environment.of == name {
        return Some("spec.environment.of names the application itself".to_string());
    }
    match of {
        None => Some(format!(
            "it's an environment of {}, and there's no application of that name in this namespace",
            environment.of
        )),
        Some(of) if of.spec.environment.is_some() => Some(format!(
            "it's an environment of {}, which is an environment itself; name the application that one is of",
            environment.of
        )),
        Some(_) => None,
    }
}

/// The policy that keeps an environment's pods apart.
///
/// @param namespace
/// @param app the application writing it
/// @param environment
/// @param owner
/// @param trusted namespaces let in to every namespace, which stay let
///   in here
/// @returns
pub fn policy(namespace: &str, app: &str, environment: &str, owner: OwnerReference, trusted: &[String]) -> Value {
    let outside = json!({ "key": ENVIRONMENT_LABEL, "operator": "NotIn", "values": [environment] });
    let mut known: Vec<&str> = std::iter::once(namespace)
        .chain(trusted.iter().map(String::as_str))
        .collect();
    known.sort_unstable();
    known.dedup();
    json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": policy_name(app),
            "namespace": namespace,
            "labels": { MANAGED_BY: "cirrus" },
            "ownerReferences": [owner],
        },
        "spec": {
            "description": format!(
                "Keeps the {environment} environment apart from the rest of {namespace}: nothing outside it connects \
                 to its pods, and its pods connect to no application outside it. Written by Cirrus."
            ),
            "endpointSelector": { "matchLabels": { ENVIRONMENT_LABEL: environment } },
            // Deny rules alone: what the pods are otherwise allowed is
            // for other policies to say
            "enableDefaultDeny": { "ingress": false, "egress": false },
            "ingressDeny": [{
                "fromEndpoints": [
                    // The namespace's own pods outside the environment
                    { "matchExpressions": [outside] },
                    // And everyone else's
                    { "matchExpressions": [{ "key": NAMESPACE_LABEL, "operator": "NotIn", "values": known }] },
                ],
            }],
            "egressDeny": [{
                "toEndpoints": [{
                    "matchLabels": { MANAGED_BY: "cirrus" },
                    "matchExpressions": [outside],
                }],
            }],
        },
    })
}

/// Make the application it's an environment of its owner, so the
/// environment is deleted with it. Not as its controller: nothing but
/// deletion follows from it.
async fn adopt(ctx: &Context, app: &WebApplication, of: &WebApplication) -> Result<()> {
    let Some(uid) = of.metadata.uid.clone() else {
        return Ok(());
    };
    let owners = app.metadata.owner_references.clone().unwrap_or_default();
    if owners.iter().any(|owner| owner.uid == uid) {
        return Ok(());
    }
    let (namespace, name) = identity(app);
    let mut owners = owners;
    owners.push(OwnerReference {
        api_version: "community-cloud.technology/v1alpha1".to_string(),
        kind: "WebApplication".to_string(),
        name: of.metadata.name.clone().unwrap_or_default(),
        uid,
        controller: None,
        block_owner_deletion: None,
    });
    Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace)
        .patch(
            &name,
            &PatchParams::default(),
            &Patch::Merge(json!({ "metadata": { "ownerReferences": owners } })),
        )
        .await?;
    Ok(())
}

/// Take away the owner an application was given as an environment,
/// once it's no longer one, so it isn't deleted with an application
/// it has nothing more to do with.
async fn release(ctx: &Context, app: &WebApplication) -> Result<()> {
    let owners = app.metadata.owner_references.clone().unwrap_or_default();
    let kept: Vec<_> = owners
        .iter()
        .filter(|owner| owner.kind != "WebApplication")
        .cloned()
        .collect();
    if kept.len() == owners.len() {
        return Ok(());
    }
    let (namespace, name) = identity(app);
    Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace)
        .patch(
            &name,
            &PatchParams::default(),
            &Patch::Merge(json!({ "metadata": { "ownerReferences": kept } })),
        )
        .await?;
    Ok(())
}

/// How an environment stands: a problem that holds it back, or the
/// Separated condition's status, reason and message.
pub enum Standing {
    /// Not an environment, and nothing of one left behind.
    None,
    /// It can't be the environment it says it is.
    Problem(String),
    Separated(bool, &'static str, String),
}

/// Keep an environment apart, or take the policy away from an
/// application that's no longer one.
///
/// Failing to write the policy never fails the reconcile, and doesn't
/// hold the application back: the condition says the environment isn't
/// apart, which is how things stood before there were environments.
///
/// @param ctx
/// @param app
/// @param was whether it had a Separated condition before, and so may
///   have a policy to take away
/// @returns
pub async fn ensure(ctx: &Context, app: &WebApplication, was: bool) -> Result<Standing> {
    let (namespace, name) = identity(app);
    let Some(environment) = &app.spec.environment else {
        if was {
            let policy = policy_name(&name);
            match resources::delete_dynamic(&ctx.client, &CILIUM_NETWORK_POLICY, &namespace, &policy).await {
                Ok(()) | Err(Error::MissingService(_)) => {}
                Err(error) => return Err(error),
            }
        }
        // Whether or not the condition was there to say so: it costs
        // nothing unless there's an owner to take away
        release(ctx, app).await?;
        return Ok(Standing::None);
    };

    let of = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace)
        .get_opt(&environment.of)
        .await?;
    if let Some(problem) = problem(app, of.as_ref()) {
        return Ok(Standing::Problem(problem));
    }
    if let Some(of) = &of {
        adopt(ctx, app, of).await?;
    }

    let object = policy(
        &namespace,
        &name,
        &environment.name,
        owner_reference(app),
        &ctx.settings.trusted_namespaces,
    );
    let apart = format!("the rest of {namespace} can reach it, and it can reach the namespace's other applications");
    Ok(
        match resources::apply_dynamic(&ctx.client, &CILIUM_NETWORK_POLICY, object).await {
            Ok(applied) => match isolation::answer(&ctx.client, &namespace, &policy_name(&name), applied).await {
                Ok(true) => Standing::Separated(true, "Separated", String::new()),
                Ok(false) => Standing::Separated(
                    false,
                    "Pending",
                    format!("its policy is written, and Cilium hasn't taken it yet; until it does, {apart}"),
                ),
                Err(refused) => Standing::Separated(false, "Refused", format!("{refused}; {apart}")),
            },
            Err(Error::MissingService(missing)) => {
                Standing::Separated(false, "NoCilium", format!("{missing} So {apart}."))
            }
            Err(error) => {
                tracing::warn!(%namespace, %name, %error, "couldn't write the environment's network policy");
                Standing::Separated(
                    false,
                    "NotWritten",
                    format!("its policy couldn't be written: {error}; {apart}"),
                )
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::{EnvironmentSpec, ImageSpec, WebApplicationSpec};

    fn app(name: &str, environment: Option<(&str, &str)>) -> WebApplication {
        let mut app = WebApplication::new(
            name,
            WebApplicationSpec {
                image: ImageSpec {
                    repository: "registry.example/shop".into(),
                    tag: "main".into(),
                },
                environment: environment.map(|(of, name)| EnvironmentSpec {
                    of: of.into(),
                    name: name.into(),
                    public: false,
                }),
                ..Default::default()
            },
        );
        app.metadata.namespace = Some("team".into());
        app
    }

    fn owner() -> OwnerReference {
        OwnerReference {
            api_version: "community-cloud.technology/v1alpha1".into(),
            kind: "WebApplication".into(),
            name: "shop-staging".into(),
            uid: "1".into(),
            controller: Some(true),
            block_owner_deletion: None,
        }
    }

    #[test]
    fn the_policy_only_refuses() {
        let made = policy("team", "shop-staging", "staging", owner(), &[]);
        assert_eq!(made["metadata"]["name"], "cirrus-environment-shop-staging");
        assert_eq!(made["metadata"]["ownerReferences"][0]["name"], "shop-staging");
        let spec = &made["spec"];
        // The whole environment, not this application's pods alone
        assert_eq!(
            spec["endpointSelector"],
            json!({ "matchLabels": { ENVIRONMENT_LABEL: "staging" } })
        );
        assert_eq!(spec["enableDefaultDeny"], json!({ "ingress": false, "egress": false }));
        assert!(spec.get("ingress").is_none() && spec.get("egress").is_none());
    }

    #[test]
    fn nothing_outside_the_environment_gets_in() {
        let made = policy("team", "shop-staging", "staging", owner(), &["monitoring".into()]);
        let from = &made["spec"]["ingressDeny"][0]["fromEndpoints"];
        assert_eq!(
            from[0],
            json!({ "matchExpressions": [{ "key": ENVIRONMENT_LABEL, "operator": "NotIn", "values": ["staging"] }] })
        );
        // Other namespaces, but for the ones trusted everywhere
        assert_eq!(
            from[1],
            json!({ "matchExpressions": [
                { "key": NAMESPACE_LABEL, "operator": "NotIn", "values": ["monitoring", "team"] }
            ] })
        );
    }

    #[test]
    fn it_reaches_no_application_outside_but_keeps_its_database() {
        let made = policy("team", "shop-staging", "staging", owner(), &[]);
        let to = &made["spec"]["egressDeny"][0]["toEndpoints"];
        assert_eq!(to.as_array().unwrap().len(), 1);
        // Only what Cirrus made for an application: a database server
        // or a broker isn't labelled so
        assert_eq!(to[0]["matchLabels"], json!({ MANAGED_BY: "cirrus" }));
        assert_eq!(to[0]["matchExpressions"][0]["operator"], "NotIn");
    }

    #[test]
    fn an_environment_names_an_application_that_isnt_one() {
        let shop = app("shop", None);
        let staging = app("shop-staging", Some(("shop", "staging")));
        assert_eq!(problem(&shop, None), None);
        assert_eq!(problem(&staging, Some(&shop)), None);
        assert!(problem(&staging, None).unwrap().contains("no application of that name"));
        assert!(
            problem(&app("shop-preview", Some(("shop-staging", "preview"))), Some(&staging))
                .unwrap()
                .contains("an environment itself")
        );
        assert!(
            problem(&app("shop", Some(("shop", "staging"))), Some(&shop))
                .unwrap()
                .contains("itself")
        );
    }

    #[test]
    fn an_environments_name_is_a_plain_one() {
        for good in ["staging", "pr-12", "qa2"] {
            assert_eq!(name_problem(good), None, "{good}");
        }
        for bad in ["", "Staging", "-qa", "qa-", "a b", "a.b", &"x".repeat(64)] {
            assert!(name_problem(bad).is_some(), "{bad}");
        }
    }
}
