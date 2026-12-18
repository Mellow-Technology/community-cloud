//! @file
//! The sign-in in front of an environment: an oauth2-proxy for each
//! namespace that has environments, which the Gateway asks about every
//! request before the environment gets it.
//!
//! An environment is a copy of an application with test data and
//! debugging on, and not for the public. Its route carries Gateway
//! API's ExternalAuth filter, so Cilium's Envoy sends each request's
//! headers to the namespace's proxy first. The proxy answers 200 for
//! someone signed in and allowed, and anything else, a redirect to
//! Authentik for most, goes back to the browser as it is. `/oauth2` on
//! the environment's own hostname goes to the proxy unasked, which is
//! where Authentik sends people back to.
//!
//! One proxy per namespace, and not one per environment or one for the
//! cluster. The proxy only knows whether someone is signed in and in a
//! group it allows; it can't tell one hostname's people from
//! another's. So one for the cluster would show every tenant's
//! environments to every tenant, and one per environment is a pod for
//! each where a namespace's all have the same people. Who's let in:
//!
//! - the groups in the namespace's
//!   `community-cloud.technology/environment-groups` annotation, when a
//!   cluster admin has said;
//! - otherwise its organization's people, in any role;
//! - otherwise the cluster's admins. A namespace in no organization is
//!   theirs, and "anyone with an account" would include every tenant.
//!
//! The proxies run beside Cirrus and not in the tenants' namespaces.
//! They all sign in to Authentik as one client, whose secret would
//! otherwise be every tenant's to read, and a tenant can't then edit
//! their own proxy into letting everyone through. A ReferenceGrant
//! beside each lets that one namespace's routes name it. Each seals
//! its sessions with a key of its own, so a session at one tenant's
//! environments is no session at another's.
//!
//! Authentik only sends people back to addresses it's been given, and
//! Cirrus keeps that list as the environments' hostnames, exactly. A
//! pattern would be less to keep, and would have Authentik hand a
//! sign-in to any address shaped like one.
//!
//! All of this fails closed. The filter is in Gateway API's
//! experimental channel, and an API server that doesn't know the field
//! would drop it and leave a public route, so the route is applied
//! strictly and refused instead. An environment that can't be given
//! its sign-in gets no route at all, and `SignInRequired` says why. A
//! proxy that's down has Envoy answer 403.
//!
//! `spec.environment.public: true` leaves the sign-in off, for a copy
//! that outside services or people without accounts have to reach.

use std::collections::{BTreeMap, BTreeSet};

use k8s_openapi::ByteString;
use k8s_openapi::api::apps::v1::{Deployment, DeploymentSpec};
use k8s_openapi::api::core::v1::{
    Capabilities, Container, ContainerPort, EnvVar, EnvVarSource, HTTPGetAction, Namespace, PodSecurityContext,
    PodSpec, PodTemplateSpec, Probe, ResourceRequirements, Secret, SecretKeySelector, SecurityContext, Service,
    ServicePort, ServiceSpec,
};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::LabelSelector;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use kube::api::{DeleteParams, ListParams, ObjectMeta, PostParams};
use kube::{Api, ResourceExt};
use rand::Rng;
use rand::distr::Alphanumeric;
use serde_json::{Value, json};

use super::{Context, identity};
use crate::crd::WebApplication;
use crate::error::{Error, Result};
use crate::naming::short_hash;
use crate::organizations::authentik::Authentik;
use crate::organizations::objects::group;
use crate::organizations::{ORGANIZATION_LABEL, Role};
use crate::resources::{self, Kind};
use crate::settings::Settings;

/// On a Namespace: the groups whose people may see its environments,
/// with commas between, in place of its organization's or the
/// admins'. Only someone who can change the Namespace can set it.
pub const GROUPS_ANNOTATION: &str = "community-cloud.technology/environment-groups";

/// On a proxy and what goes with it: the namespace it's for.
pub const GATE_FOR_LABEL: &str = "cirrus.community-cloud.technology/gate-for";

/// Where a proxy listens, and so the port routes and the filter name.
pub const PORT: i32 = 4180;

/// The path on an environment's hostname that's the proxy's own: where
/// Authentik sends people back to, and where they sign out.
pub const PROXY_PATH: &str = "/oauth2";

// The release the proxies run. The same as the installer's gates,
// which installer/src/test/cirrus.test.ts holds it to.
pub const DEFAULT_IMAGE: &str = "quay.io/oauth2-proxy/oauth2-proxy:v7.15.5";

// The keys the installer writes a client's ID and secret under
const CLIENT_ID_KEY: &str = "username";
const CLIENT_SECRET_KEY: &str = "password";
const COOKIE_KEY: &str = "cookie";

// oauth2-proxy takes a key of 16, 24 or 32 bytes to seal sessions with
const COOKIE_KEY_LENGTH: usize = 32;

// What the application is told about who's asking, from the proxy's
// answer. Whatever a browser sends under these names is replaced.
const IDENTITY_HEADERS: [&str; 3] = ["x-auth-request-email", "x-auth-request-user", "x-auth-request-groups"];

// The user the image runs as, which its own Dockerfile sets, said
// here so the pod can promise not to be root
const PROXY_USER: i64 = 65532;

const REFERENCE_GRANT: Kind = Kind {
    group: "gateway.networking.k8s.io",
    version: "v1beta1",
    kind: "ReferenceGrant",
    plural: "referencegrants",
    service: "the Gateway API",
};

/// What a namespace's proxy and everything made for it are called. A
/// namespace's name with something in front can be too long for a
/// name, and is then cut and told apart by a hash.
pub fn name(namespace: &str) -> String {
    let plain = format!("environments-{namespace}");
    if plain.len() <= 63 {
        return plain;
    }
    format!("{}-{}", plain[..54].trim_end_matches('-'), short_hash(namespace, 8))
}

/// Whether an application is to be behind the sign-in: an environment
/// that hasn't been made public. One with no hostnames isn't reached
/// from outside at all, and needs nothing.
pub fn wanted(app: &WebApplication) -> bool {
    app.spec
        .environment
        .as_ref()
        .is_some_and(|environment| !environment.public)
        && !app.spec.hostnames.is_empty()
}

/// Where Authentik sends someone back to after they sign in at an
/// environment's hostname.
pub fn callback(hostname: &str) -> String {
    format!("https://{hostname}{PROXY_PATH}/callback")
}

/// Every address Authentik should send people back to: one for each
/// hostname of each application behind the sign-in.
pub fn callbacks<'a>(apps: impl IntoIterator<Item = &'a WebApplication>) -> BTreeSet<String> {
    apps.into_iter()
        .filter(|app| wanted(app))
        .flat_map(|app| app.spec.hostnames.iter().map(|hostname| callback(hostname)))
        .collect()
}

/// The groups whose people may see a namespace's environments. Never
/// empty: a proxy with no group to hold people to lets in anyone with
/// an account.
pub fn groups(namespace: &Namespace, settings: &Settings) -> Vec<String> {
    let said: Vec<String> = namespace
        .annotations()
        .get(GROUPS_ANNOTATION)
        .map(|text| {
            text.split(',')
                .map(|group| group.trim().to_string())
                .filter(|group| !group.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if !said.is_empty() {
        return said;
    }
    match namespace.labels().get(ORGANIZATION_LABEL) {
        Some(organization) => Role::ALL.iter().map(|role| group(organization, *role)).collect(),
        None => vec![settings.admin_group.clone()],
    }
}

fn labels(namespace: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/name".to_string(), name(namespace)),
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
        (GATE_FOR_LABEL.to_string(), namespace.to_string()),
    ])
}

// A proxy's pods aren't labelled as Cirrus's: the reconciler takes a
// pod labelled so for an application's, by its name
fn pod_labels(namespace: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/name".to_string(), name(namespace)),
        (GATE_FOR_LABEL.to_string(), namespace.to_string()),
    ])
}

fn metadata(namespace: &str, settings: &Settings) -> ObjectMeta {
    ObjectMeta {
        name: Some(name(namespace)),
        namespace: Some(settings.gate_namespace.clone()),
        labels: Some(labels(namespace)),
        ..Default::default()
    }
}

/// The issuer the proxies sign in against. Authentik's is per
/// application, and has to match to the trailing slash.
pub fn issuer(settings: &Settings) -> Option<String> {
    settings
        .authentik_public_url
        .as_ref()
        .map(|url| format!("{url}/application/o/{}/", settings.gate_slug))
}

/// A namespace's proxy.
///
/// It has no upstream: `static://200` answers 200 to whoever is signed
/// in, which is all the Gateway asks of it. No redirect address
/// either, so it works out where to send people back to from the
/// hostname each request came for, and one proxy serves every
/// environment in the namespace.
pub fn deployment(namespace: &str, allowed: &[String], issuer: &str, settings: &Settings) -> Deployment {
    let from_secret = |variable: &str, secret: &str, key: &str| EnvVar {
        name: variable.to_string(),
        value_from: Some(EnvVarSource {
            secret_key_ref: Some(SecretKeySelector {
                name: secret.to_string(),
                key: key.to_string(),
                optional: None,
            }),
            ..Default::default()
        }),
        ..Default::default()
    };
    let probe = |period: i32| Probe {
        http_get: Some(HTTPGetAction {
            path: Some("/ping".to_string()),
            port: IntOrString::String("http".to_string()),
            ..Default::default()
        }),
        period_seconds: Some(period),
        ..Default::default()
    };
    let mut args = vec![
        format!("--http-address=0.0.0.0:{PORT}"),
        "--upstream=static://200".to_string(),
        "--provider=oidc".to_string(),
        "--provider-display-name=Community Cloud".to_string(),
        format!("--oidc-issuer-url={issuer}"),
        "--scope=openid email profile".to_string(),
        "--code-challenge-method=S256".to_string(),
        // Who gets through is the groups below, not their address
        "--email-domain=*".to_string(),
        // Straight to Authentik, since it's the only way in
        "--skip-provider-button=true".to_string(),
        // TLS ends at the Gateway, which says so in the forwarded
        // headers, along with the hostname the request was for
        "--reverse-proxy=true".to_string(),
        "--cookie-secure=true".to_string(),
        "--cookie-name=_cc_environment".to_string(),
        // Says who it is in its answer, for the application
        "--set-xauthrequest=true".to_string(),
    ];
    args.extend(allowed.iter().map(|group| format!("--allowed-group={group}")));
    let selector = BTreeMap::from([("app.kubernetes.io/name".to_string(), name(namespace))]);
    Deployment {
        metadata: metadata(namespace, settings),
        spec: Some(DeploymentSpec {
            // A session lives in the cookie, so it could be more
            replicas: Some(1),
            selector: LabelSelector {
                match_labels: Some(selector),
                ..Default::default()
            },
            template: PodTemplateSpec {
                metadata: Some(ObjectMeta {
                    labels: Some(pod_labels(namespace)),
                    ..Default::default()
                }),
                spec: Some(PodSpec {
                    // Nothing in it talks to the API server
                    automount_service_account_token: Some(false),
                    security_context: Some(PodSecurityContext {
                        run_as_non_root: Some(true),
                        run_as_user: Some(PROXY_USER),
                        ..Default::default()
                    }),
                    containers: vec![Container {
                        name: "oauth2-proxy".to_string(),
                        image: Some(settings.gate_image.clone()),
                        args: Some(args),
                        env: Some(vec![
                            from_secret("OAUTH2_PROXY_CLIENT_ID", &settings.gate_secret, CLIENT_ID_KEY),
                            from_secret("OAUTH2_PROXY_CLIENT_SECRET", &settings.gate_secret, CLIENT_SECRET_KEY),
                            from_secret("OAUTH2_PROXY_COOKIE_SECRET", &name(namespace), COOKIE_KEY),
                        ]),
                        ports: Some(vec![ContainerPort {
                            name: Some("http".to_string()),
                            container_port: PORT,
                            ..Default::default()
                        }]),
                        // Answers whether or not Authentik does, which
                        // is right: restarting this fixes neither
                        readiness_probe: Some(probe(10)),
                        liveness_probe: Some(probe(20)),
                        resources: Some(ResourceRequirements {
                            requests: Some(BTreeMap::from([
                                ("memory".to_string(), Quantity("32Mi".to_string())),
                                ("cpu".to_string(), Quantity("10m".to_string())),
                            ])),
                            ..Default::default()
                        }),
                        security_context: Some(SecurityContext {
                            allow_privilege_escalation: Some(false),
                            read_only_root_filesystem: Some(true),
                            capabilities: Some(Capabilities {
                                drop: Some(vec!["ALL".to_string()]),
                                ..Default::default()
                            }),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }],
                    ..Default::default()
                }),
            },
            ..Default::default()
        }),
        ..Default::default()
    }
}

fn service(namespace: &str, settings: &Settings) -> Service {
    Service {
        metadata: metadata(namespace, settings),
        spec: Some(ServiceSpec {
            selector: Some(BTreeMap::from([(
                "app.kubernetes.io/name".to_string(),
                name(namespace),
            )])),
            ports: Some(vec![ServicePort {
                name: Some("http".to_string()),
                port: PORT,
                target_port: Some(IntOrString::String("http".to_string())),
                ..Default::default()
            }]),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// What lets one namespace's routes, and no other's, name its proxy.
pub fn reference_grant(namespace: &str, settings: &Settings) -> Value {
    json!({
        "apiVersion": REFERENCE_GRANT.api_version(),
        "kind": REFERENCE_GRANT.kind,
        "metadata": {
            "name": name(namespace),
            "namespace": settings.gate_namespace,
            "labels": labels(namespace),
        },
        "spec": {
            "from": [{ "group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "namespace": namespace }],
            "to": [{ "group": "", "kind": "Service", "name": name(namespace) }],
        },
    })
}

/// The rules of an environment's route: the proxy's own path straight
/// to it, and everything else to the application once the proxy has
/// been asked.
pub fn rules(app: &str, port: i32, namespace: &str, settings: &Settings) -> Value {
    let proxy = json!({ "name": name(namespace), "namespace": settings.gate_namespace, "port": PORT });
    json!([
        {
            "matches": [{ "path": { "type": "PathPrefix", "value": PROXY_PATH } }],
            "backendRefs": [proxy],
        },
        {
            "matches": [{ "path": { "type": "PathPrefix", "value": "/" } }],
            "filters": [{
                "type": "ExternalAuth",
                "externalAuth": {
                    "protocol": "HTTP",
                    "backendRef": proxy,
                    "http": {
                        // The session is in a cookie
                        "allowedHeaders": ["cookie"],
                        "allowedResponseHeaders": IDENTITY_HEADERS,
                    },
                },
            }],
            "backendRefs": [{ "name": app, "port": port }],
        },
    ])
}

/// How an environment stands with its sign-in, for the SignInRequired
/// condition, and whether it may be given a route.
pub struct Standing {
    pub required: bool,
    pub reason: &'static str,
    pub message: String,
    /// Whether its hostnames may be served: not when it's meant to be
    /// behind the sign-in and can't be.
    pub serve: bool,
    /// Whether its route asks the proxy first.
    pub gated: bool,
}

impl Standing {
    fn closed(reason: &'static str, message: String) -> Self {
        Self {
            required: false,
            reason,
            message: format!("{message}, so its hostnames aren't served"),
            serve: false,
            gated: false,
        }
    }
}

fn secret_text(secret: &Secret, key: &str) -> Option<String> {
    secret
        .data
        .as_ref()?
        .get(key)
        .and_then(|value| String::from_utf8(value.0.clone()).ok())
        .filter(|text| !text.trim().is_empty())
}

/// The proxy's own Secret, with the key it seals sessions with, made
/// once and kept: a new key would sign everybody out.
async fn ensure_cookie(ctx: &Context, namespace: &str) -> Result<()> {
    let secrets = Api::<Secret>::namespaced(ctx.client.clone(), &ctx.settings.gate_namespace);
    if let Some(existing) = secrets.get_opt(&name(namespace)).await?
        && secret_text(&existing, COOKIE_KEY).is_some()
    {
        return Ok(());
    }
    let key: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(COOKIE_KEY_LENGTH)
        .map(char::from)
        .collect();
    let secret = Secret {
        metadata: metadata(namespace, &ctx.settings),
        data: Some(BTreeMap::from([(COOKIE_KEY.to_string(), ByteString(key.into_bytes()))])),
        ..Default::default()
    };
    match secrets.create(&PostParams::default(), &secret).await {
        Ok(_) => Ok(()),
        Err(kube::Error::Api(status)) if status.code == 409 => {
            resources::apply(&secrets, &name(namespace), &secret).await.map(|_| ())
        }
        Err(error) => Err(error.into()),
    }
}

/// Take a namespace's proxy away, with what was made for it.
async fn remove(ctx: &Context, namespace: &str) -> Result<()> {
    let gate = &ctx.settings.gate_namespace;
    let name = name(namespace);
    let gone = |result: std::result::Result<(), kube::Error>| match result {
        Err(error) if !resources::is_not_found(&error) => Err(Error::from(error)),
        _ => Ok(()),
    };
    match resources::delete_dynamic(&ctx.client, &REFERENCE_GRANT, gate, &name).await {
        Ok(()) | Err(Error::MissingService(_)) => {}
        Err(error) => return Err(error),
    }
    let params = DeleteParams::default();
    gone(
        Api::<Deployment>::namespaced(ctx.client.clone(), gate)
            .delete(&name, &params)
            .await
            .map(|_| ()),
    )?;
    gone(
        Api::<Service>::namespaced(ctx.client.clone(), gate)
            .delete(&name, &params)
            .await
            .map(|_| ()),
    )?;
    gone(
        Api::<Secret>::namespaced(ctx.client.clone(), gate)
            .delete(&name, &params)
            .await
            .map(|_| ()),
    )
}

/// Bring a namespace's proxy in line with what its applications ask
/// for: there while any is behind the sign-in, gone otherwise, and
/// Authentik told every address people come back to.
///
/// @param ctx
/// @param namespace
/// @param leaving an application being deleted, which no longer counts
/// @returns the groups let in, when there's a proxy
pub async fn sync(ctx: &Context, namespace: &str, leaving: Option<&str>) -> Result<Option<Vec<String>>> {
    let everywhere = Api::<WebApplication>::all(ctx.client.clone())
        .list(&ListParams::default())
        .await?
        .items;
    let staying: Vec<&WebApplication> = everywhere
        .iter()
        .filter(|app| {
            let (its_namespace, its_name) = identity(app);
            app.metadata.deletion_timestamp.is_none()
                && !(its_namespace == namespace && Some(its_name.as_str()) == leaving)
        })
        .collect();
    let here = staying
        .iter()
        .any(|app| app.namespace().as_deref() == Some(namespace) && wanted(app));

    let allowed = if here {
        let Some(issuer) = issuer(&ctx.settings) else {
            return Err(Error::Config(
                "Cirrus doesn't know where people reach Authentik (CIRRUS_AUTHENTIK_PUBLIC_URL)".to_string(),
            ));
        };
        let found = Api::<Namespace>::all(ctx.client.clone()).get(namespace).await?;
        let allowed = groups(&found, &ctx.settings);
        ensure_cookie(ctx, namespace).await?;
        let gate = &ctx.settings.gate_namespace;
        resources::apply(
            &Api::<Deployment>::namespaced(ctx.client.clone(), gate),
            &name(namespace),
            &deployment(namespace, &allowed, &issuer, &ctx.settings),
        )
        .await?;
        resources::apply(
            &Api::<Service>::namespaced(ctx.client.clone(), gate),
            &name(namespace),
            &service(namespace, &ctx.settings),
        )
        .await?;
        resources::apply_dynamic(&ctx.client, &REFERENCE_GRANT, reference_grant(namespace, &ctx.settings)).await?;
        Some(allowed)
    } else {
        remove(ctx, namespace).await?;
        None
    };

    // Authentik's list, from every namespace's environments
    let wanted_callbacks = callbacks(staying.iter().copied());
    if let Some(authentik) = Authentik::connect(&ctx.client, &ctx.settings).await? {
        authentik
            .set_redirects(&ctx.settings.gate_slug, &wanted_callbacks)
            .await?;
    } else if !wanted_callbacks.is_empty() {
        return Err(Error::Config(
            "Cirrus has no account in Authentik to tell it where to send people back to".to_string(),
        ));
    }
    Ok(allowed)
}

/// Whether the client the proxies sign in as is there: the Secret the
/// installer's cirrus package makes once Authentik is installed.
async fn configured(ctx: &Context) -> Result<bool> {
    let secret = Api::<Secret>::namespaced(ctx.client.clone(), &ctx.settings.gate_namespace)
        .get_opt(&ctx.settings.gate_secret)
        .await?;
    Ok(secret.is_some_and(|secret| {
        secret_text(&secret, CLIENT_ID_KEY).is_some() && secret_text(&secret, CLIENT_SECRET_KEY).is_some()
    }))
}

/// Put an environment behind its namespace's sign-in, or say why it
/// can't be. None for an application that isn't an environment.
///
/// @param ctx
/// @param app
/// @param was whether it had a SignInRequired condition before, and so
///   may have left a proxy to tidy away
/// @returns
pub async fn ensure(ctx: &Context, app: &WebApplication, was: bool) -> Result<Option<Standing>> {
    let (namespace, _) = identity(app);
    // Tidying after an application that doesn't want a sign-in, which
    // isn't worth holding it up for
    let tidy = async || {
        if let Err(error) = sync(ctx, &namespace, None).await {
            tracing::warn!(%namespace, %error, "couldn't tidy the namespace's sign-in; leaving it");
        }
    };
    let Some(environment) = &app.spec.environment else {
        if was {
            tidy().await;
        }
        return Ok(None);
    };
    if !wanted(app) {
        // Public now, or with no hostname: its proxy may have nothing
        // left to do
        tidy().await;
        let (reason, message) = if environment.public {
            ("Public", "anyone who has its address can open it".to_string())
        } else {
            (
                "NoHostnames",
                "it has no hostname, so nobody outside the cluster reaches it".to_string(),
            )
        };
        return Ok(Some(Standing {
            required: false,
            reason,
            message,
            serve: true,
            gated: false,
        }));
    }
    if !configured(ctx).await? {
        return Ok(Some(Standing::closed(
            "NotSetUp",
            format!(
                "the cluster has no sign-in for environments: the Secret {}/{} isn't there, which the installer's \
                 cirrus package makes once Authentik is installed",
                ctx.settings.gate_namespace, ctx.settings.gate_secret
            ),
        )));
    }
    Ok(Some(match sync(ctx, &namespace, None).await {
        Ok(Some(allowed)) => Standing {
            required: true,
            reason: "Required",
            message: format!("people in {} can open it, once signed in", allowed.join(", ")),
            serve: true,
            gated: true,
        },
        Ok(None) => Standing::closed("NotSetUp", "its namespace's sign-in couldn't be made".to_string()),
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't set up the namespace's sign-in");
            Standing::closed("Failed", format!("its namespace's sign-in couldn't be set up: {error}"))
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::{EnvironmentSpec, ImageSpec, WebApplicationSpec};

    fn app(name: &str, hostnames: &[&str], environment: Option<bool>) -> WebApplication {
        let mut app = WebApplication::new(
            name,
            WebApplicationSpec {
                image: ImageSpec {
                    repository: "registry.example/shop".into(),
                    tag: "main".into(),
                },
                hostnames: hostnames.iter().map(|each| each.to_string()).collect(),
                environment: environment.map(|public| EnvironmentSpec {
                    of: "shop".into(),
                    name: "staging".into(),
                    public,
                }),
                ..Default::default()
            },
        );
        app.metadata.namespace = Some("team".into());
        app
    }

    fn namespace(labels: &[(&str, &str)], annotations: &[(&str, &str)]) -> Namespace {
        let pairs = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
        };
        Namespace {
            metadata: ObjectMeta {
                name: Some("team".into()),
                labels: Some(pairs(labels)),
                annotations: Some(pairs(annotations)),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[test]
    fn only_an_environment_with_a_hostname_that_isnt_public_is_behind_it() {
        assert!(wanted(&app("shop-staging", &["staging.example"], Some(false))));
        assert!(!wanted(&app("shop-staging", &["staging.example"], Some(true))));
        assert!(!wanted(&app("shop-staging", &[], Some(false))));
        assert!(!wanted(&app("shop", &["shop.example"], None)));
    }

    #[test]
    fn authentik_is_told_each_hostname_exactly() {
        let apps = [
            app("shop", &["shop.example"], None),
            app("shop-staging", &["staging.example", "alt.example"], Some(false)),
            app("shop-demo", &["demo.example"], Some(true)),
        ];
        assert_eq!(
            callbacks(&apps).into_iter().collect::<Vec<_>>(),
            [
                "https://alt.example/oauth2/callback",
                "https://staging.example/oauth2/callback"
            ]
        );
    }

    #[test]
    fn a_namespace_is_never_open_to_everyone_with_an_account() {
        let settings = Settings::default();
        // In no organization: the cluster's admins
        assert_eq!(
            groups(&namespace(&[], &[]), &settings),
            std::slice::from_ref(&settings.admin_group)
        );
        // In one: its people, in any role
        let organization = groups(&namespace(&[(ORGANIZATION_LABEL, "acme")], &[]), &settings);
        assert_eq!(organization.len(), Role::ALL.len());
        assert!(organization.contains(&"k8s-org-acme-viewer".to_string()));
        // An admin's say wins over both, and an empty one doesn't count
        let said = namespace(
            &[(ORGANIZATION_LABEL, "acme")],
            &[(GROUPS_ANNOTATION, " qa , ,clients")],
        );
        assert_eq!(groups(&said, &settings), ["qa", "clients"]);
        let blank = namespace(&[], &[(GROUPS_ANNOTATION, " , ")]);
        assert_eq!(groups(&blank, &settings), std::slice::from_ref(&settings.admin_group));
    }

    #[test]
    fn the_proxy_holds_people_to_the_groups_and_runs_beside_cirrus() {
        let settings = Settings::default();
        let made = deployment(
            "team",
            &["qa".into()],
            "https://auth.example/application/o/x/",
            &settings,
        );
        assert_eq!(
            made.metadata.namespace.as_deref(),
            Some(settings.gate_namespace.as_str())
        );
        assert_eq!(made.metadata.name.as_deref(), Some("environments-team"));
        let pod = made.spec.unwrap().template.spec.unwrap();
        let container = &pod.containers[0];
        let args = container.args.as_ref().unwrap();
        assert!(args.contains(&"--allowed-group=qa".to_string()));
        assert!(args.contains(&"--upstream=static://200".to_string()));
        // It works the address to come back to out per request
        assert!(!args.iter().any(|arg| arg.starts_with("--redirect-url")));
        // The client's secret is read from beside Cirrus, never copied
        let env = container.env.as_ref().unwrap();
        let from = |variable: &str| {
            env.iter()
                .find(|each| each.name == variable)
                .and_then(|each| each.value_from.as_ref()?.secret_key_ref.as_ref())
                .map(|key| key.name.clone())
        };
        assert_eq!(from("OAUTH2_PROXY_CLIENT_SECRET"), Some(settings.gate_secret.clone()));
        assert_eq!(
            from("OAUTH2_PROXY_COOKIE_SECRET"),
            Some("environments-team".to_string())
        );
    }

    #[test]
    fn only_its_own_namespaces_routes_may_name_a_proxy() {
        let settings = Settings::default();
        let grant = reference_grant("team", &settings);
        assert_eq!(grant["metadata"]["namespace"], settings.gate_namespace);
        assert_eq!(
            grant["spec"]["from"],
            json!([{ "group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "namespace": "team" }])
        );
        assert_eq!(grant["spec"]["to"][0]["name"], "environments-team");
    }

    #[test]
    fn everything_but_the_proxys_own_path_is_asked_about() {
        let settings = Settings::default();
        let made = rules("shop-staging", 8080, "team", &settings);
        assert_eq!(made[0]["matches"][0]["path"]["value"], PROXY_PATH);
        assert!(made[0].get("filters").is_none());
        assert_eq!(made[0]["backendRefs"][0]["name"], "environments-team");
        assert_eq!(made[1]["filters"][0]["type"], "ExternalAuth");
        assert_eq!(made[1]["filters"][0]["externalAuth"]["backendRef"]["port"], PORT);
        assert_eq!(
            made[1]["backendRefs"],
            json!([{ "name": "shop-staging", "port": 8080 }])
        );
    }

    #[test]
    fn a_long_namespaces_proxy_still_has_a_name() {
        let long = "n".repeat(63);
        let made = name(&long);
        assert!(made.len() <= 63, "{made}");
        assert_ne!(made, name(&format!("{}x", &long[..62])));
        assert_eq!(name("team"), "environments-team");
    }
}
