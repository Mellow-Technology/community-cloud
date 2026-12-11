//! @file
//! Which name an application has in the cluster's shared services, and
//! making sure it's never handed another application's.
//!
//! An application's vhost and bucket are named by `shared_name`, which
//! can't collide. Ones made before it was carry the older,
//! hyphen-joined name, which can: "a-shop" in "team" and "shop" in
//! "team-a" were both "team-a-shop", and the second to reconcile was
//! handed the first's RabbitMQ credentials. Those keep their name only
//! where what's under it is shown to be the application's own, so
//! nothing has to be moved; anything else gets the new name.
//!
//! And before applying anything under a name, whoever already has it
//! is checked. Server-side apply with force would otherwise quietly
//! take an object over, labels and all.

use kube::api::{DynamicObject, ListParams};
use kube::{Resource, ResourceExt};

use super::Context;
use crate::crd::WebApplication;
use crate::error::{Error, Result};
use crate::naming::{legacy_shared_name, shared_name};
use crate::resources::{self, BUCKET, Kind, S3_IDENTITY, VHOST};

const NAMESPACE_LABEL: &str = "cirrus.community-cloud.technology/namespace";
const NAME_LABEL: &str = "cirrus.community-cloud.technology/name";

// What a resource of a kind names in SeaweedFS
type SeaweedName = fn(&DynamicObject) -> Option<String>;

/// Whether an object made in another namespace is labelled as this
/// application's. See `cross_namespace_labels`.
pub fn labelled_for(object: &DynamicObject, namespace: &str, name: &str) -> bool {
    let labels = object.labels();
    labels.get(NAMESPACE_LABEL).map(String::as_str) == Some(namespace)
        && labels.get(NAME_LABEL).map(String::as_str) == Some(name)
}

/// Whether an object in the application's own namespace is owned by
/// it.
pub fn owned_by(object: &DynamicObject, app: &WebApplication) -> bool {
    let uid = app.meta().uid.as_deref();
    uid.is_some()
        && object
            .owner_references()
            .iter()
            .any(|owner| Some(owner.uid.as_str()) == uid)
}

/// The name of the application's vhost, user and permission in the
/// services namespace: the old one if its vhost is already there and
/// labelled as the application's, otherwise the new one.
pub async fn rabbitmq_name(ctx: &Context, app: &WebApplication) -> Result<String> {
    let (namespace, name) = super::identity(app);
    let legacy = legacy_shared_name(&namespace, &name);
    let vhost = resources::get_dynamic(&ctx.client, &VHOST, &ctx.settings.services_namespace, &legacy).await?;
    if vhost.is_some_and(|vhost| labelled_for(&vhost, &namespace, &name)) {
        return Ok(legacy);
    }
    Ok(shared_name(&namespace, &name))
}

/// The name of the application's bucket and S3 user: the old one if
/// the Bucket resource under it is already the application's own,
/// otherwise the new one.
pub async fn bucket_name(ctx: &Context, app: &WebApplication) -> Result<String> {
    let (namespace, name) = super::identity(app);
    let legacy = legacy_shared_name(&namespace, &name);
    let bucket = resources::get_dynamic(&ctx.client, &BUCKET, &namespace, &legacy).await?;
    if bucket.is_some_and(|bucket| owned_by(&bucket, app)) {
        return Ok(legacy);
    }
    Ok(shared_name(&namespace, &name))
}

/// Refuse a name in the services namespace that's already another
/// application's, or something Cirrus didn't make.
pub async fn claim_in_services(ctx: &Context, app: &WebApplication, kind: &Kind, object_name: &str) -> Result<()> {
    let (namespace, name) = super::identity(app);
    let services = &ctx.settings.services_namespace;
    let Some(existing) = resources::get_dynamic(&ctx.client, kind, services, object_name).await? else {
        return Ok(());
    };
    if labelled_for(&existing, &namespace, &name) {
        return Ok(());
    }
    Err(Error::NotPermitted(format!(
        "the {} {object_name} in {services} belongs to {}, not to this application, so it isn't taken over",
        kind.kind,
        describe_owner(&existing),
    )))
}

/// Refuse a bucket or S3 user name that a resource in any other
/// namespace already gives SeaweedFS. Both are one list for the whole
/// of SeaweedFS, whichever namespace asked for them.
pub async fn claim_in_seaweedfs(ctx: &Context, app: &WebApplication, shared: &str) -> Result<()> {
    let (namespace, _) = super::identity(app);
    let checks: [(&Kind, SeaweedName); 2] = [
        (&BUCKET, |object| {
            object.data["spec"]["name"]
                .as_str()
                .map(str::to_string)
                .or_else(|| object.metadata.name.clone())
        }),
        (&S3_IDENTITY, |object| object.metadata.name.clone()),
    ];
    for (kind, named) in checks {
        let all = kind.all(&ctx.client).list(&ListParams::default()).await?;
        let taken = all.items.iter().find(|object| {
            named(object).as_deref() == Some(shared) && object.namespace().as_deref() != Some(namespace.as_str())
        });
        if let Some(other) = taken {
            return Err(Error::NotPermitted(format!(
                "SeaweedFS already has a {} called {shared}, asked for from the namespace {}, so it isn't shared with this application",
                kind.kind,
                other.namespace().unwrap_or_default(),
            )));
        }
    }
    Ok(())
}

fn describe_owner(object: &DynamicObject) -> String {
    let labels = object.labels();
    match (labels.get(NAMESPACE_LABEL), labels.get(NAME_LABEL)) {
        (Some(namespace), Some(name)) => format!("the application {name} in {namespace}"),
        _ => "something Cirrus didn't make".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reconcile::tests::app;
    use k8s_openapi::apimachinery::pkg::apis::meta::v1::OwnerReference;
    use kube::api::ApiResource;

    fn object(labels: &[(&str, &str)], owner: Option<&str>) -> DynamicObject {
        let mut object = DynamicObject::new("x", &ApiResource::erase::<k8s_openapi::api::core::v1::ConfigMap>(&()));
        object.metadata.labels = Some(
            labels
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect(),
        );
        object.metadata.owner_references = owner.map(|uid| {
            vec![OwnerReference {
                uid: uid.to_string(),
                ..Default::default()
            }]
        });
        object
    }

    #[test]
    fn labels_must_name_both_the_namespace_and_the_application() {
        let ours = object(&[(NAMESPACE_LABEL, "team"), (NAME_LABEL, "a-shop")], None);
        assert!(labelled_for(&ours, "team", "a-shop"));
        // The other side of the old collision
        assert!(!labelled_for(&ours, "team-a", "shop"));
        assert!(!labelled_for(&object(&[], None), "team", "a-shop"));
    }

    #[test]
    fn ownership_is_by_uid() {
        let app = app();
        assert!(owned_by(&object(&[], Some("0000-1111")), &app));
        assert!(!owned_by(&object(&[], Some("2222-3333")), &app));
        assert!(!owned_by(&object(&[], None), &app));
    }

    #[test]
    fn an_owner_is_described_from_its_labels() {
        let labelled = object(&[(NAMESPACE_LABEL, "team-a"), (NAME_LABEL, "shop")], None);
        assert_eq!(describe_owner(&labelled), "the application shop in team-a");
        assert_eq!(describe_owner(&object(&[], None)), "something Cirrus didn't make");
    }
}
