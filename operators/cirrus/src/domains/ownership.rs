//! @file
//! Whether a namespace may serve a hostname.
//!
//! Two questions, kept apart because they fail differently.
//!
//! **Does the namespace hold the name?** A hostname belongs to
//! whoever holds the most specific domain it's under. A namespace
//! holding acme.example holds shop.acme.example too, until another
//! holds shop.acme.example itself; then the narrower one wins, the
//! same rule a DnsProvider's excludeDomains writes out by hand, and
//! the one DNS itself works by. Two namespaces may hold the very same
//! domain, when its owner proved it twice or the cluster's owner said
//! so, and then both do.
//!
//! **Is the name already being served?** Whatever the answer above, one
//! hostname is one listener. The Gateway's own answer to two
//! ListenerSets naming it is unspecified enough to differ between
//! implementations, so Cirrus decides first: whoever is serving it
//! keeps it, and between two that both are, the older. What something
//! other than an application serves (the cluster's own services) is
//! never given up.
//!
//! When holding is enforced, an application serving a name its
//! namespace doesn't hold doesn't count as serving it: it's about to
//! stop, and mustn't keep the rightful owner out in the meantime.
//!
//! All of it is plain data in, a decision out, so what a tenant can and
//! can't take is settled by the tests here, not by what a cluster
//! happened to have in it.

use std::collections::BTreeSet;

use k8s_openapi::jiff::Timestamp;

use super::normalise;
use crate::settings::HostnameOwnership;

/// How a namespace came to hold a domain.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Source {
    /// A Domain in the namespace, proved by its TXT record
    Verified,
    /// The Namespace's annotation
    Granted,
    /// A DnsProvider naming the namespace
    Dns,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Verified => "verified",
            Self::Granted => "granted",
            Self::Dns => "dns",
        }
    }
}

/// One namespace holding one domain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub namespace: String,
    pub domain: String,
    /// Parts of the domain this doesn't cover: a DnsProvider's
    /// excludeDomains.
    pub exclude: Vec<String>,
    pub source: Source,
}

impl Grant {
    pub fn new(namespace: &str, domain: &str, source: Source) -> Self {
        Self {
            namespace: namespace.to_string(),
            domain: normalise(domain),
            exclude: Vec::new(),
            source,
        }
    }

    fn covers(&self, hostname: &str) -> bool {
        within(hostname, &self.domain) && !self.exclude.iter().any(|excluded| within(hostname, excluded))
    }

    // How narrow it is: a domain with more parts is a smaller piece
    fn parts(&self) -> usize {
        self.domain.split('.').count()
    }
}

/// Whether a name is a domain or under it. Both as `normalise` leaves
/// them.
pub fn within(name: &str, domain: &str) -> bool {
    !domain.is_empty() && (name == domain || name.ends_with(&format!(".{domain}")))
}

/// What a namespace holds of a hostname.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Holding {
    /// It's the namespace's, under this domain
    Held { domain: String, source: Source },
    /// The namespace holds a domain it's under, but another holds a
    /// narrower one
    Narrower { domain: String },
    /// Nothing the namespace holds covers it
    Unheld,
}

/// What `namespace` holds of `hostname`, among every grant on the
/// cluster.
pub fn holding(grants: &[Grant], namespace: &str, hostname: &str) -> Holding {
    let hostname = normalise(hostname);
    let covering: Vec<&Grant> = grants.iter().filter(|grant| grant.covers(&hostname)).collect();
    let Some(narrowest) = covering.iter().map(|grant| grant.parts()).max() else {
        return Holding::Unheld;
    };
    let ours = covering
        .iter()
        .filter(|grant| grant.namespace == namespace)
        .max_by_key(|grant| grant.parts());
    match ours {
        Some(grant) if grant.parts() == narrowest => Holding::Held {
            domain: grant.domain.clone(),
            source: grant.source,
        },
        Some(grant) => Holding::Narrower {
            domain: grant.domain.clone(),
        },
        None => Holding::Unheld,
    }
}

/// A ListenerSet on the cluster, as far as hostnames go.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Listening {
    pub namespace: String,
    pub name: String,
    pub hostnames: Vec<String>,
    pub created: Option<Timestamp>,
    /// Whether a WebApplication owns it. Anything else is the
    /// cluster's own, or made by hand by someone allowed to.
    pub application: bool,
}

impl Listening {
    fn serves(&self, hostname: &str) -> bool {
        self.hostnames.iter().any(|served| listener(served) == hostname)
    }

    // Older first; between two made in the same second, by name, so
    // both sides of a tie come to the same answer
    fn seniority(&self) -> (Option<Timestamp>, &str, &str) {
        (self.created, &self.namespace, &self.name)
    }
}

// A hostname as a listener has it. Unlike a domain, the "*." stays: a
// wildcard and the name it's under are two listeners.
fn listener(hostname: &str) -> String {
    hostname.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// A hostname an application asked for and isn't given.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub hostname: String,
    pub why: String,
}

/// What becomes of an application's hostnames.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Decision {
    /// The ones it's served on, in the order it gave them
    pub served: Vec<String>,
    pub refused: Vec<Refusal>,
    /// Served for now, but not held: what enforcing would refuse.
    /// Only filled when holding is reported and not enforced.
    pub unheld: Vec<Refusal>,
}

impl Decision {
    /// Everything refused, as one sentence.
    pub fn refusals(&self) -> String {
        sentences(&self.refused)
    }

    pub fn warnings(&self) -> String {
        sentences(&self.unheld)
    }
}

fn sentences(refusals: &[Refusal]) -> String {
    refusals
        .iter()
        .map(|refusal| refusal.why.as_str())
        .collect::<Vec<_>>()
        .join("; ")
}

fn not_held(grants: &[Grant], namespace: &str, hostname: &str) -> Option<String> {
    match holding(grants, namespace, hostname) {
        Holding::Held { .. } => None,
        Holding::Narrower { domain } => Some(format!(
            "{hostname} is under a part of {domain} that another namespace holds"
        )),
        Holding::Unheld => Some(format!("{hostname} isn't under a domain this namespace holds")),
    }
}

// Who already serves a hostname, if anyone this application has to
// give way to
fn taken<'a>(
    mode: HostnameOwnership,
    grants: &[Grant],
    sets: &'a [Listening],
    namespace: &str,
    name: &str,
    hostname: &str,
) -> Option<&'a Listening> {
    let ours = sets
        .iter()
        .find(|set| set.namespace == namespace && set.name == name && set.application);
    let serving = ours.filter(|set| set.serves(hostname));
    sets.iter()
        .filter(|set| !(set.namespace == namespace && set.name == name && set.application))
        .filter(|set| set.serves(hostname))
        .find(|other| {
            if !other.application {
                return true;
            }
            if mode == HostnameOwnership::Enforce
                && !matches!(holding(grants, &other.namespace, hostname), Holding::Held { .. })
            {
                return false;
            }
            match serving {
                Some(ours) => other.seniority() < ours.seniority(),
                None => true,
            }
        })
}

/// Decide an application's hostnames: `name` in `namespace`, asking
/// for `hostnames`, on a cluster with these grants and ListenerSets.
pub fn decide(
    mode: HostnameOwnership,
    grants: &[Grant],
    sets: &[Listening],
    namespace: &str,
    name: &str,
    hostnames: &[String],
) -> Decision {
    let mut decision = Decision::default();
    let mut seen = BTreeSet::new();
    for asked in hostnames {
        let hostname = listener(asked);
        // The same name twice is one listener
        if hostname.is_empty() || !seen.insert(hostname.clone()) {
            continue;
        }
        if mode == HostnameOwnership::Off {
            decision.served.push(asked.clone());
            continue;
        }
        if let Some(other) = taken(mode, grants, sets, namespace, name, &hostname) {
            let by = if !other.application {
                "something else on the cluster".to_string()
            } else if other.namespace == namespace {
                format!("{} in this namespace", other.name)
            } else {
                "an application in another namespace".to_string()
            };
            decision.refused.push(Refusal {
                hostname: hostname.clone(),
                why: format!("{hostname} is already served by {by}"),
            });
            continue;
        }
        match not_held(grants, namespace, &hostname) {
            Some(why) if mode == HostnameOwnership::Enforce => {
                decision.refused.push(Refusal { hostname, why });
                continue;
            }
            Some(why) => decision.unheld.push(Refusal {
                hostname: hostname.clone(),
                why,
            }),
            None => {}
        }
        decision.served.push(asked.clone());
    }
    decision
}

#[cfg(test)]
mod tests {
    use super::*;
    use HostnameOwnership::{Enforce, Off, Report};

    fn names(hostnames: &[&str]) -> Vec<String> {
        hostnames.iter().map(|name| name.to_string()).collect()
    }

    fn set(namespace: &str, name: &str, hostnames: &[&str], second: i64) -> Listening {
        Listening {
            namespace: namespace.to_string(),
            name: name.to_string(),
            hostnames: names(hostnames),
            created: Some(Timestamp::from_second(second).unwrap()),
            application: true,
        }
    }

    #[test]
    fn a_domain_covers_itself_and_what_is_under_it() {
        assert!(within("acme.example", "acme.example"));
        assert!(within("shop.acme.example", "acme.example"));
        assert!(within("a.b.acme.example", "acme.example"));
        // Not a name that only ends the same way
        assert!(!within("notacme.example", "acme.example"));
        assert!(!within("example", "acme.example"));
        assert!(!within("acme.example", ""));
    }

    #[test]
    fn a_namespace_holds_what_is_under_its_domains() {
        let grants = [Grant::new("team", "acme.example", Source::Verified)];
        assert_eq!(
            holding(&grants, "team", "Shop.Acme.Example."),
            Holding::Held {
                domain: "acme.example".into(),
                source: Source::Verified
            }
        );
        assert_eq!(holding(&grants, "team", "acme.example.evil.test"), Holding::Unheld);
        assert_eq!(holding(&grants, "other", "shop.acme.example"), Holding::Unheld);
        // A wildcard is a name under the domain
        assert!(matches!(
            holding(&grants, "team", "*.acme.example"),
            Holding::Held { .. }
        ));
    }

    #[test]
    fn the_narrower_domain_wins() {
        let grants = [
            Grant::new("parent", "acme.example", Source::Verified),
            Grant::new("shop", "shop.acme.example", Source::Verified),
        ];
        assert!(matches!(
            holding(&grants, "shop", "www.shop.acme.example"),
            Holding::Held { .. }
        ));
        assert_eq!(
            holding(&grants, "parent", "www.shop.acme.example"),
            Holding::Narrower {
                domain: "acme.example".into()
            }
        );
        // And the rest is still the parent's
        assert!(matches!(
            holding(&grants, "parent", "blog.acme.example"),
            Holding::Held { .. }
        ));
        assert_eq!(holding(&grants, "shop", "blog.acme.example"), Holding::Unheld);
    }

    #[test]
    fn two_namespaces_can_hold_the_same_domain() {
        let grants = [
            Grant::new("staging", "acme.example", Source::Verified),
            Grant::new("production", "acme.example", Source::Granted),
        ];
        assert!(matches!(
            holding(&grants, "staging", "a.acme.example"),
            Holding::Held { .. }
        ));
        assert!(matches!(
            holding(&grants, "production", "a.acme.example"),
            Holding::Held { .. }
        ));
    }

    #[test]
    fn a_dns_providers_excluded_part_isnt_held() {
        let mut grant = Grant::new("team", "acme.example", Source::Dns);
        grant.exclude = vec!["internal.acme.example".into()];
        let grants = [grant];
        assert!(matches!(
            holding(&grants, "team", "www.acme.example"),
            Holding::Held { .. }
        ));
        assert_eq!(holding(&grants, "team", "db.internal.acme.example"), Holding::Unheld);
    }

    #[test]
    fn enforcing_refuses_what_isnt_held_and_serves_the_rest() {
        let grants = [Grant::new("team", "acme.example", Source::Verified)];
        let decision = decide(
            Enforce,
            &grants,
            &[],
            "team",
            "shop",
            &names(&["shop.acme.example", "bank.example", "SHOP.acme.example"]),
        );
        assert_eq!(decision.served, ["shop.acme.example"]);
        assert_eq!(decision.refused.len(), 1);
        assert_eq!(
            decision.refusals(),
            "bank.example isn't under a domain this namespace holds"
        );
        assert!(decision.unheld.is_empty());
    }

    #[test]
    fn reporting_serves_everything_and_says_what_would_go() {
        let decision = decide(Report, &[], &[], "team", "shop", &names(&["shop.acme.example"]));
        assert_eq!(decision.served, ["shop.acme.example"]);
        assert!(decision.refused.is_empty());
        assert_eq!(
            decision.warnings(),
            "shop.acme.example isn't under a domain this namespace holds"
        );
    }

    #[test]
    fn off_checks_nothing() {
        let sets = [set("other", "theirs", &["shop.acme.example"], 1)];
        let decision = decide(Off, &[], &sets, "team", "shop", &names(&["shop.acme.example"]));
        assert_eq!(decision.served, ["shop.acme.example"]);
        assert!(decision.refused.is_empty() && decision.unheld.is_empty());
    }

    #[test]
    fn a_hostname_someone_else_serves_is_refused_without_saying_who() {
        let sets = [set("other", "theirs", &["shop.acme.example"], 1)];
        let decision = decide(Report, &[], &sets, "team", "shop", &names(&["Shop.acme.example"]));
        assert!(decision.served.is_empty());
        assert_eq!(
            decision.refusals(),
            "shop.acme.example is already served by an application in another namespace"
        );

        // In its own namespace there's no harm in naming it
        let sets = [set("team", "old", &["shop.acme.example"], 1)];
        let decision = decide(Report, &[], &sets, "team", "shop", &names(&["shop.acme.example"]));
        assert_eq!(
            decision.refusals(),
            "shop.acme.example is already served by old in this namespace"
        );
    }

    #[test]
    fn whoever_serves_it_already_keeps_it() {
        // An old application adding a name a newer one serves doesn't
        // get it for being old
        let sets = [
            set("team", "old", &["old.acme.example"], 1),
            set("other", "new", &["shop.acme.example"], 100),
        ];
        let decision = decide(
            Report,
            &[],
            &sets,
            "team",
            "old",
            &names(&["old.acme.example", "shop.acme.example"]),
        );
        assert_eq!(decision.served, ["old.acme.example"]);
        assert_eq!(decision.refused.len(), 1);
    }

    #[test]
    fn between_two_serving_it_the_older_keeps_it() {
        let sets = [
            set("a", "first", &["shop.acme.example"], 1),
            set("b", "second", &["shop.acme.example"], 2),
        ];
        let first = decide(Report, &[], &sets, "a", "first", &names(&["shop.acme.example"]));
        let second = decide(Report, &[], &sets, "b", "second", &names(&["shop.acme.example"]));
        assert_eq!(first.served, ["shop.acme.example"]);
        assert!(second.served.is_empty());

        // Made in the same second, both sides still agree on one
        let sets = [
            set("a", "first", &["shop.acme.example"], 5),
            set("b", "second", &["shop.acme.example"], 5),
        ];
        let first = decide(Report, &[], &sets, "a", "first", &names(&["shop.acme.example"]));
        let second = decide(Report, &[], &sets, "b", "second", &names(&["shop.acme.example"]));
        assert_eq!(first.served.len() + second.served.len(), 1);
    }

    #[test]
    fn the_clusters_own_listeners_are_never_given_up() {
        let mut platform = set("community-cloud", "meteorologist", &["cloud.acme.example"], 500);
        platform.application = false;
        // Even to a namespace that holds the domain and got there first
        let grants = [Grant::new("team", "acme.example", Source::Verified)];
        let sets = [platform, set("team", "shop", &["cloud.acme.example"], 1)];
        let decision = decide(Enforce, &grants, &sets, "team", "shop", &names(&["cloud.acme.example"]));
        assert!(decision.served.is_empty());
        assert_eq!(
            decision.refusals(),
            "cloud.acme.example is already served by something else on the cluster"
        );
    }

    #[test]
    fn enforcing_a_squatter_doesnt_keep_the_holder_out() {
        let grants = [Grant::new("owner", "acme.example", Source::Verified)];
        let sets = [set("squatter", "theirs", &["shop.acme.example"], 1)];
        let owner = decide(Enforce, &grants, &sets, "owner", "shop", &names(&["shop.acme.example"]));
        assert_eq!(owner.served, ["shop.acme.example"]);
        let squatter = decide(
            Enforce,
            &grants,
            &sets,
            "squatter",
            "theirs",
            &names(&["shop.acme.example"]),
        );
        assert!(squatter.served.is_empty());
        // Reported only, the one serving it stays
        let owner = decide(Report, &grants, &sets, "owner", "shop", &names(&["shop.acme.example"]));
        assert!(owner.served.is_empty());
    }

    #[test]
    fn a_wildcard_and_a_name_under_it_are_different_listeners() {
        let grants = [Grant::new("team", "acme.example", Source::Verified)];
        let sets = [set("team", "wild", &["*.acme.example"], 1)];
        let decision = decide(
            Enforce,
            &grants,
            &sets,
            "team",
            "shop",
            &names(&["shop.acme.example", "acme.example"]),
        );
        assert_eq!(decision.served, ["shop.acme.example", "acme.example"]);
    }
}
