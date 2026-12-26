//! @file
//! Status conditions, kept the way Kubernetes expects them.
//!
//! A condition's lastTransitionTime is when its status last changed,
//! not when it was last written, so setting one has to look at what
//! was there before. Without that, every reconcile would make the
//! condition look brand new and `kubectl wait` would be no help.

use k8s_openapi::apimachinery::pkg::apis::meta::v1::{Condition, Time};
use k8s_openapi::jiff::Timestamp;

pub const READY: &str = "Ready";
pub const PROVISIONED: &str = "Provisioned";
pub const ROLLED_OUT: &str = "RolledOut";
pub const WEBHOOK: &str = "WebhookRegistered";
pub const RELEASE_CHECKED: &str = "ReleaseChecked";
// How its pods are doing, after the rollout as well as during it
pub const HEALTHY: &str = "Healthy";
/// Whether the image's technology.community-cloud.* labels could be
/// read and used (reconcile/labels.rs). Not part of Ready: a label it
/// doesn't know is worth saying, not worth stopping for.
pub const LABELS_READ: &str = "LabelsRead";
/// Whether its volumes are on the nodes their spec asks for: False
/// while one is being moved (reconcile/moves.rs), or a move failed.
/// Only set once a volume asks for a node.
pub const VOLUMES_PLACED: &str = "VolumesPlaced";
/// Whether every hostname it asks for is one it's given
/// (domains/ownership.rs). False when one is refused, and then it
/// isn't Ready either: it's running, but not where it was asked to be.
/// True with a reason other than "Accepted" when one is served but not
/// held, which a cluster enforcing that would refuse.
pub const HOSTNAMES: &str = "HostnamesAccepted";
/// Where an application that waits for promotion stands
/// (`spec.release`): True with what's waiting in the message, False
/// when what was promoted can't be run. Not part of Ready, since it
/// goes on running what it had. Not set for one that takes new images
/// as they come.
pub const PROMOTED: &str = "Promoted";
/// Whether an application that's an environment is kept apart from
/// the rest of its namespace on the network
/// (reconcile/separation.rs). Not part of Ready: it runs either way,
/// as every application did before there were environments. Only set
/// for one that is an environment.
pub const SEPARATED: &str = "Separated";
/// Whether people sign in before an environment's hostnames answer
/// (reconcile/gate.rs). False, with the reason, for one made public,
/// and for one that's meant to be behind the sign-in and can't be,
/// which then has no route at all. Not part of Ready. Only set for an
/// environment.
pub const SIGN_IN: &str = "SignInRequired";
/// A ServiceOffering's: whether its CiliumNetworkPolicy is in force,
/// so `shareWith` is kept by the network and not only by who's given
/// the address (offerings/policy.rs). Not part of Ready: an offering
/// without one still works, as it did before.
pub const NETWORK_POLICY: &str = "NetworkPolicy";

/// An Organization's (organizations/controller.rs): whether every
/// namespace it asks for is there and its own.
pub const NAMESPACES_READY: &str = "NamespacesReady";
/// Whether the limits in force are the ones it asks for. False while
/// they'd be below what it uses, and then it keeps the ones it had.
pub const LIMITS_APPLIED: &str = "LimitsApplied";
/// Whether its people are let in to its namespaces.
pub const ACCESS_BOUND: &str = "AccessBound";
/// Whether its groups in Authentik hold its people
/// (organizations/people.rs). Someone who hasn't taken up an invitation
/// doesn't make it False: that's theirs to do. Not set while nobody is
/// listed and Cirrus has no account in Authentik.
pub const PEOPLE_READY: &str = "PeopleReady";
/// Whether its owners have somewhere to keep agents, and every agent
/// there is let in to its namespaces and no others
/// (organizations/agents.rs). What's wrong with one agent is said on
/// that agent, and doesn't make this False.
pub const AGENTS_READY: &str = "AgentsReady";
/// Whether it uses no more than its limits. Not part of Ready: it's
/// about what its people run, and nothing Cirrus is behind with.
pub const WITHIN_LIMITS: &str = "WithinLimits";

/// Set a condition in `conditions`, keeping its transition time when
/// its status hasn't changed.
pub fn set(
    conditions: &mut Vec<Condition>,
    kind: &str,
    ok: bool,
    reason: &str,
    message: impl Into<String>,
    generation: Option<i64>,
) {
    let status = if ok { "True" } else { "False" }.to_string();
    let previous = conditions.iter().position(|c| c.type_ == kind);
    let transition = match previous {
        Some(index) if conditions[index].status == status => conditions[index].last_transition_time.clone(),
        _ => Time(Timestamp::now()),
    };
    let condition = Condition {
        type_: kind.to_string(),
        status,
        reason: reason.to_string(),
        message: message.into(),
        observed_generation: generation,
        last_transition_time: transition,
    };
    match previous {
        Some(index) => conditions[index] = condition,
        None => conditions.push(condition),
    }
}

/// Take a condition away, when there's no longer anything to say.
pub fn remove(conditions: &mut Vec<Condition>, kind: &str) {
    conditions.retain(|condition| condition.type_ != kind);
}

pub fn is_true(conditions: &[Condition], kind: &str) -> bool {
    conditions.iter().any(|c| c.type_ == kind && c.status == "True")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_transition_time_while_unchanged() {
        let mut conditions = Vec::new();
        set(&mut conditions, READY, false, "Waiting", "first", Some(1));
        let first = conditions[0].last_transition_time.clone();
        set(&mut conditions, READY, false, "Waiting", "second", Some(2));
        assert_eq!(conditions.len(), 1);
        assert_eq!(conditions[0].last_transition_time, first);
        assert_eq!(conditions[0].message, "second");
        set(&mut conditions, READY, true, "Done", "", Some(2));
        assert!(is_true(&conditions, READY));
    }
}
