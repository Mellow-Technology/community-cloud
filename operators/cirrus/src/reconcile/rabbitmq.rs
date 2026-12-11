//! @file
//! A vhost of its own in the cluster's shared RabbitMQ, and a user
//! that can only use that vhost.
//!
//! The topology operator only acts on resources that can see the
//! RabbitmqCluster, which is in cc-office, so these go there — and are
//! removed by the
//! finalizer, since nothing in another namespace can own them. The
//! operator makes up the user's name and password into
//! `<user>-user-credentials` beside them; those are copied into the
//! application's namespace as `<app>-rabbitmq`, with an AMQP_URL.
//!
//! The name in cc-office is the application's shared name; see
//! `shared`. Nothing already there under it is taken over unless it's
//! labelled as this application's, since the credentials beside it
//! would be handed over with it.

use std::collections::BTreeMap;

use k8s_openapi::ByteString;
use k8s_openapi::api::core::v1::Secret;
use kube::Api;
use kube::api::ObjectMeta;
use serde_json::{Value, json};

use super::postgres::secret_text;
use super::{Context, Outcome, Provided, owner_reference};
use crate::crd::{WebApplication, labels};
use crate::error::Result;
use crate::resources::{self, PERMISSION, RABBITMQ_USER, VHOST};
use crate::settings::Settings;

pub async fn ensure(ctx: &Context, app: &WebApplication) -> Result<Outcome> {
    let (namespace, _) = super::identity(app);
    let settings = &ctx.settings;
    let shared = super::shared::rabbitmq_name(ctx, app).await?;
    let built = build(app, settings, &shared);
    for (kind, _) in &built {
        super::shared::claim_in_services(ctx, app, kind, &shared).await?;
    }
    for (kind, object) in built {
        resources::apply_dynamic(&ctx.client, kind, object).await?;
    }

    let generated = Api::<Secret>::namespaced(ctx.client.clone(), &settings.services_namespace)
        .get_opt(&format!("{shared}-user-credentials"))
        .await?;
    let credentials = generated
        .as_ref()
        .and_then(|secret| Some((secret_text(secret, "username")?, secret_text(secret, "password")?)));
    let Some((username, password)) = credentials else {
        return Ok(Outcome::Pending(
            "waiting for RabbitMQ's topology operator to make the user".to_string(),
        ));
    };

    let secret = connection_secret(app, settings, &shared, &username, &password);
    let secret_name = secret.metadata.name.clone().unwrap_or_default();
    resources::apply(
        &Api::<Secret>::namespaced(ctx.client.clone(), &namespace),
        &secret_name,
        &secret,
    )
    .await?;
    Ok(Outcome::Ready(Provided {
        env_from: vec![secret_name],
        env: vec![],
    }))
}

/// The vhost, user and permission, in the services namespace.
pub fn build(app: &WebApplication, settings: &Settings, shared: &str) -> Vec<(&'static resources::Kind, Value)> {
    let (namespace, name) = super::identity(app);
    let metadata = json!({
        "name": shared,
        "namespace": settings.services_namespace,
        "labels": super::cross_namespace_labels(&namespace, &name),
    });
    let cluster = json!({ "name": settings.rabbitmq_cluster });
    vec![
        (
            &VHOST,
            json!({
                "apiVersion": VHOST.api_version(),
                "kind": VHOST.kind,
                "metadata": metadata,
                "spec": { "name": shared, "rabbitmqClusterReference": cluster },
            }),
        ),
        (
            &RABBITMQ_USER,
            json!({
                "apiVersion": RABBITMQ_USER.api_version(),
                "kind": RABBITMQ_USER.kind,
                "metadata": metadata,
                "spec": { "rabbitmqClusterReference": cluster },
            }),
        ),
        (
            &PERMISSION,
            json!({
                "apiVersion": PERMISSION.api_version(),
                "kind": PERMISSION.kind,
                "metadata": metadata,
                "spec": {
                    "vhost": shared,
                    "userReference": { "name": shared },
                    "permissions": { "configure": ".*", "write": ".*", "read": ".*" },
                    "rabbitmqClusterReference": cluster,
                },
            }),
        ),
    ]
}

pub fn connection_secret(
    app: &WebApplication,
    settings: &Settings,
    vhost: &str,
    username: &str,
    password: &str,
) -> Secret {
    let (namespace, name) = super::identity(app);
    let host = settings.rabbitmq_host();
    let url = format!(
        "amqp://{}:{}@{host}:5672/{}",
        urlencoding::encode(username),
        urlencoding::encode(password),
        urlencoding::encode(vhost)
    );
    let values = [
        ("RABBITMQ_HOST", host.clone()),
        ("RABBITMQ_PORT", "5672".to_string()),
        ("RABBITMQ_USERNAME", username.to_string()),
        ("RABBITMQ_PASSWORD", password.to_string()),
        ("RABBITMQ_VHOST", vhost.to_string()),
        ("AMQP_URL", url),
    ];
    Secret {
        metadata: ObjectMeta {
            name: Some(format!("{name}-rabbitmq")),
            namespace: Some(namespace),
            labels: Some(labels(&name)),
            owner_references: Some(vec![owner_reference(app)]),
            ..Default::default()
        },
        data: Some(
            values
                .into_iter()
                .map(|(k, v)| (k.to_string(), ByteString(v.into_bytes())))
                .collect::<BTreeMap<_, _>>(),
        ),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reconcile::tests::app;

    #[test]
    fn everything_lands_beside_the_cluster() {
        let built = build(&app(), &Settings::default(), "team-shop-1a2b3c4d");
        assert!(built.iter().all(|(_, o)| o["metadata"]["namespace"] == "cc-office"));
        assert!(built.iter().all(|(_, o)| o["metadata"]["name"] == "team-shop-1a2b3c4d"));
        assert_eq!(built[0].1["spec"]["name"], "team-shop-1a2b3c4d");
        assert_eq!(built[2].1["spec"]["vhost"], "team-shop-1a2b3c4d");
        assert_eq!(built[2].1["spec"]["userReference"]["name"], "team-shop-1a2b3c4d");
        let labels = &built[0].1["metadata"]["labels"];
        assert_eq!(labels["cirrus.community-cloud.technology/namespace"], "team");
        assert_eq!(labels["cirrus.community-cloud.technology/name"], "shop");
    }

    #[test]
    fn url_escapes_credentials() {
        let secret = connection_secret(&app(), &Settings::default(), "team-shop", "u/x", "p@ss");
        let url = secret_text(&secret, "AMQP_URL").unwrap();
        assert_eq!(url, "amqp://u%2Fx:p%40ss@rabbitmq.cc-office.svc:5672/team-shop");
    }
}
