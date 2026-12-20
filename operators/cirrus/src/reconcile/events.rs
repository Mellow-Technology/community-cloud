//! @file
//! What happened to an application, as Kubernetes Events on it.
//!
//! Conditions say where an application stands now, and each holds only
//! its latest state: once a rollout finishes, nothing says it was ever
//! migrating, or which image it replaced. An Event is written whenever
//! a condition changes, so `kubectl describe` and Meteorologist can
//! show what happened and when: the migration that started, the
//! rollout that followed, the pods that began crash looping an hour
//! later.
//!
//! They're worked out from the conditions rather than recorded at each
//! step of the reconcile. The conditions already say everything worth
//! telling a person, in words written for them, and a pass that finds
//! nothing changed has nothing to add. So an Event's reason is the
//! condition's reason, its action is the condition's type, and its
//! note is the condition's message.
//!
//! They're written directly rather than through kube's `Recorder`.
//! That folds Events with the same reason into one for six minutes
//! and keeps the first one's note, which would report two rollouts in
//! a row as one rollout of the first image. Since one is only written
//! on a change, there's little to fold.
//!
//! An Event is a record, not state: one that can't be written is
//! logged and forgotten, and never holds up a reconcile. The API
//! server keeps them for as long as its `--event-ttl` says, which is
//! an hour unless the cluster sets it (the installer sets a day).

use k8s_openapi::api::events::v1::Event;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::{Condition, MicroTime, ObjectMeta};
use k8s_openapi::jiff::Timestamp;
use kube::api::{Api, PostParams};
use kube::{Resource, ResourceExt};

use super::Context;
use crate::conditions::{PROMOTED, PROVISIONED, READY, ROLLED_OUT, VOLUMES_PLACED};
use crate::crd::WebApplication;

// Who the Events say they're from, as `kubectl describe` shows it
const REPORTER: &str = "cirrus";

// The API server refuses a note longer than 1 kB
const NOTE_LIMIT: usize = 1000;

// Conditions that only repeat what others say. Ready is true when
// Provisioned and RolledOut are, and each of those has its own Event.
const DERIVED: [&str; 1] = [READY];

// Reasons that say nothing happened yet: the application is waiting
// on something another condition reports, or has nothing to report.
const QUIET: [&str; 4] = ["WaitingForDependencies", "NotDeployed", "PodsStarting", "Off"];

// Reasons of a condition that's false because something is under way
// or was chosen, not because it went wrong
const CALM: [&str; 6] = [
    "Migrating",
    "Progressing",
    "Waiting",
    "Pending",
    "Public",
    "NoHostnames",
];

// Conditions whose message says which image, release or volume, so a
// new message is news even when the reason is the same: a second image
// arriving mid-rollout, another release waiting to be promoted
const TOLD_BY_MESSAGE: [&str; 4] = [ROLLED_OUT, PROMOTED, PROVISIONED, VOLUMES_PLACED];

/// Something that happened, before it's an Event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub warning: bool,
    /// The condition it's about, such as `RolledOut`.
    pub action: String,
    /// The condition's reason, such as `MigrationFailed`.
    pub reason: String,
    pub note: String,
}

/// What changed between two passes, as the Events to write.
///
/// A condition counts as changed when its status or reason did, or
/// its message for the ones in `TOLD_BY_MESSAGE`. A finished rollout
/// also counts when the image running is a different one, which a
/// rollout quick enough to finish within one pass would otherwise
/// hide. A condition that's gone says nothing: it was taken away
/// because there was no longer anything to say.
///
/// @param before
/// @param after
/// @param was_running
/// @param running
/// @returns
pub fn changes(
    before: &[Condition],
    after: &[Condition],
    was_running: Option<&str>,
    running: Option<&str>,
) -> Vec<Notice> {
    let mut notices = Vec::new();
    for condition in after {
        let kind = condition.type_.as_str();
        let reason = condition.reason.as_str();
        if DERIVED.contains(&kind) || QUIET.contains(&reason) {
            continue;
        }
        let ok = condition.status == "True";
        let finished_rollout = kind == ROLLED_OUT && ok;
        let earlier = before.iter().find(|each| each.type_ == kind);
        let changed = match earlier {
            None => true,
            Some(earlier) => {
                earlier.status != condition.status
                    || earlier.reason != condition.reason
                    || (TOLD_BY_MESSAGE.contains(&kind) && earlier.message != condition.message)
                    || (finished_rollout && was_running != running)
            }
        };
        if !changed {
            continue;
        }
        let note = match (finished_rollout, running) {
            (true, Some(image)) => format!("rolled out {image}"),
            _ => condition.message.clone(),
        };
        notices.push(Notice {
            warning: !ok && !CALM.contains(&reason),
            action: kind.to_string(),
            reason: reason.to_string(),
            note,
        });
    }
    notices
}

/// The Event for a notice about an application.
///
/// Named after the application and the moment, as `kubectl` names its
/// own, with the place in the pass's list so two from one pass can't
/// collide.
///
/// @param app
/// @param notice
/// @param at
/// @param index
/// @returns
pub fn event(app: &WebApplication, notice: &Notice, at: Timestamp, index: usize) -> Event {
    Event {
        metadata: ObjectMeta {
            namespace: app.namespace(),
            name: Some(format!("{}.{:x}.{index}", app.name_any(), at.as_nanosecond())),
            ..Default::default()
        },
        event_time: Some(MicroTime(at)),
        regarding: Some(app.object_ref(&())),
        action: Some(notice.action.clone()),
        reason: Some(notice.reason.clone()),
        note: (!notice.note.is_empty()).then(|| shorten(&notice.note)),
        type_: Some(if notice.warning { "Warning" } else { "Normal" }.to_string()),
        reporting_controller: Some(REPORTER.to_string()),
        reporting_instance: Some(instance()),
        ..Default::default()
    }
}

/// Write the Events for what changed in a pass.
///
/// Called once the status has been written, so an Event never reports
/// something the status doesn't show. One that fails is logged and
/// dropped.
///
/// @param ctx
/// @param app
/// @param notices
pub async fn publish(ctx: &Context, app: &WebApplication, notices: &[Notice]) {
    if notices.is_empty() {
        return;
    }
    let (namespace, name) = super::identity(app);
    let api = Api::<Event>::namespaced(ctx.client.clone(), &namespace);
    let at = Timestamp::now();
    for (index, notice) in notices.iter().enumerate() {
        if let Err(error) = api.create(&PostParams::default(), &event(app, notice, at, index)).await {
            tracing::warn!(%namespace, %name, reason = %notice.reason, %error, "couldn't record an event");
        }
    }
}

// Which Cirrus wrote it: its pod's name, which Kubernetes sets as the
// hostname. The API server requires something here.
fn instance() -> String {
    std::env::var("HOSTNAME").unwrap_or_else(|_| REPORTER.to_string())
}

// A note cut to what the API server takes, on a character boundary
fn shorten(note: &str) -> String {
    if note.len() <= NOTE_LIMIT {
        return note.to_string();
    }
    let mut end = NOTE_LIMIT;
    while !note.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &note[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conditions::{self, HEALTHY, WEBHOOK};

    const OLD: &str = "registry.example/shop:1";
    const NEW: &str = "registry.example/shop:2";

    fn with(set: &[(&str, bool, &str, &str)]) -> Vec<Condition> {
        let mut conditions = Vec::new();
        for (kind, ok, reason, message) in set {
            conditions::set(&mut conditions, kind, *ok, reason, *message, Some(1));
        }
        conditions
    }

    fn told(notices: &[Notice]) -> Vec<(bool, &str, &str)> {
        notices
            .iter()
            .map(|notice| (notice.warning, notice.reason.as_str(), notice.note.as_str()))
            .collect()
    }

    #[test]
    fn a_pass_that_changes_nothing_says_nothing() {
        let conditions = with(&[
            (ROLLED_OUT, true, "RolledOut", ""),
            (HEALTHY, true, "PodsReady", "2 of 2 pods ready"),
            (READY, true, "Ready", ""),
        ]);
        assert_eq!(changes(&conditions, &conditions, Some(OLD), Some(OLD)), vec![]);
    }

    #[test]
    fn a_rollout_is_told_step_by_step() {
        let settled = with(&[(ROLLED_OUT, true, "RolledOut", "")]);
        let migrating = with(&[(ROLLED_OUT, false, "Migrating", "running shop-migrate-abc for shop:2")]);
        let progressing = with(&[(ROLLED_OUT, false, "Progressing", "rolling out shop:2")]);

        let first = changes(&settled, &migrating, Some(OLD), Some(OLD));
        assert_eq!(
            told(&first),
            vec![(false, "Migrating", "running shop-migrate-abc for shop:2")]
        );
        assert_eq!(first[0].action, ROLLED_OUT);

        // The same step seen again on the next pass isn't news
        assert_eq!(changes(&migrating, &migrating, Some(OLD), Some(OLD)), vec![]);

        assert_eq!(
            told(&changes(&migrating, &progressing, Some(OLD), Some(NEW))),
            vec![(false, "Progressing", "rolling out shop:2")]
        );
        assert_eq!(
            told(&changes(&progressing, &settled, Some(NEW), Some(NEW))),
            vec![(false, "RolledOut", "rolled out registry.example/shop:2")]
        );
    }

    #[test]
    fn a_rollout_finished_within_one_pass_is_still_told() {
        let settled = with(&[(ROLLED_OUT, true, "RolledOut", "")]);
        assert_eq!(
            told(&changes(&settled, &settled, Some(OLD), Some(NEW))),
            vec![(false, "RolledOut", "rolled out registry.example/shop:2")]
        );
    }

    #[test]
    fn a_second_image_arriving_mid_rollout_is_news() {
        let one = with(&[(ROLLED_OUT, false, "Progressing", "rolling out shop:2")]);
        let two = with(&[(ROLLED_OUT, false, "Progressing", "rolling out shop:3")]);
        assert_eq!(
            told(&changes(&one, &two, Some(OLD), Some(OLD))),
            vec![(false, "Progressing", "rolling out shop:3")]
        );
    }

    #[test]
    fn what_went_wrong_is_a_warning_and_what_is_under_way_is_not() {
        let before = with(&[
            (ROLLED_OUT, true, "RolledOut", ""),
            (HEALTHY, true, "PodsReady", "1 of 1 pods ready"),
        ]);
        let after = with(&[
            (ROLLED_OUT, false, "MigrationFailed", "shop-migrate-abc failed"),
            (
                HEALTHY,
                false,
                "PodsFailing",
                "0 of 1 pods ready. shop-1: CrashLoopBackOff",
            ),
        ]);
        assert_eq!(
            told(&changes(&before, &after, Some(OLD), Some(OLD))),
            vec![
                (true, "MigrationFailed", "shop-migrate-abc failed"),
                (true, "PodsFailing", "0 of 1 pods ready. shop-1: CrashLoopBackOff"),
            ]
        );
    }

    #[test]
    fn pods_are_told_when_their_state_changes_and_not_when_their_count_does() {
        let two = with(&[(HEALTHY, false, "PodsDegraded", "1 of 2 pods ready. shop-1 restarted")]);
        let three = with(&[(
            HEALTHY,
            false,
            "PodsDegraded",
            "1 of 2 pods ready. shop-1 restarted twice",
        )]);
        let well = with(&[(HEALTHY, true, "PodsReady", "2 of 2 pods ready")]);
        assert_eq!(changes(&two, &three, Some(OLD), Some(OLD)), vec![]);
        assert_eq!(
            told(&changes(&three, &well, Some(OLD), Some(OLD))),
            vec![(false, "PodsReady", "2 of 2 pods ready")]
        );
    }

    #[test]
    fn waiting_and_derived_conditions_say_nothing() {
        let after = with(&[
            (ROLLED_OUT, false, "WaitingForDependencies", ""),
            (HEALTHY, false, "NotDeployed", ""),
            (READY, false, "NotReady", ""),
        ]);
        assert_eq!(changes(&[], &after, None, None), vec![]);
    }

    #[test]
    fn a_new_application_is_told_what_was_set_up() {
        let after = with(&[
            (PROVISIONED, false, "Waiting", "the database isn't ready yet"),
            (WEBHOOK, true, "Registered", ""),
        ]);
        assert_eq!(
            told(&changes(&[], &after, None, None)),
            vec![
                (false, "Waiting", "the database isn't ready yet"),
                (false, "Registered", "")
            ]
        );
    }

    #[test]
    fn an_event_is_about_the_application_and_says_who_wrote_it() {
        let app = crate::reconcile::tests::app();
        let notice = Notice {
            warning: true,
            action: ROLLED_OUT.to_string(),
            reason: "MigrationFailed".to_string(),
            note: "shop-migrate-abc failed".to_string(),
        };
        let at: Timestamp = "2026-12-20T10:00:00Z".parse().unwrap();
        let made = event(&app, &notice, at, 1);

        let regarding = made.regarding.unwrap();
        assert_eq!(regarding.kind.as_deref(), Some("WebApplication"));
        assert_eq!(regarding.name.as_deref(), Some("shop"));
        assert_eq!(regarding.namespace.as_deref(), Some("team"));
        assert_eq!(regarding.uid.as_deref(), Some("0000-1111"));
        assert_eq!(made.metadata.namespace.as_deref(), Some("team"));
        assert!(made.metadata.name.unwrap().starts_with("shop."));
        assert_eq!(made.type_.as_deref(), Some("Warning"));
        assert_eq!(made.reason.as_deref(), Some("MigrationFailed"));
        assert_eq!(made.action.as_deref(), Some(ROLLED_OUT));
        assert_eq!(made.note.as_deref(), Some("shop-migrate-abc failed"));
        assert_eq!(made.reporting_controller.as_deref(), Some("cirrus"));
        // The API server refuses an Event without each of these
        assert!(made.reporting_instance.is_some());
        assert_eq!(made.event_time, Some(MicroTime(at)));
    }

    #[test]
    fn two_events_from_one_pass_have_different_names() {
        let app = crate::reconcile::tests::app();
        let notice = Notice {
            warning: false,
            action: HEALTHY.to_string(),
            reason: "PodsReady".to_string(),
            note: String::new(),
        };
        let at = Timestamp::now();
        let first = event(&app, &notice, at, 0);
        let second = event(&app, &notice, at, 1);
        assert_ne!(first.metadata.name, second.metadata.name);
        // No note rather than an empty one
        assert_eq!(first.note, None);
    }

    #[test]
    fn a_long_note_is_cut_to_what_the_api_server_takes() {
        let long = "é".repeat(800);
        let cut = shorten(&long);
        assert!(cut.len() <= NOTE_LIMIT + '…'.len_utf8());
        assert!(cut.ends_with('…'));
        assert_eq!(shorten("short"), "short");
    }
}
