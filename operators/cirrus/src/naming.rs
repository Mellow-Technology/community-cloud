//! @file
//! Names for what Cirrus makes in the shared services.
//!
//! An application's own resources sit in its own namespace and can
//! take its name, and so can its Postgres database, since each
//! namespace has its own Postgres. What it gets in RabbitMQ and
//! SeaweedFS can't: there's one of each for the whole cluster, so two
//! applications called "shop" in different namespaces would otherwise
//! be handed the same vhost. Those names carry the namespace too.
//!
//! Joining the two with a hyphen isn't enough on its own, since both
//! may have hyphens in them: "a-shop" in "team" and "shop" in "team-a"
//! are both "team-a-shop". Nothing that can go in a namespace's name
//! is safe as a separator, so a shared name also ends in a hash of the
//! namespace and name together, which tells the two apart. Names made
//! before that keep working; see `legacy_shared_name`.
//!
//! Kubernetes names are at most 63 characters, and so are Postgres
//! identifiers. A name that would be longer is cut and given a hash
//! of the whole, so two long names sharing a prefix still differ.

use sha2::{Digest, Sha256};

// Both Kubernetes object names and Postgres identifiers stop at 63
const MAX_NAME: usize = 63;

// Enough of a hash that two cut names won't collide in practice
const HASH_LENGTH: usize = 8;

/// Hex of a SHA-256, cut to `length`.
pub fn short_hash(input: &str, length: usize) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    hex[..length].to_string()
}

/// `base`, ending in a hash of `key`, cut to fit if need be.
fn tagged(base: &str, key: &str, separator: char) -> String {
    let hash = short_hash(key, HASH_LENGTH);
    let keep = (MAX_NAME - HASH_LENGTH - 1).min(base.len());
    let prefix = base[..keep].trim_end_matches(separator);
    format!("{prefix}{separator}{hash}")
}

fn fit(name: String, separator: char) -> String {
    if name.len() <= MAX_NAME {
        return name;
    }
    let hash = short_hash(&name, HASH_LENGTH);
    let keep = MAX_NAME - HASH_LENGTH - 1;
    let prefix = name[..keep].trim_end_matches(separator);
    format!("{prefix}{separator}{hash}")
}

/// A name for a Kubernetes object in a shared service's namespace,
/// and for the vhost, bucket and S3 user that go with it. Unique to
/// the application however the namespace and name are hyphenated.
pub fn shared_name(namespace: &str, name: &str) -> String {
    tagged(&format!("{namespace}-{name}"), &format!("{namespace}/{name}"), '-')
}

/// What `shared_name` was before it carried a hash. Two applications
/// can share it, so it's only used for what an application already
/// has under it, and only once that's been shown to be its own.
pub fn legacy_shared_name(namespace: &str, name: &str) -> String {
    fit(format!("{namespace}-{name}"), '-')
}

/// The ServiceAccount, ClusterRoleBinding and Deployment of the
/// ExternalDNS a DnsProvider runs for one namespace. "cirrus-dns-"
/// rather than the installer's "external-dns-", so the two can never
/// claim each other's objects.
pub fn dns_instance_name(provider: &str, namespace: &str) -> String {
    fit(format!("cirrus-dns-{provider}-{namespace}"), '-')
}

/// The namespace a namespace's builder runs in. See forge/builder.rs.
pub fn builds_namespace(namespace: &str) -> String {
    fit(format!("cirrus-builds-{namespace}"), '-')
}

/// The namespace an organization's agents have their ServiceAccounts
/// in. See organizations/agents.rs.
pub fn organization_namespace(organization: &str) -> String {
    fit(format!("cirrus-org-{organization}"), '-')
}

/// The Postgres role and database name. Hyphens would have to be
/// quoted everywhere they're used, so they become underscores.
pub fn postgres_identifier(name: &str) -> String {
    fit(name.replace('-', "_"), '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_names_pass_through() {
        assert_eq!(legacy_shared_name("shop", "web"), "shop-web");
        assert_eq!(postgres_identifier("web-app"), "web_app");
    }

    #[test]
    fn shared_names_keep_the_namespace_and_name_and_end_in_a_hash() {
        let shared = shared_name("shop", "web");
        assert!(shared.starts_with("shop-web-"));
        assert_eq!(shared.len(), "shop-web-".len() + HASH_LENGTH);
        assert_eq!(shared, shared_name("shop", "web"));
    }

    #[test]
    fn hyphens_can_not_make_two_applications_share_a_name() {
        // The two once collided as "team-a-shop"
        assert_eq!(
            legacy_shared_name("team", "a-shop"),
            legacy_shared_name("team-a", "shop")
        );
        assert_ne!(shared_name("team", "a-shop"), shared_name("team-a", "shop"));
    }

    #[test]
    fn long_names_fit_and_stay_distinct() {
        let a = shared_name(&"a".repeat(40), &format!("{}1", "b".repeat(30)));
        let b = shared_name(&"a".repeat(40), &format!("{}2", "b".repeat(30)));
        assert!(a.len() <= MAX_NAME);
        assert_ne!(a, b);
        assert!(!a.contains("--"));
        assert!(postgres_identifier(&"x".repeat(100)).len() <= MAX_NAME);
    }

    #[test]
    fn an_organizations_own_namespace_is_named_for_it_and_fits() {
        assert_eq!(organization_namespace("acme"), "cirrus-org-acme");
        let long = organization_namespace(&"a".repeat(63));
        assert!(long.len() <= MAX_NAME && long.starts_with("cirrus-org-"));
        assert_ne!(long, organization_namespace(&format!("{}b", "a".repeat(62))));
        // Meteorologist works the name out too, and its tests hold it
        // to this one (ui/meteorologist/src/lib/organizations/agents.test.ts)
        assert_eq!(long, format!("cirrus-org-{}-65e2602d", "a".repeat(43)));
    }

    #[test]
    fn builds_namespaces_are_named_for_theirs_and_fit() {
        assert_eq!(builds_namespace("shop"), "cirrus-builds-shop");
        let long = builds_namespace(&"n".repeat(63));
        assert!(long.len() <= MAX_NAME && long.starts_with("cirrus-builds-"));
    }

    #[test]
    fn dns_instances_are_named_apart_from_the_installers() {
        assert_eq!(dns_instance_name("office", "cc-office"), "cirrus-dns-office-cc-office");
        let long = dns_instance_name(&"p".repeat(40), &"n".repeat(40));
        assert!(long.len() <= MAX_NAME && long.starts_with("cirrus-dns-"));
        assert_ne!(
            long,
            dns_instance_name(&"p".repeat(40), &format!("{}x", "n".repeat(39)))
        );
    }
}
