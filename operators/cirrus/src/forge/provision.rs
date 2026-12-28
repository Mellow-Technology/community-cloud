//! @file
//! A namespace's place on the cluster's own Forgejo.
//!
//! A namespace with the Forgejo capability
//! (`community-cloud.technology/forgejo="true"`, a switch in
//! Meteorologist) gets, from Cirrus, acting as Forgejo's administrator:
//!
//! - an organization of its own, named after the namespace, which is
//!   where its repositories and images go;
//! - a bot account, `cirrus-<namespace>`, in a team that can write to
//!   every repository in the organization, packages and Actions
//!   included;
//! - a token for the bot, kept in the namespace as the Secret
//!   `cirrus-forgejo`. It's labelled as a forge connection, so
//!   Meteorologist offers it without anyone pasting a token, and a
//!   WebApplication whose Forgejo source names no Forgejo uses it;
//! - a pull Secret for the registry, `pull-<host>`, the same as one
//!   Meteorologist makes, and on the namespace's default
//!   ServiceAccount, so its pods can pull what's pushed there;
//! - a hook on the organization, to Cirrus inside the cluster, for
//!   every image pushed to it, signed with the namespace's own secret
//!   (`cirrus-forgejo-webhook`) and sent to the namespace's own path,
//!   five random words kept in the same Secret (../hook_path/mod.rs);
//! - a builder, a Forgejo Actions runner with BuildKit, for its
//!   repositories' builds (./builder.rs).
//!
//! It's done once, and done again only when something's missing: the
//! token's Secret records the hook it made, the address the hook was
//! given, and the organization it's for. A hook recorded at another
//! address than the one it should have, or at none because it was made
//! when addresses named the namespace, is changed in place, by its id. Taking the capability away leaves all of it, the organization
//! and what's in it above all: that's code and images, and deleting
//! them is a person's decision, in Forgejo.
//!
//! Someone who already made an organization with the namespace's name
//! in Forgejo finds Cirrus's team added to it, rather than an error:
//! the namespace's name is the agreement about where its code goes.

use std::collections::BTreeMap;

use base64::Engine;
use k8s_openapi::ByteString;
use k8s_openapi::api::core::v1::{LocalObjectReference, Secret, ServiceAccount};
use kube::api::{ObjectMeta, Patch, PatchParams};
use kube::{Api, Client};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::Previous;
use super::builtin::{self, BuiltinForgejo};
use super::forgejo::{Forgejo, MAX_NAME};
use crate::error::Result;
use crate::hook_path;
use crate::naming::short_hash;
use crate::reconcile::postgres::{generate_password, secret_text};
use crate::settings::Settings;

/// The label that gives a namespace its place on Forgejo.
pub const FORGEJO_LABEL: &str = "community-cloud.technology/forgejo";

/// The connection Cirrus makes, and the keys in it.
pub const CONNECTION_SECRET: &str = "cirrus-forgejo";
pub const TOKEN_KEY: &str = "token";
pub const USERNAME_KEY: &str = "username";

/// What marks a Secret as a forge connection, for Meteorologist, and
/// what it says about the forge.
pub const CONNECTION_LABEL: &str = "community-cloud.technology/forge-connection";
pub const FORGE_ANNOTATION: &str = "community-cloud.technology/forge";
pub const FORGE_URL_ANNOTATION: &str = "community-cloud.technology/forge-url";
pub const BUILTIN_ANNOTATION: &str = "community-cloud.technology/forge-builtin";
pub const ORG_ANNOTATION: &str = "community-cloud.technology/forge-org";
pub const REGISTRY_ANNOTATION: &str = "community-cloud.technology/registry";
// The organization hook it made, so it isn't made again
pub const HOOK_ANNOTATION: &str = "cirrus.community-cloud.technology/forgejo-hook";
// The address that hook was last given, so it's moved when the address
// it should have is another
pub const HOOK_URL_ANNOTATION: &str = "cirrus.community-cloud.technology/forgejo-hook-url";

/// The namespace's webhook secret, and its key.
pub const WEBHOOK_SECRET: &str = "cirrus-forgejo-webhook";
pub const WEBHOOK_KEY: &str = "secret";

// The bot's team, and its token's name and scopes: its repositories
// and packages, and the organization, which making a repository in it
// needs. What it can actually do there is its team's: write, not owner,
// so not the organization's teams or settings.
const TEAM: &str = "cirrus";
const TOKEN_NAME: &str = "cirrus";
pub const TOKEN_SCOPES: [&str; 4] = ["write:repository", "write:package", "write:organization", "read:user"];

pub const MANAGED_BY: (&str, &str) = ("app.kubernetes.io/managed-by", "cirrus");

/// What the capabilities report says about a namespace's Forgejo.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ForgeReport {
    pub kind: String,
    /// Forgejo's public address
    pub url: String,
    /// The namespace's organization on it
    pub organization: String,
    /// Where images pushed there are pulled from
    pub registry: String,
    /// The Secret with the bot's token
    pub connection: String,
    pub ready: bool,
    /// Why it isn't, when it isn't
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    /// Its builder (./builder.rs), once the rest is ready
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builds: Option<super::builder::BuildsReport>,
}

/// Fit a name in Forgejo's limit, keeping it recognisable and unique.
pub fn forgejo_name(name: &str) -> String {
    if name.len() <= MAX_NAME {
        return name.to_string();
    }
    let hash = short_hash(name, 8);
    let keep = MAX_NAME - hash.len() - 1;
    format!("{}-{hash}", name[..keep].trim_end_matches('-'))
}

/// The namespace's organization.
pub fn organization(namespace: &str) -> String {
    forgejo_name(namespace)
}

/// The namespace's bot.
pub fn bot(namespace: &str) -> String {
    forgejo_name(&format!("cirrus-{namespace}"))
}

/// The pull Secret's name for a registry, as Meteorologist names them.
pub fn pull_secret_name(registry: &str) -> String {
    let host: String = registry
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or_default()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let mut collapsed = String::new();
    for c in host.chars() {
        if c == '-' && collapsed.ends_with('-') {
            continue;
        }
        collapsed.push(c);
    }
    format!("pull-{}", collapsed.trim_matches('-'))
}

/// A .dockerconfigjson for one registry.
pub fn docker_config(registry: &str, username: &str, password: &str) -> String {
    let auth = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
    json!({ "auths": { registry: { "username": username, "password": password, "auth": auth } } }).to_string()
}

/// Whether a namespace asks for a place on Forgejo.
pub fn wanted(labels: Option<&BTreeMap<String, String>>) -> bool {
    labels.and_then(|labels| labels.get(FORGEJO_LABEL)).map(String::as_str) == Some("true")
}

/// The administrator's client, signed in with the password from the
/// Secret the package record names.
pub async fn admin_client(client: &Client, forge: &BuiltinForgejo) -> Result<Forgejo> {
    let password = super::read_secret_key(client, &forge.admin.namespace, &forge.admin.name, &forge.admin.key).await?;
    Ok(Forgejo::with_password(&forge.api_url, &forge.admin.username, &password))
}

/// Give a namespace its place on the cluster's own Forgejo, and say
/// how that went.
pub async fn ensure(client: &Client, settings: &Settings, namespace: &str) -> ForgeReport {
    let mut report = ForgeReport {
        kind: "forgejo".to_string(),
        organization: organization(namespace),
        connection: CONNECTION_SECRET.to_string(),
        ..Default::default()
    };
    let forge = match builtin::find(client).await {
        Ok(Some(forge)) => forge,
        Ok(None) => {
            report.problem = Some(
                "the cluster has no Forgejo of its own: install the installer's forgejo package first".to_string(),
            );
            return report;
        }
        Err(error) => {
            report.problem = Some(error.to_string());
            return report;
        }
    };
    report.url = forge.url.clone();
    report.registry = forge.registry.clone();
    match provision(client, settings, namespace, &forge).await {
        Ok(()) => report.ready = true,
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't set the namespace up on Forgejo");
            report.problem = Some(error.to_string());
            return report;
        }
    }
    let built = async {
        let admin = admin_client(client, &forge).await?;
        super::builder::ensure(
            client,
            namespace,
            &report.organization,
            &forge,
            &admin,
            settings.builder_policies,
            &settings.s3_endpoint,
        )
        .await
    };
    report.builds = Some(match built.await {
        Ok(builds) => builds,
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't set the namespace's builder up");
            super::builder::BuildsReport {
                problem: Some(error.to_string()),
                ..Default::default()
            }
        }
    });
    report
}

async fn provision(client: &Client, settings: &Settings, namespace: &str, forge: &BuiltinForgejo) -> Result<()> {
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let org = organization(namespace);
    let bot = bot(namespace);
    let existing = secrets.get_opt(CONNECTION_SECRET).await?;
    let annotation = |key: &str| {
        existing
            .as_ref()
            .and_then(|secret| secret.metadata.annotations.as_ref())
            .and_then(|annotations| annotations.get(key))
            .cloned()
    };
    let current_token = existing
        .as_ref()
        .and_then(|secret| secret_text(secret, TOKEN_KEY))
        .filter(|_| annotation(ORG_ANNOTATION).as_deref() == Some(org.as_str()))
        .filter(|_| annotation(FORGE_URL_ANNOTATION).as_deref() == Some(forge.url.as_str()));
    let hook_id = annotation(HOOK_ANNOTATION);
    let hook_secret = webhook_secret(client, namespace).await?;
    let hook_url = settings.internal_hook_url(&hook_secret.path);
    let hook_in_place = hook_id.is_some() && annotation(HOOK_URL_ANNOTATION).as_deref() == Some(hook_url.as_str());

    // Everything's there: nothing to ask Forgejo
    if current_token.is_some() && hook_in_place {
        return Ok(());
    }

    let admin = admin_client(client, forge).await?;
    admin
        .ensure_org(&org, &format!("Community Cloud namespace {namespace}"))
        .await?;

    let token = match current_token {
        Some(token) => token,
        None => {
            // A new password each time, used once to make the token
            // and then forgotten
            let password = format!("{}!Aa1", generate_password());
            let email = format!("{bot}@cirrus.invalid");
            admin.ensure_user(&bot, &email, &password).await?;
            admin.set_password(&bot, &password).await?;
            admin.ensure_team_member(&org, TEAM, &bot).await?;
            Forgejo::with_password(&forge.api_url, &bot, &password)
                .create_token(&bot, TOKEN_NAME, &TOKEN_SCOPES)
                .await?
        }
    };

    ensure_pull_secret(client, namespace, &forge.registry, &bot, &token).await?;

    let hook = match hook_id {
        Some(id) if hook_in_place => id,
        // None yet, or one at another address, which is moved: found
        // by the id recorded for it
        recorded => {
            let previous = Previous {
                id: recorded.and_then(|id| id.parse().ok()),
                url: None,
            };
            admin
                .ensure_org_hook(&org, &hook_url, &hook_secret.secret, &previous)
                .await?
                .to_string()
        }
    };

    let connection = Secret {
        metadata: ObjectMeta {
            name: Some(CONNECTION_SECRET.to_string()),
            namespace: Some(namespace.to_string()),
            labels: Some(BTreeMap::from([
                (CONNECTION_LABEL.to_string(), "true".to_string()),
                (MANAGED_BY.0.to_string(), MANAGED_BY.1.to_string()),
            ])),
            annotations: Some(BTreeMap::from([
                (FORGE_ANNOTATION.to_string(), "forgejo".to_string()),
                (FORGE_URL_ANNOTATION.to_string(), forge.url.clone()),
                (BUILTIN_ANNOTATION.to_string(), "true".to_string()),
                (ORG_ANNOTATION.to_string(), org.clone()),
                (REGISTRY_ANNOTATION.to_string(), forge.registry.clone()),
                (HOOK_ANNOTATION.to_string(), hook),
                (HOOK_URL_ANNOTATION.to_string(), hook_url),
            ])),
            ..Default::default()
        },
        type_: Some("Opaque".to_string()),
        data: Some(BTreeMap::from([
            (TOKEN_KEY.to_string(), ByteString(token.into_bytes())),
            (USERNAME_KEY.to_string(), ByteString(bot.into_bytes())),
        ])),
        ..Default::default()
    };
    secrets
        .patch(
            CONNECTION_SECRET,
            &PatchParams::apply("cirrus").force(),
            &Patch::Apply(&connection),
        )
        .await?;
    Ok(())
}

/// What a namespace's Forgejo hooks are registered with: the secret
/// Forgejo signs each delivery with, and the path that is their
/// address.
pub struct HookSecret {
    pub secret: String,
    pub path: String,
}

/// The namespace's webhook secret and path, each made the first time
/// it's needed and kept from then on. A Secret from before hooks had
/// paths is given one, with its secret left as it is.
///
/// @param client
/// @param namespace
/// @returns
pub async fn webhook_secret(client: &Client, namespace: &str) -> Result<HookSecret> {
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let existing = secrets.get_opt(WEBHOOK_SECRET).await?;
    let secret = existing
        .as_ref()
        .and_then(|existing| secret_text(existing, WEBHOOK_KEY))
        .filter(|secret| !secret.is_empty());
    if let (Some(existing), Some(secret)) = (&existing, &secret)
        && let Some(path) = hook_path::of(existing)
        && made_by_cirrus(existing)
    {
        return Ok(HookSecret {
            secret: secret.clone(),
            path,
        });
    }
    let hook = HookSecret {
        secret: secret.unwrap_or_else(generate_password),
        // The path it has, if only the label was lost, so the address
        // Forgejo already sends to stays right
        path: existing
            .as_ref()
            .and_then(|existing| secret_text(existing, hook_path::KEY))
            .filter(|path| hook_path::well_formed(path))
            .unwrap_or_else(hook_path::generate),
    };
    let made = Secret {
        metadata: ObjectMeta {
            name: Some(WEBHOOK_SECRET.to_string()),
            namespace: Some(namespace.to_string()),
            labels: Some(BTreeMap::from([
                (MANAGED_BY.0.to_string(), MANAGED_BY.1.to_string()),
                (hook_path::LABEL.to_string(), hook.path.clone()),
            ])),
            ..Default::default()
        },
        data: Some(BTreeMap::from([
            (WEBHOOK_KEY.to_string(), ByteString(hook.secret.clone().into_bytes())),
            (hook_path::KEY.to_string(), ByteString(hook.path.clone().into_bytes())),
        ])),
        ..Default::default()
    };
    secrets
        .patch(
            WEBHOOK_SECRET,
            &PatchParams::apply("cirrus").force(),
            &Patch::Apply(&made),
        )
        .await?;
    Ok(hook)
}

/// Whether a Secret says Cirrus made it.
///
/// @param secret
/// @returns
pub fn made_by_cirrus(secret: &Secret) -> bool {
    secret
        .metadata
        .labels
        .as_ref()
        .and_then(|labels| labels.get(MANAGED_BY.0))
        .map(String::as_str)
        == Some(MANAGED_BY.1)
}

// The registry's pull Secret, on the default ServiceAccount. One a
// person made for the same registry is theirs, and left alone.
async fn ensure_pull_secret(client: &Client, namespace: &str, registry: &str, bot: &str, token: &str) -> Result<()> {
    let name = pull_secret_name(registry);
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let theirs = secrets.get_opt(&name).await?.is_some_and(|secret| {
        secret
            .metadata
            .labels
            .as_ref()
            .and_then(|labels| labels.get(MANAGED_BY.0))
            .map(String::as_str)
            != Some(MANAGED_BY.1)
    });
    if !theirs {
        let pull = Secret {
            metadata: ObjectMeta {
                name: Some(name.clone()),
                namespace: Some(namespace.to_string()),
                labels: Some(BTreeMap::from([(MANAGED_BY.0.to_string(), MANAGED_BY.1.to_string())])),
                annotations: Some(BTreeMap::from([(
                    REGISTRY_ANNOTATION.to_string(),
                    registry.to_string(),
                )])),
                ..Default::default()
            },
            type_: Some("kubernetes.io/dockerconfigjson".to_string()),
            data: Some(BTreeMap::from([(
                ".dockerconfigjson".to_string(),
                ByteString(docker_config(registry, bot, token).into_bytes()),
            )])),
            ..Default::default()
        };
        secrets
            .patch(&name, &PatchParams::apply("cirrus").force(), &Patch::Apply(&pull))
            .await?;
    }

    let accounts = Api::<ServiceAccount>::namespaced(client.clone(), namespace);
    let Some(account) = accounts.get_opt("default").await? else {
        return Ok(());
    };
    let mut pulls = account.image_pull_secrets.unwrap_or_default();
    if pulls.iter().any(|each| each.name == name) {
        return Ok(());
    }
    pulls.push(LocalObjectReference { name });
    accounts
        .patch(
            "default",
            &PatchParams::default(),
            &Patch::Merge(json!({ "imagePullSecrets": pulls })),
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_fit_forgejo() {
        assert_eq!(organization("team-a"), "team-a");
        assert_eq!(bot("team-a"), "cirrus-team-a");
        let long = "a-namespace-whose-name-is-far-longer-than-forty-characters";
        assert_eq!(organization(long).len(), MAX_NAME);
        assert_ne!(organization(long), organization(&format!("{long}x")));
        assert!(bot(long).starts_with("cirrus-a-namespace"));
    }

    #[test]
    fn pull_secrets_are_named_as_meteorologist_names_them() {
        assert_eq!(pull_secret_name("git.example.org"), "pull-git-example-org");
        assert_eq!(
            pull_secret_name("https://Git.Example.org:443/"),
            "pull-git-example-org-443"
        );
    }

    #[test]
    fn docker_config_has_the_credentials() {
        let config: serde_json::Value =
            serde_json::from_str(&docker_config("git.example.org", "bot", "token")).unwrap();
        assert_eq!(config["auths"]["git.example.org"]["username"], "bot");
        assert_eq!(config["auths"]["git.example.org"]["auth"], "Ym90OnRva2Vu");
    }

    #[test]
    fn only_a_namespace_that_asks() {
        let mut labels = BTreeMap::new();
        assert!(!wanted(Some(&labels)));
        labels.insert(FORGEJO_LABEL.to_string(), "true".to_string());
        assert!(wanted(Some(&labels)));
        assert!(!wanted(None));
    }
}
