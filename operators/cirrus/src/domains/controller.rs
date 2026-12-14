//! @file
//! The Domain controller: looking for each domain's proof, and saying
//! whether its namespace holds it.
//!
//! A Domain starts unverified, with the record to publish written in
//! its status. Once the record is seen the domain is the namespace's,
//! and it's looked for again from time to time, since a domain can
//! change hands and its old owner's applications shouldn't keep it.
//!
//! Taking a domain away is done slowly on purpose. A record that has
//! gone might be a mistake in someone's DNS, a provider having a bad
//! day, or a migration half done, and the cost of being wrong is every
//! application on the domain going dark. So a missing record starts a
//! grace period, said plainly in the status, and only the DNS
//! answering "it isn't there" counts toward it: a resolver that can't
//! be reached is no evidence, and changes nothing.
//!
//! What a pass decides is `next`, a function of the status before, the
//! answer and the time, so the rules are tested without a cluster or a
//! resolver. The rest is fetching and writing.
//!
//! Writing the status wakes this controller again, and each pass
//! writes when it last looked. A pass that finds it looked a moment
//! ago therefore does nothing, which is also what stops a person
//! asking for a check from turning into a flood of lookups.

use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use k8s_openapi::api::core::v1::Namespace;
use k8s_openapi::jiff::{SignedDuration, Timestamp};
use kube::api::{Api, ListParams, Patch, PatchParams};
use kube::runtime::controller::{Action, Controller};
use kube::runtime::watcher;
use kube::{Client, ResourceExt};
use serde_json::json;

use super::lookup::{Proof, Resolver, proof};
use super::ownership::{Grant, Listening, Source};
use super::{DOMAINS_ANNOTATION, Domain, DomainStatus, annotated, normalise, problem, record_name, record_value};
use crate::conditions;
use crate::dns::DnsProvider;
use crate::error::{Error, Result};
use crate::resources::{LISTENER_SET, is_not_found};
use crate::settings::Settings;

/// The condition saying whether the namespace holds the domain.
pub const VERIFIED: &str = "Verified";

// How long a verified domain stays its namespace's after its record
// was last seen. Long enough to outlast a weekend and a DNS migration
// done badly; short enough that a domain sold on isn't served by its
// old owner for long.
pub const GRACE: SignedDuration = SignedDuration::from_hours(7 * 24);

// A domain just added is one someone is watching, record freshly made,
// so it's looked for often at first
const EAGER_FOR: SignedDuration = SignedDuration::from_mins(15);
const EAGER_REQUEUE: Duration = Duration::from_secs(20);

// After that, one nobody has proved isn't worth asking about often
const PENDING_REQUEUE: Duration = Duration::from_secs(5 * 60);

// A verified domain's record rarely changes
const VERIFIED_REQUEUE: Duration = Duration::from_secs(6 * 60 * 60);

// While a verified domain's record is missing, so its coming back is
// noticed well inside the grace period
const MISSING_REQUEUE: Duration = Duration::from_secs(10 * 60);

// When the DNS couldn't be asked
const FAILED_REQUEUE: Duration = Duration::from_secs(2 * 60);

// The least time between two lookups for one Domain: what a pass woken
// by its own status write waits out
const MIN_INTERVAL: SignedDuration = SignedDuration::from_secs(15);

pub struct Context {
    pub client: Client,
    pub settings: Settings,
    pub resolver: Resolver,
}

pub async fn run(client: Client, settings: Settings) {
    let resolver = match Resolver::new(&settings.dns_resolvers) {
        Ok(resolver) => resolver,
        Err(error) => {
            // Without one nothing can be verified, but what's already
            // granted still holds, so the rest of Cirrus carries on
            tracing::error!(%error, "no DNS resolver: Domains won't be verified");
            return futures::future::pending().await;
        }
    };
    let domains = Api::<Domain>::all(client.clone());
    let context = Arc::new(Context {
        client,
        settings,
        resolver,
    });
    Controller::new(domains, watcher::Config::default())
        .shutdown_on_signal()
        .run(reconcile, error_policy, context)
        .for_each(|result| async move {
            if let Err(error) = result {
                tracing::warn!(%error, "Domain reconcile failed");
            }
        })
        .await;
}

fn error_policy(_domain: Arc<Domain>, error: &Error, _ctx: Arc<Context>) -> Action {
    // The Domain kind not being installed is a cluster whose installer
    // is older than its Cirrus, and asking again soon won't change it
    tracing::warn!(%error, "will retry");
    Action::requeue(Duration::from_secs(60))
}

/// What a pass makes of a Domain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Next {
    pub verified: bool,
    pub verified_at: Option<String>,
    pub last_seen: Option<String>,
    pub reason: &'static str,
    pub message: String,
    pub requeue: Duration,
}

fn parse(time: Option<&String>) -> Option<Timestamp> {
    time.and_then(|time| time.parse().ok())
}

/// What a Domain becomes, from what it was, what the DNS said, and the
/// time. `created` is when it was made, for how keenly to look.
pub fn next(
    previous: &DomainStatus,
    domain: &str,
    record: &str,
    value: &str,
    found: &Proof,
    created: Option<Timestamp>,
    now: Timestamp,
) -> Next {
    // Proof is of one domain: a spec changed to another starts again
    let same = previous.verified_domain.as_deref() == Some(domain);
    let was_verified = previous.verified && same;
    let verified_at = previous.verified_at.clone().filter(|_| was_verified);
    let last_seen = previous.last_seen.clone().filter(|_| was_verified);
    let how = format!("add a TXT record named {record} with the value {value}");
    let pending_requeue = match created {
        Some(created) if now.duration_since(created) < EAGER_FOR => EAGER_REQUEUE,
        _ => PENDING_REQUEUE,
    };

    match found {
        Proof::Found => Next {
            verified: true,
            verified_at: verified_at.or_else(|| Some(now.to_string())),
            last_seen: Some(now.to_string()),
            reason: "Verified",
            message: String::new(),
            requeue: VERIFIED_REQUEUE,
        },
        Proof::Missing { other } => {
            let until = parse(last_seen.as_ref()).map(|seen| seen + GRACE);
            match until {
                Some(until) if was_verified && now < until => Next {
                    verified: true,
                    verified_at,
                    last_seen,
                    reason: "RecordMissing",
                    message: format!(
                        "The TXT record that proved {domain} has gone. The domain stays this namespace's until {}; to keep it, {how}.",
                        until.strftime("%Y-%m-%d %H:%M UTC")
                    ),
                    requeue: MISSING_REQUEUE,
                },
                _ => Next {
                    verified: false,
                    verified_at: None,
                    last_seen: None,
                    reason: if was_verified { "Lapsed" } else { "Pending" },
                    message: if *other {
                        format!(
                            "{record} has a verification value, but not this namespace's: another namespace's, or an old one. To prove {domain} is this namespace's, {how}. Records can be kept side by side."
                        )
                    } else if was_verified {
                        format!(
                            "The TXT record that proved {domain} has been gone too long, and the domain is no longer this namespace's. To prove it again, {how}."
                        )
                    } else {
                        format!("To prove {domain} is this namespace's, {how}.")
                    },
                    requeue: pending_requeue,
                },
            }
        }
        // No evidence either way: whatever it was, it stays
        Proof::Unknown(why) => Next {
            verified: was_verified,
            verified_at,
            last_seen,
            reason: "LookupFailed",
            message: format!("The DNS couldn't be asked for {record}: {why}"),
            requeue: FAILED_REQUEUE,
        },
    }
}

async fn reconcile(domain: Arc<Domain>, ctx: Arc<Context>) -> Result<Action> {
    let name = domain.name_any();
    let Some(namespace) = domain.namespace() else {
        return Ok(Action::await_change());
    };
    let generation = domain.metadata.generation;
    let previous = domain.status.clone().unwrap_or_default();
    let mut conditions = previous.conditions.clone();
    let api = Api::<Domain>::namespaced(ctx.client.clone(), &namespace);
    let now = Timestamp::now();

    if let Some(why) = problem(&domain.spec.domain) {
        conditions::set(&mut conditions, VERIFIED, false, "Invalid", why, generation);
        api.patch_status(
            &name,
            &PatchParams::default(),
            &Patch::Merge(json!({ "status": {
                "observedGeneration": generation,
                "verified": false,
                "verifiedDomain": null,
                "verifiedAt": null,
                "lastSeen": null,
                "record": null,
                "value": null,
                "conditions": conditions,
            }})),
        )
        .await?;
        return Ok(Action::await_change());
    }

    let wanted = normalise(&domain.spec.domain);
    // Looked at a moment ago, which is this pass's own write waking it
    if previous.observed_generation == generation
        && let Some(checked) = parse(previous.last_checked.as_ref())
        && now.duration_since(checked) < MIN_INTERVAL
    {
        let wait = MIN_INTERVAL - now.duration_since(checked);
        return Ok(Action::requeue(Duration::try_from(wait).unwrap_or(EAGER_REQUEUE)));
    }

    let uid = Api::<Namespace>::all(ctx.client.clone())
        .get(&namespace)
        .await?
        .metadata
        .uid
        .unwrap_or_default();
    let record = record_name(&wanted);
    let value = record_value(&uid, &wanted);
    let answer = ctx.resolver.txt(&record).await;
    let created = domain.metadata.creation_timestamp.as_ref().map(|time| time.0);
    let decided = next(
        &previous,
        &wanted,
        &record,
        &value,
        &proof(&answer, &value),
        created,
        now,
    );
    if decided.verified != (previous.verified && previous.verified_domain.as_deref() == Some(wanted.as_str())) {
        tracing::info!(%namespace, domain = %wanted, verified = decided.verified, reason = decided.reason, "domain changed hands");
    }
    conditions::set(
        &mut conditions,
        VERIFIED,
        decided.verified,
        decided.reason,
        decided.message.clone(),
        generation,
    );
    api.patch_status(
        &name,
        &PatchParams::default(),
        &Patch::Merge(json!({ "status": {
            "observedGeneration": generation,
            "record": record,
            "value": value,
            "verified": decided.verified,
            // Null takes each away in a merge patch
            "verifiedDomain": decided.verified.then_some(&wanted),
            "verifiedAt": decided.verified_at,
            "lastSeen": decided.last_seen,
            "lastChecked": now.to_string(),
            "conditions": conditions,
        }})),
    )
    .await?;
    Ok(Action::requeue(decided.requeue))
}

/// Every grant on the cluster: who holds which domain, by all three
/// routes. A kind that isn't installed grants nothing.
pub async fn grants(client: &Client) -> Result<Vec<Grant>> {
    let mut grants = Vec::new();
    let optional = |error: kube::Error| {
        if is_not_found(&error) {
            Ok(())
        } else {
            Err(Error::from(error))
        }
    };

    match Api::<Domain>::all(client.clone()).list(&ListParams::default()).await {
        Ok(domains) => {
            for domain in domains.items {
                let Some(namespace) = domain.namespace() else { continue };
                let wanted = normalise(&domain.spec.domain);
                let status = domain.status.unwrap_or_default();
                if status.verified && status.verified_domain.as_deref() == Some(wanted.as_str()) {
                    grants.push(Grant::new(&namespace, &wanted, Source::Verified));
                }
            }
        }
        Err(error) => optional(error)?,
    }

    for namespace in Api::<Namespace>::all(client.clone())
        .list(&ListParams::default())
        .await?
        .items
    {
        let name = namespace.name_any();
        for domain in annotated(namespace.annotations().get(DOMAINS_ANNOTATION)) {
            grants.push(Grant::new(&name, &domain, Source::Granted));
        }
    }

    match Api::<DnsProvider>::all(client.clone())
        .list(&ListParams::default())
        .await
    {
        Ok(providers) => {
            for provider in providers.items {
                let exclude: Vec<String> = provider.spec.exclude_domains.iter().map(|d| normalise(d)).collect();
                for namespace in &provider.spec.namespaces {
                    for domain in &provider.spec.domains {
                        let mut grant = Grant::new(namespace, domain, Source::Dns);
                        if grant.domain.is_empty() {
                            continue;
                        }
                        grant.exclude = exclude.clone();
                        grants.push(grant);
                    }
                }
            }
        }
        Err(error) => optional(error)?,
    }
    Ok(grants)
}

/// Every ListenerSet on the cluster and the hostnames it serves.
pub async fn listening(client: &Client) -> Result<Vec<Listening>> {
    let sets = match LISTENER_SET.all(client).list(&ListParams::default()).await {
        Ok(sets) => sets.items,
        Err(error) if is_not_found(&error) => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    Ok(sets
        .into_iter()
        .map(|set| Listening {
            namespace: set.namespace().unwrap_or_default(),
            name: set.name_any(),
            hostnames: set.data["spec"]["listeners"]
                .as_array()
                .map(|listeners| {
                    listeners
                        .iter()
                        .filter_map(|listener| listener["hostname"].as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            created: set.metadata.creation_timestamp.as_ref().map(|time| time.0),
            application: set
                .metadata
                .owner_references
                .as_ref()
                .is_some_and(|owners| owners.iter().any(|owner| owner.kind == "WebApplication")),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOMAIN: &str = "acme.example";
    const RECORD: &str = "_community-cloud.acme.example";
    const VALUE: &str = "community-cloud-verification=abc";

    fn at(second: i64) -> Timestamp {
        Timestamp::from_second(second).unwrap()
    }

    fn step(previous: &DomainStatus, found: Proof, now: i64) -> Next {
        next(previous, DOMAIN, RECORD, VALUE, &found, Some(at(0)), at(now))
    }

    fn verified(seen: i64) -> DomainStatus {
        DomainStatus {
            verified: true,
            verified_domain: Some(DOMAIN.into()),
            verified_at: Some(at(100).to_string()),
            last_seen: Some(at(seen).to_string()),
            ..DomainStatus::default()
        }
    }

    const DAY: i64 = 24 * 60 * 60;

    #[test]
    fn a_new_domain_waits_for_its_record_and_says_what_to_add() {
        let decided = step(&DomainStatus::default(), Proof::Missing { other: false }, 60);
        assert!(!decided.verified);
        assert_eq!(decided.reason, "Pending");
        assert!(decided.message.contains(RECORD) && decided.message.contains(VALUE));
        // Looked for often while someone's likely watching, then less
        assert_eq!(decided.requeue, EAGER_REQUEUE);
        let later = step(&DomainStatus::default(), Proof::Missing { other: false }, 3600);
        assert_eq!(later.requeue, PENDING_REQUEUE);
    }

    #[test]
    fn the_record_makes_it_the_namespaces() {
        let decided = step(&DomainStatus::default(), Proof::Found, 500);
        assert!(decided.verified);
        assert_eq!(decided.verified_at, Some(at(500).to_string()));
        assert_eq!(decided.last_seen, Some(at(500).to_string()));
        // Seen again, when it was first verified is kept
        let again = step(&verified(500), Proof::Found, 900);
        assert_eq!(again.verified_at, Some(at(100).to_string()));
        assert_eq!(again.last_seen, Some(at(900).to_string()));
    }

    #[test]
    fn a_record_that_goes_starts_a_grace_period_and_then_the_domain_lapses() {
        let within = step(&verified(1000), Proof::Missing { other: false }, 1000 + 6 * DAY);
        assert!(within.verified);
        assert_eq!(within.reason, "RecordMissing");
        // Seven days on from when it was last seen, to the minute
        assert!(
            within
                .message
                .contains("stays this namespace's until 1970-01-08 00:16 UTC"),
            "{}",
            within.message
        );
        // When it was last seen isn't moved by not seeing it
        assert_eq!(within.last_seen, Some(at(1000).to_string()));

        let after = step(&verified(1000), Proof::Missing { other: false }, 1000 + 8 * DAY);
        assert!(!after.verified);
        assert_eq!(after.reason, "Lapsed");
        assert_eq!(after.verified_at, None);
    }

    #[test]
    fn the_record_coming_back_ends_the_grace_period() {
        let back = step(&verified(1000), Proof::Found, 1000 + 6 * DAY);
        assert!(back.verified);
        assert_eq!(back.reason, "Verified");
        assert_eq!(back.last_seen, Some(at(1000 + 6 * DAY).to_string()));
    }

    #[test]
    fn a_resolver_that_cant_be_asked_changes_nothing() {
        // However long it goes on: it's no evidence the record went
        let held = step(&verified(1000), Proof::Unknown("timed out".into()), 1000 + 30 * DAY);
        assert!(held.verified);
        assert_eq!(held.reason, "LookupFailed");
        assert_eq!(held.last_seen, Some(at(1000).to_string()));
        let never = step(&DomainStatus::default(), Proof::Unknown("timed out".into()), 60);
        assert!(!never.verified);
    }

    #[test]
    fn someone_elses_value_is_said_to_be_there() {
        let decided = step(&DomainStatus::default(), Proof::Missing { other: true }, 60);
        assert!(!decided.verified);
        assert!(decided.message.contains("not this namespace's"));
    }

    #[test]
    fn proof_of_one_domain_isnt_proof_of_another() {
        // The spec was changed from a verified domain to this one
        let mut previous = verified(1000);
        previous.verified_domain = Some("other.example".into());
        let decided = step(&previous, Proof::Missing { other: false }, 1060);
        assert!(!decided.verified);
        assert_eq!(decided.reason, "Pending");
        let unknown = step(&previous, Proof::Unknown("timed out".into()), 1060);
        assert!(!unknown.verified);
    }
}
