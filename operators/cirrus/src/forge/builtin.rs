//! @file
//! The cluster's own Forgejo, from what the installer recorded.
//!
//! Every package the installer puts on the cluster leaves a record: a
//! ConfigMap in community-cloud labelled with the package's name, with
//! the record as JSON (installer/src/cli/commands/PackageRecord.ts).
//! A forge's record has a `forge` block: its public address, which is
//! also its container registry; where it's reached inside the
//! cluster; and its administrator, by the Secret with the password.
//! That's everything Cirrus needs to give a namespace an organization
//! there without anyone configuring anything.
//!
//! The record is read as untrusted, since anyone who can write a
//! ConfigMap in community-cloud could write one. Its administrator
//! Secret has to be in the package's own namespace, as the installer
//! makes it, so a record can't point Cirrus at some other Secret.

use k8s_openapi::api::core::v1::ConfigMap;
use kube::api::ListParams;
use kube::{Api, Client};
use serde::Deserialize;

use crate::error::{Error, Result};

// Where the installer keeps its records, what finds them, and the key
// the record is under
pub const RECORD_NAMESPACE: &str = "community-cloud";
pub const RECORD_LABEL: &str = "community-cloud.technology/package";
pub const RECORD_KEY: &str = "record.json";

/// The cluster's own Forgejo.
#[derive(Debug, Clone, PartialEq)]
pub struct BuiltinForgejo {
    /// Its public address, e.g. https://git.example.org
    pub url: String,
    /// Where Cirrus reaches its API, inside the cluster
    pub api_url: String,
    /// Its container registry's host
    pub registry: String,
    pub admin: AdminSecret,
}

/// Where the administrator's password is.
#[derive(Debug, Clone, PartialEq)]
pub struct AdminSecret {
    pub namespace: String,
    pub name: String,
    pub key: String,
    pub username: String,
}

#[derive(Deserialize)]
struct Record {
    namespace: String,
    forge: Option<RecordedForge>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedForge {
    kind: String,
    url: String,
    api_url: String,
    registry: String,
    admin: RecordedAdmin,
}

#[derive(Deserialize)]
struct RecordedAdmin {
    secret: RecordedSecret,
    username: String,
}

#[derive(Deserialize)]
struct RecordedSecret {
    namespace: String,
    name: String,
    key: String,
}

/// The Forgejo in a record, if it has one and it's well formed.
pub fn from_record(text: &str) -> Option<BuiltinForgejo> {
    let record: Record = serde_json::from_str(text).ok()?;
    let forge = record.forge?;
    if forge.kind != "forgejo" || forge.admin.secret.namespace != record.namespace {
        return None;
    }
    Some(BuiltinForgejo {
        url: forge.url.trim_end_matches('/').to_string(),
        api_url: forge.api_url.trim_end_matches('/').to_string(),
        registry: forge.registry,
        admin: AdminSecret {
            namespace: forge.admin.secret.namespace,
            name: forge.admin.secret.name,
            key: forge.admin.secret.key,
            username: forge.admin.username,
        },
    })
}

/// The cluster's own Forgejo, or None when it hasn't one.
pub async fn find(client: &Client) -> Result<Option<BuiltinForgejo>> {
    let records = Api::<ConfigMap>::namespaced(client.clone(), RECORD_NAMESPACE)
        .list(&ListParams::default().labels(RECORD_LABEL))
        .await?;
    Ok(records
        .items
        .iter()
        .filter_map(|record| record.data.as_ref()?.get(RECORD_KEY))
        .find_map(|text| from_record(text)))
}

/// The cluster's own Forgejo, as an error when it hasn't one.
pub async fn require(client: &Client) -> Result<BuiltinForgejo> {
    find(client).await?.ok_or_else(|| {
        Error::Config(
            "the cluster has no Forgejo of its own (no package record with a forge in community-cloud), so a \
             Forgejo source needs a url and a tokenSecret"
                .to_string(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(secret_namespace: &str, kind: &str) -> String {
        json!({
            "version": 1,
            "name": "forgejo",
            "namespace": "cc-office",
            "forge": {
                "kind": kind,
                "url": "https://git.example.org/",
                "apiUrl": "http://forgejo.cc-office.svc.cluster.local:3000/",
                "registry": "git.example.org",
                "admin": {
                    "secret": {"namespace": secret_namespace, "name": "forgejo-admin", "key": "password"},
                    "username": "forgejo-admin"
                }
            }
        })
        .to_string()
    }

    #[test]
    fn reads_the_forge_from_a_record() {
        assert_eq!(
            from_record(&record("cc-office", "forgejo")),
            Some(BuiltinForgejo {
                url: "https://git.example.org".into(),
                api_url: "http://forgejo.cc-office.svc.cluster.local:3000".into(),
                registry: "git.example.org".into(),
                admin: AdminSecret {
                    namespace: "cc-office".into(),
                    name: "forgejo-admin".into(),
                    key: "password".into(),
                    username: "forgejo-admin".into(),
                },
            })
        );
    }

    #[test]
    fn refuses_an_administrator_secret_outside_the_package() {
        assert_eq!(from_record(&record("kube-system", "forgejo")), None);
    }

    #[test]
    fn ignores_records_without_a_forgejo() {
        assert_eq!(from_record(&record("cc-office", "gitea")), None);
        assert_eq!(
            from_record(r#"{"version":1,"name":"methods","namespace":"cc-office"}"#),
            None
        );
        assert_eq!(from_record("not json"), None);
    }
}
