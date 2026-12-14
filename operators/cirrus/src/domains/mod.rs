//! @file
//! Domain: a namespace saying a domain is its own, and proving it.
//!
//! An application is served on whatever hostnames its spec names, and
//! until this, on any at all: Cirrus made the listener and asked for
//! the certificate without a thought for whose name it was. That holds
//! while every namespace belongs to the same people. On a cluster other
//! people's applications share, it lets one claim another's hostname,
//! or get a certificate for any name that happens to point here.
//!
//! So a hostname has to be under a domain its namespace holds
//! (ownership.rs), and there are three ways to hold one:
//!
//! - a **Domain** here, in the namespace, whose owner has proved it by
//!   publishing a TXT record only they could have. That's the way for
//!   people bringing a domain of their own, with nobody at the cluster
//!   taking their word for it;
//! - the namespace's **annotation**, which someone who can change the
//!   Namespace sets. For the cluster's own namespaces, and domains its
//!   owner vouches for;
//! - a **DnsProvider** naming the namespace, which already decides
//!   whose records go in the domain.
//!
//! Proof by DNS rather than by serving a file, because the point is to
//! decide before anything is served, and because a name's DNS is the
//! thing its owner controls whoever hosts it today.
//!
//! The value to publish is made from the namespace's UID and the
//! domain. It's nothing secret: knowing it is no use without the
//! domain's DNS, and since it differs per namespace, one tenant's
//! record proves nothing for another, including a namespace made later
//! with the same name.
//!
//! The resource is namespaced, unlike a DnsProvider, because making one
//! grants nothing. What grants is `status.verified`, which only Cirrus
//! writes: the roles a tenant has cover Domains but not their status.

pub mod controller;
pub mod lookup;
pub mod ownership;

use k8s_openapi::apimachinery::pkg::apis::meta::v1::Condition;
use kube::CustomResource;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// On a Namespace: domains it holds on its owner's say-so, with commas
/// between. Only someone who can change the Namespace can set it,
/// which the roles a tenant is given don't allow.
pub const DOMAINS_ANNOTATION: &str = "network.community-cloud.technology/domains";

// Where the proof goes: a name of its own under the domain, so it
// can't collide with a record the domain needs, and so it can be
// delegated on its own
pub const RECORD_PREFIX: &str = "_community-cloud";

// What the record's value starts with, so one among a name's other
// TXT records says what it's for
pub const VALUE_PREFIX: &str = "community-cloud-verification=";

// DNS's limit on a whole name
const MAX_DOMAIN_LENGTH: usize = 253;

/// A domain a namespace says is its own.
#[derive(CustomResource, Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[kube(
    group = "community-cloud.technology",
    version = "v1alpha1",
    kind = "Domain",
    plural = "domains",
    namespaced,
    status = "DomainStatus",
    printcolumn = r#"{"name":"Domain","type":"string","jsonPath":".spec.domain"}"#,
    printcolumn = r#"{"name":"Verified","type":"boolean","jsonPath":".status.verified"}"#,
    printcolumn = r#"{"name":"Record","type":"string","jsonPath":".status.record","priority":1}"#,
    printcolumn = r#"{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp"}"#
)]
#[serde(rename_all = "camelCase")]
pub struct DomainSpec {
    /// The domain, such as acme.example. Holding it covers every name
    /// under it, unless another namespace holds a part of it.
    pub domain: String,
}

/// What Cirrus has made of a Domain.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DomainStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_generation: Option<i64>,
    /// The name of the TXT record to publish.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<String>,
    /// The value it has to have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Whether the namespace holds the domain. Only Cirrus writes
    /// this, and it's the one thing here that grants anything.
    #[serde(default)]
    pub verified: bool,
    /// The domain that was verified, so changing the spec's starts
    /// again rather than carrying the old one's proof over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_domain: Option<String>,
    /// When it was first verified.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at: Option<String>,
    /// When the record was last seen with the right value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<String>,
    /// When it was last looked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<Condition>,
}

/// A domain as it's compared: lower case, no dot at the end, and no
/// "*." in front, since a wildcard is a name under the domain like any
/// other.
pub fn normalise(domain: &str) -> String {
    let lowered = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    lowered.strip_prefix("*.").unwrap_or(&lowered).to_string()
}

/// What's wrong with a domain as something to hold, or None.
///
/// A single label is refused: nobody holds "com", and a name with no
/// dot is one the cluster's own DNS answers, not the world's.
pub fn problem(domain: &str) -> Option<String> {
    let domain = normalise(domain);
    if domain.is_empty() {
        return Some("it names no domain".to_string());
    }
    if domain.len() > MAX_DOMAIN_LENGTH {
        return Some(format!("\"{domain}\" is longer than a domain name can be"));
    }
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() < 2 {
        return Some(format!(
            "\"{domain}\" isn't a domain someone can hold: it needs at least two parts, as acme.example has"
        ));
    }
    let well_formed = |label: &&str| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    };
    if !labels.iter().all(well_formed) {
        return Some(format!(
            "\"{domain}\" isn't a domain name: each part is letters, digits and hyphens, with dots between"
        ));
    }
    None
}

/// The name of the TXT record that proves a domain.
pub fn record_name(domain: &str) -> String {
    format!("{RECORD_PREFIX}.{}", normalise(domain))
}

/// The value the record has to have, for this namespace and domain.
///
/// From the namespace's UID, not its name: a namespace deleted and
/// made again under the same name is someone else's until they prove
/// otherwise.
pub fn record_value(namespace_uid: &str, domain: &str) -> String {
    let digest = Sha256::digest(format!("{namespace_uid}:{}", normalise(domain)).as_bytes());
    let hex: String = digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect();
    format!("{VALUE_PREFIX}{hex}")
}

/// The domains a Namespace's annotation gives it.
pub fn annotated(annotation: Option<&String>) -> Vec<String> {
    annotation
        .map(|value| {
            value
                .split([',', ' ', '\n'])
                .map(normalise)
                .filter(|domain| !domain.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domains_are_compared_without_case_dots_or_wildcards() {
        assert_eq!(normalise(" Acme.Example. "), "acme.example");
        assert_eq!(normalise("*.acme.example"), "acme.example");
    }

    #[test]
    fn a_domain_needs_two_parts_and_dns_characters() {
        assert!(problem("acme.example").is_none());
        assert!(problem("shop.acme.example").is_none());
        assert!(problem("com").unwrap().contains("two parts"));
        assert!(problem("").unwrap().contains("no domain"));
        assert!(problem("acme..example").is_some());
        assert!(problem("acme.exa mple").is_some());
        assert!(problem("-acme.example").is_some());
        assert!(problem(&format!("{}.example", "a".repeat(64))).is_some());
    }

    #[test]
    fn the_record_is_a_name_under_the_domain() {
        assert_eq!(record_name("Acme.Example"), "_community-cloud.acme.example");
    }

    #[test]
    fn the_value_is_the_namespaces_own() {
        let one = record_value("uid-1", "acme.example");
        assert!(one.starts_with(VALUE_PREFIX));
        assert_eq!(one.len(), VALUE_PREFIX.len() + 32);
        assert_eq!(one, record_value("uid-1", "ACME.example."));
        // Another namespace, or the same name made again, has another
        assert_ne!(one, record_value("uid-2", "acme.example"));
        assert_ne!(one, record_value("uid-1", "other.example"));
    }

    #[test]
    fn the_annotation_is_a_list() {
        assert!(annotated(None).is_empty());
        assert_eq!(
            annotated(Some(&"acme.example, Shop.Example\n*.wild.example,".to_string())),
            ["acme.example", "shop.example", "wild.example"]
        );
    }
}
