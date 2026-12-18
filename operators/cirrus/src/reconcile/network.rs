//! @file
//! How an application is reached: its own listeners on the cluster
//! Gateway, a route to it, and plain HTTP sent to HTTPS.
//!
//! The same arrangement every application in k8s/apps uses (see
//! Lago.network.yaml): a ListenerSet attached to the one Gateway,
//! with an HTTP and an HTTPS listener per hostname, and cert-manager
//! asked for the certificate by an annotation. cert-manager answers
//! the HTTP-01 challenge on the HTTP listener, so the redirect route
//! there has to stay less specific than the challenge's.
//!
//! The Gateway only accepts ListenerSets from namespaces carrying its
//! label, and refuses others quietly. That's checked first, so the
//! WebApplication says why rather than serving nothing.
//!
//! Which of its hostnames an application gets is decided before any of
//! that is made (domains/ownership.rs): one something else serves, or
//! one its namespace doesn't hold, gets no listener, and so no
//! certificate either, since cert-manager only asks for the names a
//! ListenerSet carries. The rest are served as they were.

use k8s_openapi::api::core::v1::Namespace;
use kube::Api;
use serde_json::{Value, json};

use super::{Context, owner_reference};
use crate::crd::{WebApplication, labels};
use crate::domains::controller::{grants, listening};
use crate::domains::ownership::{Decision, decide};
use crate::error::{Error, Result};
use crate::resources::{self, HTTP_ROUTE, LISTENER_SET};
use crate::settings::HostnameOwnership;
use crate::settings::Settings;

// What the cluster Gateway's allowedListeners selects on, in
// k8s/networking/cilium/gateway/Gateway.yaml
pub const GATEWAY_LABEL: &str = "whereWereGoing";
pub const GATEWAY_LABEL_VALUE: &str = "weDontNeedRoads";

/// How an application is reached, and which of its hostnames it was
/// given.
#[derive(Debug, Default)]
pub struct Reached {
    /// The address it's served on, when it has one
    pub url: Option<String>,
    pub hostnames: Decision,
}

async fn remove(ctx: &Context, namespace: &str, name: &str) -> Result<()> {
    for (kind, object_name) in [
        (&HTTP_ROUTE, format!("{name}-redirect")),
        (&HTTP_ROUTE, name.to_string()),
        (&LISTENER_SET, name.to_string()),
    ] {
        resources::delete_dynamic(&ctx.client, kind, namespace, &object_name).await?;
    }
    Ok(())
}

/// Make the listeners and routes for the hostnames the application is
/// given, or remove them when that's none. `port` is the Service's,
/// which the route points at.
///
/// `serve` false takes them all away, for an application that's meant
/// to be behind a sign-in it can't be given. `gated` has its route ask
/// the namespace's proxy first (gate.rs).
pub async fn ensure(ctx: &Context, app: &WebApplication, port: i32, serve: bool, gated: bool) -> Result<Reached> {
    let (namespace, name) = super::identity(app);
    if app.spec.hostnames.is_empty() || !serve {
        remove(ctx, &namespace, &name).await?;
        return Ok(Reached::default());
    }

    let ns = Api::<Namespace>::all(ctx.client.clone()).get(&namespace).await?;
    let allowed = ns
        .metadata
        .labels
        .as_ref()
        .and_then(|labels| labels.get(GATEWAY_LABEL))
        .is_some_and(|value| value == GATEWAY_LABEL_VALUE);
    if !allowed {
        return Err(Error::NotPermitted(format!(
            "the cluster Gateway won't take listeners from {namespace}: it needs the label {GATEWAY_LABEL}=\"{GATEWAY_LABEL_VALUE}\""
        )));
    }

    let mode = ctx.settings.hostname_ownership;
    let hostnames = if mode == HostnameOwnership::Off {
        decide(mode, &[], &[], &namespace, &name, &app.spec.hostnames)
    } else {
        decide(
            mode,
            &grants(&ctx.client).await?,
            &listening(&ctx.client).await?,
            &namespace,
            &name,
            &app.spec.hostnames,
        )
    };
    if hostnames.served.is_empty() {
        remove(ctx, &namespace, &name).await?;
        return Ok(Reached { url: None, hostnames });
    }

    for (kind, object) in build(app, &ctx.settings, port, &hostnames.served, gated) {
        if gated {
            // A filter the API server doesn't know would be dropped,
            // and the environment served to anyone. Refused, whatever
            // route it had goes too: it may be one from when it was
            // public
            if let Err(error) = resources::apply_dynamic_strictly(&ctx.client, kind, object).await {
                remove(ctx, &namespace, &name).await?;
                return Err(Error::NotPermitted(format!(
                    "it's to be behind a sign-in, and its route couldn't be written with one, so its hostnames \
                     aren't served. The cluster's Gateway API may be without HTTPRoute's ExternalAuth filter, \
                     which is in its experimental channel: {error}"
                )));
            }
        } else {
            resources::apply_dynamic(&ctx.client, kind, object).await?;
        }
    }
    Ok(Reached {
        url: Some(format!("https://{}", hostnames.served[0])),
        hostnames,
    })
}

/// The ListenerSet and routes for `hostnames`: the ones the
/// application was given, which may be fewer than it asked for.
pub fn build(
    app: &WebApplication,
    settings: &Settings,
    port: i32,
    hostnames: &[String],
    gated: bool,
) -> Vec<(&'static resources::Kind, Value)> {
    let (namespace, name) = super::identity(app);
    let rules = if gated {
        super::gate::rules(&name, port, &namespace, settings)
    } else {
        json!([{ "backendRefs": [{ "name": name, "port": port }] }])
    };
    let metadata = |object_name: String, annotations: Value| {
        json!({
            "name": object_name,
            "namespace": namespace,
            "labels": labels(&name),
            "annotations": annotations,
            "ownerReferences": [owner_reference(app)],
        })
    };

    let mut listeners = Vec::new();
    for (index, hostname) in hostnames.iter().enumerate() {
        listeners
            .push(json!({ "name": format!("http-{index}"), "port": 80, "protocol": "HTTP", "hostname": hostname }));
        listeners.push(json!({
            "name": format!("https-{index}"),
            "port": 443,
            "protocol": "HTTPS",
            "hostname": hostname,
            "tls": { "mode": "Terminate", "certificateRefs": [{ "kind": "Secret", "name": format!("{name}-tls") }] },
        }));
    }
    let parents = |prefix: &str| -> Vec<Value> {
        (0..hostnames.len())
            .map(|index| {
                json!({
                    "group": LISTENER_SET.group,
                    "kind": LISTENER_SET.kind,
                    "name": name,
                    "sectionName": format!("{prefix}-{index}"),
                })
            })
            .collect()
    };

    vec![
        (
            &LISTENER_SET,
            json!({
                "apiVersion": LISTENER_SET.api_version(),
                "kind": LISTENER_SET.kind,
                "metadata": metadata(name.clone(), json!({ "cert-manager.io/cluster-issuer": settings.cluster_issuer })),
                "spec": {
                    "parentRef": {
                        "group": "gateway.networking.k8s.io",
                        "kind": "Gateway",
                        "name": settings.gateway_name,
                        "namespace": settings.gateway_namespace,
                    },
                    "listeners": listeners,
                },
            }),
        ),
        (
            &HTTP_ROUTE,
            json!({
                "apiVersion": HTTP_ROUTE.api_version(),
                "kind": HTTP_ROUTE.kind,
                "metadata": metadata(name.clone(), json!({})),
                "spec": {
                    "parentRefs": parents("https"),
                    "hostnames": hostnames,
                    "rules": rules,
                },
            }),
        ),
        (
            &HTTP_ROUTE,
            json!({
                "apiVersion": HTTP_ROUTE.api_version(),
                "kind": HTTP_ROUTE.kind,
                "metadata": metadata(format!("{name}-redirect"), json!({})),
                "spec": {
                    "parentRefs": parents("http"),
                    "hostnames": hostnames,
                    "rules": [{
                        "filters": [{ "type": "RequestRedirect", "requestRedirect": { "scheme": "https", "statusCode": 301 } }],
                    }],
                },
            }),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reconcile::tests::app;

    #[test]
    fn a_listener_pair_per_hostname() {
        let mut app = app();
        app.spec.hostnames = vec!["shop.example.com".into(), "www.shop.example.com".into()];
        let built = build(&app, &Settings::default(), 8080, &app.spec.hostnames, false);
        let listeners = built[0].1["spec"]["listeners"].as_array().unwrap();
        assert_eq!(listeners.len(), 4);
        assert_eq!(
            built[0].1["metadata"]["annotations"]["cert-manager.io/cluster-issuer"],
            "cc-lets-encrypt"
        );
        assert_eq!(built[1].1["spec"]["parentRefs"][1]["sectionName"], "https-1");
        assert_eq!(built[2].1["spec"]["parentRefs"][0]["sectionName"], "http-0");
        assert_eq!(built[1].1["spec"]["rules"][0]["backendRefs"][0]["port"], 8080);
    }

    #[test]
    fn only_the_hostnames_it_was_given_are_listened_on() {
        let mut app = app();
        app.spec.hostnames = vec!["shop.example.com".into(), "bank.example".into()];
        let built = build(
            &app,
            &Settings::default(),
            8080,
            &["shop.example.com".to_string()],
            false,
        );
        let listeners = built[0].1["spec"]["listeners"].as_array().unwrap();
        assert_eq!(listeners.len(), 2);
        // Nothing made names the one it wasn't given, so no certificate
        // is asked for it either
        let all = serde_json::to_string(&built.iter().map(|(_, object)| object).collect::<Vec<_>>()).unwrap();
        assert!(!all.contains("bank.example"));
        assert_eq!(built[1].1["spec"]["hostnames"], json!(["shop.example.com"]));
        assert_eq!(built[2].1["spec"]["parentRefs"].as_array().unwrap().len(), 1);
    }
}
