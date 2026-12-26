//! @file
//! What Cirrus tells Prometheus: whether each application can ask its
//! forge for new releases.
//!
//! An application that can't reach its forge keeps running the release
//! it has, so nothing breaks and nobody is told. That is how a token
//! that expired went unnoticed for three days while two dozen
//! applications stopped following their pipelines. The condition on
//! each application says so, but only to someone who opens it.
//!
//! So the same facts are published here, per application, for an alert
//! to watch (k8s/monitoring/Monitoring.rules.yaml):
//!
//! - `cirrus_forge_check_failing`, 1 while the last attempt failed,
//!   with why: `rate_limited`, `token_refused`, `forbidden` or `other`;
//! - `cirrus_forge_last_checked_timestamp_seconds`, when the forge last
//!   answered;
//! - `cirrus_forge_tokens_waiting`, how many tokens Cirrus is holding
//!   back for a forge and why (forge/pace.rs).
//!
//! And one that isn't about checks: `cirrus_webhook_deliveries_total`,
//! the deliveries that proved they were from their forge, by forge and
//! by whether they came to a hook's new address or its old one. It's
//! how to tell when nothing uses the old addresses any more and they
//! can be turned off (CIRRUS_OLD_HOOK_ADDRESSES, webhook.rs). It
//! counts from zero at each start, and names no namespace.
//!
//! It is written by hand rather than with a metrics library: three
//! gauges and a counter read from maps don't need a registry, and the
//! text format is a line per series.
//!
//! Served on a port of its own (CIRRUS_METRICS_ADDRESS), not beside
//! the webhooks, since that port is what the gateway routes to and
//! these name every namespace's applications.
//!
//! Memory only. After a restart an application appears again on its
//! first pass, within the settled interval.

use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::{Mutex, OnceLock};

use axum::Router;
use axum::http::header::CONTENT_TYPE;
use axum::routing::get;
use k8s_openapi::jiff::Timestamp;
use reqwest::StatusCode;

use crate::error::Error;
use crate::forge::pace;

// Prometheus's text exposition format
const TEXT: &str = "text/plain; version=0.0.4; charset=utf-8";

/// Why a forge couldn't be asked, in as many kinds as are put right
/// in different places.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reason {
    /// The forge is limiting the token; it passes on its own
    RateLimited,
    /// The token expired or was revoked; someone has to replace it
    TokenRefused,
    /// The token's scope or its user's role doesn't allow it
    Forbidden,
    Other,
}

impl Reason {
    /// @returns
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::RateLimited => "rate_limited",
            Reason::TokenRefused => "token_refused",
            Reason::Forbidden => "forbidden",
            Reason::Other => "other",
        }
    }

    /// The kind of a refusal, from the status the forge answered with.
    ///
    /// @param status
    /// @returns
    pub fn of_status(status: StatusCode) -> Self {
        match status {
            StatusCode::TOO_MANY_REQUESTS => Reason::RateLimited,
            StatusCode::UNAUTHORIZED => Reason::TokenRefused,
            StatusCode::FORBIDDEN => Reason::Forbidden,
            _ => Reason::Other,
        }
    }

    /// The kind of a failed check. Only GitLab's errors keep the
    /// status apart from the sentence, so the others are `other`.
    ///
    /// @param error
    /// @returns
    pub fn of(error: &Error) -> Self {
        match error {
            Error::GitLab { status, .. } => Self::of_status(*status),
            _ => Reason::Other,
        }
    }
}

struct Check {
    forge: &'static str,
    // Unix seconds, when the forge last answered
    last_checked: Option<i64>,
    failing: Option<Reason>,
}

fn checks() -> &'static Mutex<BTreeMap<(String, String), Check>> {
    static CHECKS: OnceLock<Mutex<BTreeMap<(String, String), Check>>> = OnceLock::new();
    CHECKS.get_or_init(Mutex::default)
}

/// Note how an application's forge check stands after a pass.
///
/// @param namespace
/// @param name
/// @param forge the forge's name, as in the conditions
/// @param last_checked when the forge last answered, as the status has it
/// @param failing why the latest attempt failed, if it did
pub fn record(namespace: &str, name: &str, forge: &str, last_checked: Option<&str>, failing: Option<Reason>) {
    let forge = match forge {
        "GitLab" => "gitlab",
        "Forgejo" => "forgejo",
        "GitHub" => "github",
        _ => "unknown",
    };
    let last_checked = last_checked
        .and_then(|text| text.parse::<Timestamp>().ok())
        .map(Timestamp::as_second);
    checks().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(
        (namespace.to_string(), name.to_string()),
        Check {
            forge,
            last_checked,
            failing,
        },
    );
}

fn deliveries() -> &'static Mutex<BTreeMap<(&'static str, &'static str), u64>> {
    static DELIVERIES: OnceLock<Mutex<BTreeMap<(&'static str, &'static str), u64>>> = OnceLock::new();
    DELIVERIES.get_or_init(Mutex::default)
}

/// Count a webhook delivery that proved it was from its forge. By
/// the kind of address it came to and the forge, and nothing about
/// whose it was: the log says that, for the old addresses.
///
/// @param address
/// @param forge
pub fn delivered(address: &'static str, forge: &'static str) {
    *deliveries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry((address, forge))
        .or_default() += 1;
}

/// How many such deliveries have been counted since Cirrus started.
///
/// @param address
/// @param forge
/// @returns
pub fn delivered_so_far(address: &str, forge: &str) -> u64 {
    deliveries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .find(|((each_address, each_forge), _)| *each_address == address && *each_forge == forge)
        .map_or(0, |(_, count)| *count)
}

/// Stop reporting an application: it was deleted, or follows no forge
/// any more.
///
/// @param namespace
/// @param name
pub fn forget(namespace: &str, name: &str) {
    checks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&(namespace.to_string(), name.to_string()));
}

/// A label's value, escaped as the text format asks.
fn escaped(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n")
}

/// Everything, in Prometheus's text format.
///
/// @param now
/// @returns
pub fn render(now: Timestamp) -> String {
    let mut text = String::new();
    let checks = checks().lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    text.push_str(
        "# HELP cirrus_forge_check_failing Whether the last attempt to ask an application's forge for its newest \
         release failed (1), and why.\n# TYPE cirrus_forge_check_failing gauge\n",
    );
    for ((namespace, name), check) in checks.iter() {
        // A series per reason would leave the old reason at 1 until it
        // went stale, so a healthy application is one series at 0
        let (reason, value) = match check.failing {
            Some(reason) => (reason.as_str(), 1),
            None => ("", 0),
        };
        let _ = writeln!(
            text,
            "cirrus_forge_check_failing{{namespace=\"{}\",name=\"{}\",forge=\"{}\",reason=\"{reason}\"}} {value}",
            escaped(namespace),
            escaped(name),
            check.forge,
        );
    }

    text.push_str(
        "# HELP cirrus_forge_last_checked_timestamp_seconds When an application's forge last answered a check for \
         its newest release.\n# TYPE cirrus_forge_last_checked_timestamp_seconds gauge\n",
    );
    for ((namespace, name), check) in checks.iter() {
        if let Some(at) = check.last_checked {
            let _ = writeln!(
                text,
                "cirrus_forge_last_checked_timestamp_seconds{{namespace=\"{}\",name=\"{}\",forge=\"{}\"}} {at}",
                escaped(namespace),
                escaped(name),
                check.forge,
            );
        }
    }
    drop(checks);

    text.push_str(
        "# HELP cirrus_webhook_deliveries_total Webhook deliveries that proved they were from their forge, by the \
         kind of address they came to: new (five random words) or old (naming the namespace and application).\n# \
         TYPE cirrus_webhook_deliveries_total counter\n",
    );
    for ((address, forge), count) in deliveries()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
    {
        let _ = writeln!(
            text,
            "cirrus_webhook_deliveries_total{{address=\"{address}\",forge=\"{forge}\"}} {count}"
        );
    }

    text.push_str(
        "# HELP cirrus_forge_tokens_waiting Tokens Cirrus is making no requests with until a rate limit resets or a \
         refused token is tried again.\n# TYPE cirrus_forge_tokens_waiting gauge\n",
    );
    let mut waiting: BTreeMap<(String, Reason), u64> = BTreeMap::new();
    for (url, status) in pace::waiting(now) {
        *waiting.entry((url, Reason::of_status(status))).or_default() += 1;
    }
    for ((url, reason), count) in waiting {
        let _ = writeln!(
            text,
            "cirrus_forge_tokens_waiting{{url=\"{}\",reason=\"{}\"}} {count}",
            escaped(&url),
            reason.as_str(),
        );
    }
    text
}

/// The metrics server's one route.
///
/// @returns
pub fn router() -> Router {
    Router::new().route(
        "/metrics",
        get(|| async { ([(CONTENT_TYPE, TEXT)], render(Timestamp::now())) }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use k8s_openapi::jiff::SignedDuration;

    fn lines(text: &str, containing: &str) -> Vec<String> {
        text.lines()
            .filter(|line| !line.starts_with('#') && line.contains(containing))
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn reports_a_failing_check_with_why_and_when_it_last_worked() {
        record(
            "metrics-failing",
            "shop",
            "GitLab",
            Some("2026-12-22T23:54:24.316509803Z"),
            Some(Reason::TokenRefused),
        );
        let text = render(Timestamp::now());
        assert_eq!(
            lines(&text, "namespace=\"metrics-failing\""),
            [
                "cirrus_forge_check_failing{namespace=\"metrics-failing\",name=\"shop\",forge=\"gitlab\",\
                 reason=\"token_refused\"} 1",
                "cirrus_forge_last_checked_timestamp_seconds{namespace=\"metrics-failing\",name=\"shop\",\
                 forge=\"gitlab\"} 1797983664",
            ]
        );
    }

    #[test]
    fn a_working_check_is_zero_and_one_never_made_has_no_time() {
        record("metrics-working", "api", "Forgejo", None, None);
        let text = render(Timestamp::now());
        assert_eq!(
            lines(&text, "namespace=\"metrics-working\""),
            ["cirrus_forge_check_failing{namespace=\"metrics-working\",name=\"api\",forge=\"forgejo\",reason=\"\"} 0"]
        );

        // It recovers in place, rather than leaving the failure behind
        record("metrics-working", "api", "Forgejo", None, Some(Reason::Other));
        record("metrics-working", "api", "Forgejo", Some("2026-12-26T05:09:57Z"), None);
        let text = render(Timestamp::now());
        assert_eq!(lines(&text, "namespace=\"metrics-working\"").len(), 2);
        assert!(!text.contains("namespace=\"metrics-working\",name=\"api\",forge=\"forgejo\",reason=\"other\""));
    }

    #[test]
    fn forgets_an_application_that_is_gone() {
        record("metrics-gone", "old", "GitHub", None, Some(Reason::Other));
        forget("metrics-gone", "old");
        assert!(lines(&render(Timestamp::now()), "metrics-gone").is_empty());
    }

    #[test]
    fn counts_the_tokens_being_held_back() {
        let now: Timestamp = "2026-12-26T01:50:10Z".parse().unwrap();
        let url = "https://metrics-waiting.example";
        for token in ["one", "two"] {
            pace::limited(&pace::Key::new(url, token), "GitLab", &pace::Said::default(), now);
        }
        pace::token_refused(&pace::Key::new(url, "three"), "refused", now);

        let text = render(now);
        assert_eq!(
            lines(&text, "metrics-waiting.example"),
            [
                "cirrus_forge_tokens_waiting{url=\"https://metrics-waiting.example\",reason=\"rate_limited\"} 2",
                "cirrus_forge_tokens_waiting{url=\"https://metrics-waiting.example\",reason=\"token_refused\"} 1",
            ]
        );
        // Once the waits are over they aren't counted
        assert!(lines(&render(now + SignedDuration::from_hours(2)), "metrics-waiting.example").is_empty());
    }

    #[test]
    fn tells_the_kinds_of_refusal_apart() {
        let gitlab = |status| Error::GitLab {
            status,
            message: String::new(),
        };
        assert_eq!(Reason::of(&gitlab(StatusCode::TOO_MANY_REQUESTS)), Reason::RateLimited);
        assert_eq!(Reason::of(&gitlab(StatusCode::UNAUTHORIZED)), Reason::TokenRefused);
        assert_eq!(Reason::of(&gitlab(StatusCode::FORBIDDEN)), Reason::Forbidden);
        assert_eq!(Reason::of(&gitlab(StatusCode::BAD_GATEWAY)), Reason::Other);
        assert_eq!(Reason::of(&Error::Forge("unreachable".to_string())), Reason::Other);
    }

    #[tokio::test]
    async fn serves_them_as_prometheus_reads_them() {
        // The client below needs one, and no other test is sure to
        // have run first
        crate::install_crypto_provider();
        record("metrics-served", "shop", "GitLab", None, Some(Reason::RateLimited));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router()).await });

        let response = reqwest::get(format!("http://{address}/metrics")).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CONTENT_TYPE], TEXT);
        let text = response.text().await.unwrap();
        assert!(text.contains("# TYPE cirrus_forge_check_failing gauge"), "{text}");
        assert_eq!(lines(&text, "namespace=\"metrics-served\"").len(), 1, "{text}");

        // Nothing else is answered on this port
        let other = reqwest::get(format!("http://{address}/hooks/velvet-lantern-harbor-pebble-walnut"))
            .await
            .unwrap();
        assert_eq!(other.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn counts_deliveries_by_the_kind_of_address_and_the_forge() {
        // Other tests deliver too, so what's counted is the difference
        let before = delivered_so_far("old", "forgejo");
        delivered("old", "forgejo");
        delivered("old", "forgejo");
        let now = delivered_so_far("old", "forgejo");
        assert_eq!(now - before, 2);
        assert_eq!(delivered_so_far("old", "a forge there isn't"), 0);

        let text = render(Timestamp::now());
        assert!(
            text.contains("# TYPE cirrus_webhook_deliveries_total counter"),
            "{text}"
        );
        let line = lines(
            &text,
            "cirrus_webhook_deliveries_total{address=\"old\",forge=\"forgejo\"}",
        );
        assert_eq!(line.len(), 1, "{text}");
        let count: u64 = line[0].rsplit(' ').next().unwrap().parse().unwrap();
        assert!(count >= now);
    }

    #[test]
    fn escapes_what_a_label_cant_hold() {
        assert_eq!(escaped("a\"b\\c\nd"), "a\\\"b\\\\c\\nd");
    }
}
