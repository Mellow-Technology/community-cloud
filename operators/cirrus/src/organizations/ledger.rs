//! @file
//! What each organization uses, kept in memory, so a namespace asking
//! for more can be answered without asking anyone.
//!
//! The quotas in pool.rs are right once they've caught up, and for a
//! moment after one namespace takes something the others' still offer
//! it too. The API server asks Cirrus before it writes what a namespace
//! uses (admission.rs), and this is what Cirrus answers from: one
//! request at a time for each organization, each counted before the
//! next is looked at. Nothing here waits for anything, since whoever is
//! starting a pod waits for the answer.
//!
//! What a namespace uses is known two ways. The quotas say what was
//! written, a moment late; an answer of yes says what's about to be,
//! and might yet not be, if the write is refused for another reason.
//! So a yes is held only until the quotas show it, or for long enough
//! that they would have. Until then the larger of the two counts.
//!
//! It starts empty, and an organization it hasn't been told about is
//! let through: the quotas still stand, as they do when Cirrus isn't
//! there to ask.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use super::amounts;
use super::pool::Amounts;

// How long a yes counts before the quotas show it. Writing a quota
// takes milliseconds and hearing of it about as long, even with the
// servers on different continents; past this the write didn't happen,
// and holding on to it would refuse room that's there.
const HELD: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct Ledger {
    organizations: Mutex<HashMap<String, Entry>>,
}

#[derive(Default)]
struct Entry {
    limits: Amounts,
    namespaces: BTreeMap<String, Use>,
}

#[derive(Default)]
struct Use {
    written: Amounts,
    promised: Option<(Amounts, Instant)>,
}

/// Whether every amount in `these` is covered by `those`.
fn covered(these: &Amounts, those: &Amounts) -> bool {
    these
        .iter()
        .all(|(key, amount)| those.get(key).is_some_and(|other| other >= amount))
}

impl Use {
    fn write(&mut self, written: Amounts, now: Instant) {
        self.written = written;
        let done = |(promised, at): &(Amounts, Instant)| {
            covered(promised, &self.written) || now.saturating_duration_since(*at) >= HELD
        };
        if self.promised.as_ref().is_some_and(done) {
            self.promised = None;
        }
    }

    fn amount(&self, key: &str, now: Instant) -> amounts::Amount {
        let promised = self
            .promised
            .as_ref()
            .filter(|(_, at)| now.saturating_duration_since(*at) < HELD)
            .and_then(|(amounts, _)| amounts.get(key));
        let written = self.written.get(key);
        promised.max(written).copied().unwrap_or(0)
    }
}

impl Ledger {
    // A panic elsewhere while it was held leaves figures that are at
    // worst a moment old, which the next reconcile puts right
    fn entries(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        self.organizations.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What the quotas say an organization's namespaces use, and what
    /// it may.
    pub fn record(&self, organization: &str, limits: &Amounts, used: &BTreeMap<String, Amounts>, now: Instant) {
        let mut entries = self.entries();
        let entry = entries.entry(organization.to_string()).or_default();
        entry.limits = limits.clone();
        entry.namespaces.retain(|namespace, _| used.contains_key(namespace));
        for (namespace, written) in used {
            entry
                .namespaces
                .entry(namespace.clone())
                .or_default()
                .write(written.clone(), now);
        }
    }

    /// Forget an organization that's gone.
    pub fn forget(&self, organization: &str) {
        self.entries().remove(organization);
    }

    /// Whether a namespace may go from using `before` to `after`, as a
    /// sentence saying why not. A yes is counted from here on when it's
    /// `kept`, which one for a dry run isn't.
    pub fn ask(
        &self,
        organization: &str,
        namespace: &str,
        before: Amounts,
        after: Amounts,
        kept: bool,
        now: Instant,
    ) -> Result<(), String> {
        let mut entries = self.entries();
        let Some(entry) = entries.get_mut(organization) else {
            return Ok(());
        };
        for (key, &limit) in &entry.limits {
            let wants = after.get(key).copied().unwrap_or(0);
            // Giving some back is always fine, over the limit or not
            if wants <= before.get(key).copied().unwrap_or(0) {
                continue;
            }
            let others: amounts::Amount = entry
                .namespaces
                .iter()
                .filter(|(other, _)| other.as_str() != namespace)
                .map(|(_, uses)| uses.amount(key, now))
                .sum();
            if others + wants > limit {
                return Err(format!(
                    "the organization {organization} is limited to {key}={} over all its namespaces: {namespace} would use {}, and the others use {}",
                    amounts::format(limit),
                    amounts::format(wants),
                    amounts::format(others)
                ));
            }
        }
        if kept {
            let uses = entry.namespaces.entry(namespace.to_string()).or_default();
            // What's being replaced is the latest there is
            uses.write(before, now);
            uses.promised = Some((after, now));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::pool::CPU;
    use super::*;

    fn cpus(amount: i128) -> Amounts {
        Amounts::from([(CPU.to_string(), amount * 1000)])
    }

    fn ledger(now: Instant) -> Ledger {
        let ledger = Ledger::default();
        let used = ["a", "b", "c"].map(|name| (name.to_string(), cpus(0)));
        ledger.record("acme", &cpus(4), &BTreeMap::from(used), now);
        ledger
    }

    #[test]
    fn the_last_of_the_room_goes_to_one_of_them() {
        let now = Instant::now();
        let ledger = ledger(now);
        let ask = |namespace| ledger.ask("acme", namespace, cpus(0), cpus(3), true, now);
        assert!(ask("a").is_ok());
        let why = ask("b").unwrap_err();
        assert!(why.contains("requests.cpu=4") && why.contains("b would use 3") && why.contains("others use 3"));
        assert!(ask("c").is_err());
        assert!(ledger.ask("acme", "c", cpus(0), cpus(1), true, now).is_ok());
    }

    #[test]
    fn at_once_from_many_threads_is_one_at_a_time() {
        let now = Instant::now();
        let ledger = ledger(now);
        let allowed: usize = std::thread::scope(|scope| {
            let asks: Vec<_> = (0..40)
                .map(|index| {
                    let ledger = &ledger;
                    scope.spawn(move || {
                        ledger
                            .ask("acme", &format!("n{index}"), cpus(0), cpus(1), true, now)
                            .is_ok()
                    })
                })
                .collect();
            asks.into_iter()
                .filter_map(|ask| ask.join().ok())
                .filter(|ok| *ok)
                .count()
        });
        assert_eq!(allowed, 4);
    }

    #[test]
    fn a_yes_outlives_news_from_before_it() {
        let now = Instant::now();
        let ledger = ledger(now);
        ledger.ask("acme", "a", cpus(0), cpus(3), true, now).unwrap();
        // The quotas were read before a's was written
        let stale = BTreeMap::from([("a".to_string(), cpus(0)), ("b".to_string(), cpus(0))]);
        ledger.record("acme", &cpus(4), &stale, now);
        assert!(ledger.ask("acme", "b", cpus(0), cpus(3), true, now).is_err());
        // And isn't held once they've had time to show it and haven't
        let later = now + HELD;
        assert!(ledger.ask("acme", "b", cpus(0), cpus(3), true, later).is_ok());
    }

    #[test]
    fn room_given_back_is_there_at_once() {
        let now = Instant::now();
        let ledger = ledger(now);
        ledger.ask("acme", "a", cpus(0), cpus(3), true, now).unwrap();
        let used = |a, b| BTreeMap::from([("a".to_string(), cpus(a)), ("b".to_string(), cpus(b))]);
        ledger.record("acme", &cpus(4), &used(3, 0), now);
        ledger.record("acme", &cpus(4), &used(0, 0), now);
        assert!(ledger.ask("acme", "b", cpus(0), cpus(4), true, now).is_ok());
    }

    #[test]
    fn using_less_is_never_refused() {
        let now = Instant::now();
        let ledger = ledger(now);
        let over = BTreeMap::from([("a".to_string(), cpus(6)), ("b".to_string(), cpus(5))]);
        ledger.record("acme", &cpus(4), &over, now);
        assert!(ledger.ask("acme", "a", cpus(6), cpus(5), true, now).is_ok());
        assert!(ledger.ask("acme", "a", cpus(6), cpus(7), true, now).is_err());
    }

    #[test]
    fn a_dry_run_takes_no_room_and_a_stranger_is_let_through() {
        let now = Instant::now();
        let ledger = ledger(now);
        ledger.ask("acme", "a", cpus(0), cpus(4), false, now).unwrap();
        assert!(ledger.ask("acme", "b", cpus(0), cpus(4), true, now).is_ok());
        assert!(ledger.ask("beta", "x", cpus(0), cpus(99), true, now).is_ok());
        ledger.forget("acme");
        assert!(ledger.ask("acme", "a", cpus(0), cpus(99), true, now).is_ok());
    }
}
