//! @file
//! One set of limits shared by all of an organization's namespaces.
//!
//! Kubernetes only limits a namespace. Giving each a fixed share would
//! leave a quiet staging namespace holding room that production has run
//! out of, so instead each namespace's quota is the organization's
//! limit less what its other namespaces use: all that's left, to
//! whichever asks first. The quotas are worked out again whenever what
//! one uses changes.
//!
//! What that gives up is exactness in the moment. Between one
//! namespace taking the last of the room and the others' quotas coming
//! down, usually well under a second, the others can take it too. So an
//! organization trying to can get past its limit, at worst to the whole
//! of it once for each namespace: five asking at once for 3 CPUs each,
//! of 4, all got them when this was tried. So the API server also asks
//! Cirrus before each takes more (admission.rs), as the Hierarchical
//! Namespace Controller has it do. The quotas are still what's relied
//! on: they hold while Cirrus can't be asked, and refuse most of what's
//! over without it being. If the limits are passed all the same,
//! nothing running is stopped, nothing more is let in, and the
//! organization says so (WithinLimits).
//!
//! A smaller plan isn't put in force while more than it allows is in
//! use. Kubernetes wouldn't stop anything running, but the next pod to
//! be replaced, after a node restarts say, wouldn't come back.

use std::collections::BTreeMap;

use super::amounts::{self, Amount};
use super::{ContainerDefaults, Limits};

/// Amounts by what a ResourceQuota calls each.
pub type Amounts = BTreeMap<String, Amount>;

// CPU by what's reserved, since a limit on limits would have
// applications throttled to stay under it; memory by limits, since
// memory can't be taken back once used. As Meteorologist's quotas are
// (ui/meteorologist/src/lib/namespace/settings.ts).
pub const CPU: &str = "requests.cpu";
pub const MEMORY: &str = "limits.memory";
pub const STORAGE: &str = "requests.storage";
pub const NVIDIA_GPU: &str = "requests.nvidia.com/gpu";
pub const AMD_GPU: &str = "requests.amd.com/gpu";

// What a container gets when neither it nor the plan says: what
// Meteorologist starts a namespace with. Enough for a small process to
// start, and little enough that a pod nobody thought about doesn't
// take up much of a plan.
const CPU_REQUEST: &str = "100m";
const MEMORY_REQUEST: &str = "128Mi";
const MEMORY_LIMIT: &str = "512Mi";

/// An organization's limits: its own, then its plan's. The error is
/// what's wrong with them, as sentences.
pub fn limits(own: Option<&Limits>, plan: Option<&Limits>) -> Result<Amounts, Vec<String>> {
    let none = Limits::default();
    let (own, plan) = (own.unwrap_or(&none), plan.unwrap_or(&none));
    let mut found = Amounts::new();
    let mut problems = Vec::new();
    for (key, name, value) in [
        (CPU, "cpu", own.cpu.as_ref().or(plan.cpu.as_ref())),
        (MEMORY, "memory", own.memory.as_ref().or(plan.memory.as_ref())),
        (STORAGE, "storage", own.storage.as_ref().or(plan.storage.as_ref())),
    ] {
        let Some(value) = value else { continue };
        match amounts::parse(value) {
            Some(amount) => {
                found.insert(key.to_string(), amount);
            }
            None => problems.push(not_a_quantity(name, value)),
        }
    }
    // A cluster has few, and a quota is the only thing that says who
    // gets them, so they're given by saying so and never by omission
    for (key, cards) in [
        (NVIDIA_GPU, own.nvidia_gpu.or(plan.nvidia_gpu)),
        (AMD_GPU, own.amd_gpu.or(plan.amd_gpu)),
    ] {
        found.insert(key.to_string(), Amount::from(cards.unwrap_or(0)) * 1000);
    }
    if problems.is_empty() { Ok(found) } else { Err(problems) }
}

fn not_a_quantity(name: &str, value: &str) -> String {
    format!("{name} is \"{value}\", which isn't a Kubernetes quantity such as 500m, 2, 512Mi or 20Gi")
}

/// A plan's container defaults with the gaps filled. The error is
/// what's wrong with them, as sentences: the API server would refuse
/// the LimitRange, and say so less clearly.
pub fn container_defaults(given: Option<&ContainerDefaults>) -> Result<ContainerDefaults, Vec<String>> {
    let given = given.cloned().unwrap_or_default();
    let filled = ContainerDefaults {
        cpu_request: given.cpu_request.or_else(|| Some(CPU_REQUEST.to_string())),
        cpu_limit: given.cpu_limit,
        memory_request: given.memory_request.or_else(|| Some(MEMORY_REQUEST.to_string())),
        memory_limit: given.memory_limit.or_else(|| Some(MEMORY_LIMIT.to_string())),
    };
    let mut problems = Vec::new();
    for (name, request, limit) in [
        ("cpu", &filled.cpu_request, &filled.cpu_limit),
        ("memory", &filled.memory_request, &filled.memory_limit),
    ] {
        let mut read = |kind: &str, value: &Option<String>| {
            let value = value.as_ref()?;
            let amount = amounts::parse(value);
            if amount.is_none() {
                problems.push(not_a_quantity(&format!("a container's default {name} {kind}"), value));
            }
            amount
        };
        if let (Some(low), Some(high)) = (read("request", request), read("limit", limit))
            && low > high
        {
            problems.push(format!(
                "a container's default {name} request, {}, is more than its limit, {}",
                amounts::format(low),
                amounts::format(high)
            ));
        }
    }
    if problems.is_empty() { Ok(filled) } else { Err(problems) }
}

/// What every namespace uses, together.
pub fn total(used: &BTreeMap<String, Amounts>) -> Amounts {
    let mut all = Amounts::new();
    for amounts in used.values() {
        for (key, amount) in amounts {
            *all.entry(key.clone()).or_default() += amount;
        }
    }
    all
}

/// The limits to put in force, and why they aren't the ones asked for
/// if they aren't: lowering one below what's used keeps them all as
/// they were.
///
/// A limit on something that had none isn't held back, since a quota
/// only counts what it limits and there's no knowing what's used.
pub fn settle(asked: Amounts, in_force: Option<&Amounts>, used: &Amounts) -> (Amounts, Option<String>) {
    let Some(in_force) = in_force else {
        return (asked, None);
    };
    let below: Vec<String> = asked
        .iter()
        .filter_map(|(key, &limit)| {
            let uses = used.get(key).copied().unwrap_or(0);
            let lowered = in_force.get(key).is_some_and(|&now| limit < now);
            (lowered && limit < uses).then(|| {
                format!(
                    "{key} would be {} with {} used",
                    amounts::format(limit),
                    amounts::format(uses)
                )
            })
        })
        .collect();
    if below.is_empty() {
        (asked, None)
    } else {
        (
            in_force.clone(),
            Some(format!(
                "keeping the limits it had, since the new ones are below what's in use: {}",
                below.join(", ")
            )),
        )
    }
}

/// What to limit each namespace to: what the others leave.
pub fn shares(limits: &Amounts, used: &BTreeMap<String, Amounts>) -> BTreeMap<String, Amounts> {
    let all = total(used);
    used.iter()
        .map(|(namespace, own)| {
            let share = limits
                .iter()
                .map(|(key, &limit)| {
                    let others = all.get(key).copied().unwrap_or(0) - own.get(key).copied().unwrap_or(0);
                    (key.clone(), (limit - others).max(0))
                })
                .collect();
            (namespace.clone(), share)
        })
        .collect()
}

/// What's over its limit, as a sentence, if anything is.
pub fn exceeded(limits: &Amounts, used: &Amounts) -> Option<String> {
    let over: Vec<String> = limits
        .iter()
        .filter_map(|(key, &limit)| {
            let uses = used.get(key).copied().unwrap_or(0);
            (uses > limit).then(|| format!("{key} is {} of {}", amounts::format(uses), amounts::format(limit)))
        })
        .collect();
    (!over.is_empty()).then(|| {
        format!(
            "using more than its limits, so nothing more is let in: {}",
            over.join(", ")
        )
    })
}

/// Amounts as quantities, for a quota or a status.
pub fn quantities(amounts: &Amounts) -> BTreeMap<String, String> {
    amounts
        .iter()
        .map(|(key, &amount)| (key.clone(), amounts::format(amount)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn amounts_of(given: &[(&str, &str)]) -> Amounts {
        given
            .iter()
            .map(|(key, quantity)| (key.to_string(), amounts::parse(quantity).unwrap()))
            .collect()
    }

    fn used(given: &[(&str, &[(&str, &str)])]) -> BTreeMap<String, Amounts> {
        given
            .iter()
            .map(|(namespace, amounts)| (namespace.to_string(), amounts_of(amounts)))
            .collect()
    }

    #[test]
    fn its_own_limits_go_before_the_plans() {
        let plan = Limits {
            cpu: Some("4".into()),
            memory: Some("8Gi".into()),
            nvidia_gpu: Some(1),
            ..Default::default()
        };
        let own = Limits {
            cpu: Some("6".into()),
            ..Default::default()
        };
        let found = quantities(&limits(Some(&own), Some(&plan)).unwrap());
        assert_eq!(found[CPU], "6");
        assert_eq!(found[MEMORY], "8Gi");
        assert_eq!(found[NVIDIA_GPU], "1");
        // Nobody limited storage, and nobody gave it an AMD card
        assert!(!found.contains_key(STORAGE));
        assert_eq!(found[AMD_GPU], "0");
    }

    #[test]
    fn a_limit_that_can_not_be_read_is_said_and_not_skipped() {
        let wrong = Limits {
            memory: Some("8 gigs".into()),
            ..Default::default()
        };
        assert!(limits(Some(&wrong), None).unwrap_err()[0].contains("8 gigs"));
    }

    #[test]
    fn each_namespace_gets_what_the_others_leave() {
        let limits = amounts_of(&[(CPU, "4"), (MEMORY, "8Gi")]);
        let shares = shares(
            &limits,
            &used(&[
                ("acme", &[(CPU, "1500m"), (MEMORY, "2Gi")]),
                ("acme-staging", &[(CPU, "500m")]),
                ("acme-new", &[]),
            ]),
        );
        assert_eq!(quantities(&shares["acme"])[CPU], "3500m");
        assert_eq!(quantities(&shares["acme-staging"])[CPU], "2500m");
        assert_eq!(quantities(&shares["acme-new"])[CPU], "2");
        assert_eq!(quantities(&shares["acme"])[MEMORY], "8Gi");
        assert_eq!(quantities(&shares["acme-staging"])[MEMORY], "6Gi");
    }

    #[test]
    fn with_nothing_left_each_keeps_what_it_has_and_no_more() {
        let limits = amounts_of(&[(CPU, "4")]);
        let full = shares(&limits, &used(&[("a", &[(CPU, "3")]), ("b", &[(CPU, "1")])]));
        assert_eq!(quantities(&full["a"])[CPU], "3");
        assert_eq!(quantities(&full["b"])[CPU], "1");
        // Both took the last of it at once
        let over = shares(&limits, &used(&[("a", &[(CPU, "6")]), ("b", &[(CPU, "1")])]));
        assert_eq!(quantities(&over["a"])[CPU], "3");
        assert_eq!(quantities(&over["b"])[CPU], "0");
    }

    #[test]
    fn going_over_is_said() {
        let limits = amounts_of(&[(CPU, "4"), (MEMORY, "8Gi")]);
        assert!(exceeded(&limits, &amounts_of(&[(CPU, "4")])).is_none());
        let message = exceeded(&limits, &amounts_of(&[(CPU, "5"), (MEMORY, "1Gi")])).unwrap();
        assert!(message.contains("requests.cpu is 5 of 4") && !message.contains("memory"));
    }

    #[test]
    fn a_smaller_plan_waits_until_it_fits() {
        let now = amounts_of(&[(CPU, "8"), (MEMORY, "16Gi")]);
        let smaller = amounts_of(&[(CPU, "4"), (MEMORY, "8Gi")]);
        let (kept, why) = settle(smaller.clone(), Some(&now), &amounts_of(&[(CPU, "5")]));
        assert_eq!(kept, now);
        assert!(why.unwrap().contains("requests.cpu would be 4 with 5 used"));
        let (changed, why) = settle(smaller.clone(), Some(&now), &amounts_of(&[(CPU, "4")]));
        assert_eq!((changed, why), (smaller.clone(), None));
        // The first limits it's given always hold
        assert_eq!(
            settle(smaller.clone(), None, &amounts_of(&[(CPU, "5")])),
            (smaller, None)
        );
    }

    #[test]
    fn raising_a_limit_that_has_been_passed_is_not_held_back() {
        let now = amounts_of(&[(CPU, "4")]);
        let raised = amounts_of(&[(CPU, "5")]);
        let (changed, why) = settle(raised.clone(), Some(&now), &amounts_of(&[(CPU, "6")]));
        assert_eq!((changed, why), (raised, None));
    }

    #[test]
    fn a_container_always_gets_what_the_quota_asks_of_it() {
        let filled = container_defaults(None).unwrap();
        assert!(filled.cpu_request.is_some() && filled.memory_limit.is_some());
        let wrong = ContainerDefaults {
            memory_limit: Some("64Mi".into()),
            ..Default::default()
        };
        assert!(container_defaults(Some(&wrong)).unwrap_err()[0].contains("more than its limit"));
    }
}
