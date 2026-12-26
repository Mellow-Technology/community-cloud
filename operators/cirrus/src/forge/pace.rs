//! @file
//! Waiting when a forge says to: one wait per token, kept by everyone
//! who uses it.
//!
//! A forge limits requests per token, per user or per address, never
//! per application. Cirrus asks per application, and one that's
//! refused is tried again within minutes. Two dozen applications
//! sharing one token therefore asked several hundred times an hour
//! with a token GitLab had already refused, each refusal counted
//! against the limit, and a token that had merely expired ended up
//! with the whole cluster's address being answered 429.
//!
//! So a refusal that's about the token rather than the project is
//! remembered here, under the forge's address and the token, and no
//! request is made with that token until the wait is over:
//!
//! - **429**: GitLab says when the limit resets (`Retry-After`, in
//!   seconds, and `RateLimit-Reset`, a Unix time), and that is when
//!   Cirrus asks again. Some of its limits send neither, so without
//!   them the wait is a guess that doubles each time it's refused.
//! - **401**: the token expired or was revoked, and asking again
//!   won't change that. The wait doubles the same way. A new token in
//!   the Secret is a different key here, so it's used at once.
//! - **A success that used the last of the quota** (`RateLimit-
//!   Remaining: 0`) waits for the reset too, rather than finding out
//!   by being refused.
//!
//! When a wait ends, one caller is let through to ask and the rest
//! keep waiting until it has its answer: otherwise every application
//! would ask in the same second and, if the limit still held, each
//! would add a refused request to it.
//!
//! The message is fixed when the wait starts and names a time, not a
//! duration, so the condition it ends up in doesn't change on every
//! pass.
//!
//! This is memory only. A restarted Cirrus has forgotten its waits,
//! asks once per token, and is told again.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};

use k8s_openapi::jiff::{SignedDuration, Timestamp};
use reqwest::StatusCode;
use reqwest::header::HeaderMap;

// GitLab's reset is often seconds away. Asking the instant it passes
// races its clock, and a second refusal costs more than half a minute.
const SHORTEST_WAIT: SignedDuration = SignedDuration::from_secs(30);

// Creating projects is limited per day, so a day is a real answer.
// Anything longer is a clock or a header gone wrong.
const LONGEST_WAIT: SignedDuration = SignedDuration::from_hours(24);

// Where the guess starts when GitLab doesn't say: its shortest
// windows are a minute
const FIRST_GUESS: SignedDuration = SignedDuration::from_mins(1);

// A refused token is somebody's to replace, which takes longer than a
// rate limit does to pass
const FIRST_TOKEN_WAIT: SignedDuration = SignedDuration::from_mins(5);

// Where the doubling stops. Its longest common window is an hour, and
// an hour is also the longest a replaced-in-place token should wait
// to be noticed.
const LONGEST_GUESS: SignedDuration = SignedDuration::from_hours(1);

// How long the one caller let through has to come back with an
// answer before another is let through: a request's own timeout, and
// some
const PROBE: SignedDuration = SignedDuration::from_secs(45);

/// Whose wait it is: a forge's address and a token for it. The token
/// is kept as a hash, so the map isn't another place it's held.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Key {
    base: String,
    token: u64,
}

impl Key {
    /// @param base
    /// @param token
    /// @returns
    pub fn new(base: &str, token: &str) -> Self {
        let mut hasher = DefaultHasher::new();
        token.hash(&mut hasher);
        Self {
            base: base.trim_end_matches('/').to_ascii_lowercase(),
            token: hasher.finish(),
        }
    }
}

/// A wait in force: until when, what the forge answered, and the
/// sentence for whoever reads the condition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hold {
    pub until: Timestamp,
    pub status: StatusCode,
    pub message: String,
}

struct Entry {
    hold: Hold,
    // Refusals in a row, which is what the guesses double on
    strikes: u32,
}

fn holds() -> &'static Mutex<HashMap<Key, Entry>> {
    static HOLDS: OnceLock<Mutex<HashMap<Key, Entry>>> = OnceLock::new();
    HOLDS.get_or_init(Mutex::default)
}

/// What a response's headers say about the limit.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Said {
    // Seconds until the quota resets; on a 429
    pub retry_after: Option<i64>,
    // When it resets, as a Unix time; on most responses
    pub reset: Option<i64>,
    pub remaining: Option<i64>,
    // Which of GitLab's throttles counted the request
    pub name: Option<String>,
}

impl Said {
    /// @param headers
    /// @returns
    pub fn from_headers(headers: &HeaderMap) -> Self {
        let text = |name: &str| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
        };
        let number = |name: &str| text(name).and_then(|value| value.parse::<i64>().ok());
        Self {
            retry_after: number("retry-after"),
            reset: number("ratelimit-reset"),
            remaining: number("ratelimit-remaining"),
            name: text("ratelimit-name").map(str::to_string),
        }
    }

    /// When the forge says to ask again, kept between the shortest and
    /// longest waits. `Retry-After` first: it's only sent with a
    /// refusal and is about that refusal, while `RateLimit-Reset` is
    /// about the most restrictive throttle, which may be another one.
    ///
    /// @param now
    /// @returns
    fn until(&self, now: Timestamp) -> Option<Timestamp> {
        let asked = match (self.retry_after, self.reset) {
            (Some(seconds), _) if seconds >= 0 => now.checked_add(SignedDuration::from_secs(seconds)).ok(),
            (_, Some(second)) => Timestamp::from_second(second).ok(),
            _ => None,
        }?;
        Some(asked.clamp(after(now, SHORTEST_WAIT), after(now, LONGEST_WAIT)))
    }
}

fn after(now: Timestamp, wait: SignedDuration) -> Timestamp {
    now.checked_add(wait).unwrap_or(now)
}

/// `first`, doubled once for each refusal before this one, up to the
/// longest guess.
fn doubled(first: SignedDuration, strikes: u32) -> SignedDuration {
    let seconds = first.as_secs().saturating_mul(1_i64 << strikes.min(20));
    SignedDuration::from_secs(seconds.min(LONGEST_GUESS.as_secs()))
}

/// A time for a sentence: to the minute, rounded up so it's never
/// before the wait ends, with the date when it isn't today.
///
/// @param at
/// @param now
/// @returns
pub fn clock(at: Timestamp, now: Timestamp) -> String {
    let rounded = Timestamp::from_second((at.as_second() + 59).div_euclid(60) * 60).unwrap_or(at);
    let day = |time: Timestamp| time.as_second().div_euclid(86_400);
    if day(rounded) == day(now) {
        rounded.strftime("%H:%M UTC").to_string()
    } else {
        rounded.strftime("%Y-%m-%d %H:%M UTC").to_string()
    }
}

/// The wait in force for `key`, if no request should be made yet.
/// When a wait has just ended this lets the caller through and holds
/// the others a little longer, so one request finds out whether the
/// limit still stands.
///
/// @param key
/// @param now
/// @returns
pub fn held(key: &Key, now: Timestamp) -> Option<Hold> {
    let mut holds = holds().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = holds.get_mut(key)?;
    if now < entry.hold.until {
        return Some(entry.hold.clone());
    }
    entry.hold.until = after(now, PROBE);
    None
}

/// When the wait for `key` ends, if one is in force.
///
/// @param key
/// @param now
/// @returns
pub fn until(key: &Key, now: Timestamp) -> Option<Timestamp> {
    let holds = holds().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    holds
        .get(key)
        .map(|entry| entry.hold.until)
        .filter(|until| now < *until)
}

/// Every wait in force: the forge's address and what it answered.
/// For counting them (metrics.rs); the tokens themselves aren't told.
///
/// @param now
/// @returns
pub fn waiting(now: Timestamp) -> Vec<(String, StatusCode)> {
    let holds = holds().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    holds
        .iter()
        .filter(|(_, entry)| now < entry.hold.until)
        .map(|(key, entry)| (key.base.clone(), entry.hold.status))
        .collect()
}

fn strike(key: &Key, make: impl FnOnce(u32) -> Hold) -> Hold {
    let mut holds = holds().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let strikes = holds.get(key).map_or(0, |entry| entry.strikes);
    let hold = make(strikes);
    holds.insert(
        key.clone(),
        Entry {
            hold: hold.clone(),
            strikes: strikes.saturating_add(1),
        },
    );
    hold
}

/// The forge answered 429. Starts or lengthens the wait and returns
/// it.
///
/// @param key
/// @param forge the forge's name, for the sentence
/// @param said
/// @param now
/// @returns
pub fn limited(key: &Key, forge: &str, said: &Said, now: Timestamp) -> Hold {
    let throttle = said.name.as_ref().map(|name| format!(" ({name})")).unwrap_or_default();
    let hold = strike(key, |strikes| match said.until(now) {
        Some(until) => Hold {
            until,
            status: StatusCode::TOO_MANY_REQUESTS,
            message: format!(
                "{forge} is limiting requests made with this token{throttle} until {}. Cirrus asks again then, for \
                 every application that uses the token",
                clock(until, now)
            ),
        },
        None => {
            let until = after(now, doubled(FIRST_GUESS, strikes));
            Hold {
                until,
                status: StatusCode::TOO_MANY_REQUESTS,
                message: format!(
                    "{forge} is limiting requests made with this token{throttle} and didn't say until when. Cirrus \
                     asks again at {}, for every application that uses the token, and waits longer each time it's \
                     refused",
                    clock(until, now)
                ),
            }
        }
    });
    tracing::warn!(forge = %key.base, until = %hold.until, throttle = ?said.name, "rate limited; waiting");
    hold
}

/// The forge answered 401: the token itself was refused. `refusal`
/// is what went wrong, to which when it's tried again is added.
///
/// @param key
/// @param refusal
/// @param now
/// @returns
pub fn token_refused(key: &Key, refusal: &str, now: Timestamp) -> Hold {
    let hold = strike(key, |strikes| {
        let until = after(now, doubled(FIRST_TOKEN_WAIT, strikes));
        Hold {
            until,
            status: StatusCode::UNAUTHORIZED,
            message: format!(
                "{refusal}. Cirrus asks again at {}, and at once when the Secret holds a new token",
                clock(until, now)
            ),
        }
    });
    tracing::warn!(forge = %key.base, until = %hold.until, "token refused; waiting");
    hold
}

/// The forge answered, and not about the token or a limit: any wait
/// is over. One that used the last of its quota waits for the reset.
///
/// @param key
/// @param forge
/// @param said
/// @param now
pub fn answered(key: &Key, forge: &str, said: &Said, now: Timestamp) {
    let mut holds = holds().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    holds.remove(key);
    if said.remaining != Some(0) {
        return;
    }
    let Some(until) = said.until(now) else { return };
    let throttle = said.name.as_ref().map(|name| format!(" ({name})")).unwrap_or_default();
    holds.insert(
        key.clone(),
        Entry {
            hold: Hold {
                until,
                status: StatusCode::TOO_MANY_REQUESTS,
                message: format!(
                    "this token has used all the requests {forge} allows it{throttle} until {}. Cirrus asks again \
                     then, for every application that uses the token",
                    clock(until, now)
                ),
            },
            strikes: 0,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> Timestamp {
        "2026-12-26T01:50:10Z".parse().unwrap()
    }

    fn key(name: &str) -> Key {
        Key::new(&format!("https://{name}.example"), "token")
    }

    fn said(retry_after: Option<i64>, reset: Option<i64>) -> Said {
        Said {
            retry_after,
            reset,
            ..Default::default()
        }
    }

    #[test]
    fn reads_gitlabs_headers() {
        let mut headers = HeaderMap::new();
        headers.insert("Retry-After", "30".parse().unwrap());
        headers.insert("RateLimit-Reset", "1798250070".parse().unwrap());
        headers.insert("RateLimit-Remaining", "0".parse().unwrap());
        headers.insert("RateLimit-Name", "throttle_authenticated_api".parse().unwrap());
        assert_eq!(
            Said::from_headers(&headers),
            Said {
                retry_after: Some(30),
                reset: Some(1_798_250_070),
                remaining: Some(0),
                name: Some("throttle_authenticated_api".to_string()),
            }
        );
        // The Projects, Groups and Users APIs send none of them
        assert_eq!(Said::from_headers(&HeaderMap::new()), Said::default());
    }

    #[test]
    fn waits_until_gitlab_says() {
        let hold = limited(&key("says"), "GitLab", &said(Some(600), None), now());
        assert_eq!(hold.until, now() + SignedDuration::from_secs(600));
        assert!(hold.message.contains("until 02:01 UTC"), "{}", hold.message);

        // The reset time, when there's no Retry-After
        let reset = (now() + SignedDuration::from_mins(20)).as_second();
        let hold = limited(&key("reset"), "GitLab", &said(None, Some(reset)), now());
        assert_eq!(hold.until.as_second(), reset);
    }

    #[test]
    fn keeps_what_gitlab_says_within_reason() {
        // Already past, or a second away: not asked the same instant
        let hold = limited(&key("soon"), "GitLab", &said(Some(0), None), now());
        assert_eq!(hold.until, now() + SHORTEST_WAIT);
        let past = (now() - SignedDuration::from_hours(3)).as_second();
        let hold = limited(&key("past"), "GitLab", &said(None, Some(past)), now());
        assert_eq!(hold.until, now() + SHORTEST_WAIT);
        // A week isn't a rate limit
        let hold = limited(&key("week"), "GitLab", &said(Some(7 * 86_400), None), now());
        assert_eq!(hold.until, now() + LONGEST_WAIT);
        assert!(hold.message.contains("2026-12-27 01:51 UTC"), "{}", hold.message);
    }

    #[test]
    fn guesses_longer_each_time_when_gitlab_doesnt_say() {
        let key = key("guess");
        let waits: Vec<i64> = (0..8)
            .map(|_| {
                let hold = limited(&key, "GitLab", &Said::default(), now());
                hold.until.duration_since(now()).as_secs() / 60
            })
            .collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
        assert!(
            held(&key, now()).unwrap().message.contains("didn't say until when"),
            "{:?}",
            held(&key, now())
        );
    }

    #[test]
    fn a_refused_token_waits_longer_each_time_and_a_new_one_doesnt() {
        let old = Key::new("https://tokens.example", "old");
        let first = token_refused(&old, "the token wasn't accepted", now());
        assert_eq!(first.until, now() + SignedDuration::from_mins(5));
        assert_eq!(first.status, StatusCode::UNAUTHORIZED);
        assert!(
            first
                .message
                .starts_with("the token wasn't accepted. Cirrus asks again at 01:56 UTC"),
            "{}",
            first.message
        );
        let second = token_refused(&old, "the token wasn't accepted", now());
        assert_eq!(second.until, now() + SignedDuration::from_mins(10));

        assert!(held(&old, now()).is_some());
        assert!(held(&Key::new("https://tokens.example", "new"), now()).is_none());
        // The same token on another GitLab is another matter too
        assert!(held(&Key::new("https://other.example", "old"), now()).is_none());
    }

    #[test]
    fn lets_one_through_when_the_wait_ends() {
        let key = key("probe");
        let hold = limited(&key, "GitLab", &said(Some(60), None), now());
        assert_eq!(held(&key, now()), Some(hold.clone()));
        assert_eq!(until(&key, now()), Some(hold.until));

        let later = hold.until + SignedDuration::from_secs(1);
        assert_eq!(held(&key, later), None, "the first caller asks");
        assert!(held(&key, later).is_some(), "the rest wait for its answer");
        assert_eq!(held(&key, later + PROBE), None, "unless it never comes back");
    }

    #[test]
    fn an_answer_ends_the_wait_and_the_doubling() {
        let key = key("answer");
        limited(&key, "GitLab", &Said::default(), now());
        limited(&key, "GitLab", &Said::default(), now());
        answered(&key, "GitLab", &Said::default(), now());
        assert_eq!(held(&key, now()), None);
        let again = limited(&key, "GitLab", &Said::default(), now());
        assert_eq!(again.until, now() + FIRST_GUESS);
    }

    #[test]
    fn waits_for_the_reset_once_the_quota_is_spent() {
        let key = key("spent");
        let reset = (now() + SignedDuration::from_mins(7)).as_second();
        let spent = Said {
            remaining: Some(0),
            reset: Some(reset),
            name: Some("throttle_authenticated_api".to_string()),
            ..Default::default()
        };
        answered(&key, "GitLab", &spent, now());
        let hold = held(&key, now()).expect("a wait");
        assert_eq!(hold.until.as_second(), reset);
        assert!(
            hold.message.contains("(throttle_authenticated_api) until 01:58 UTC"),
            "{}",
            hold.message
        );

        // Requests left, or no word on when it resets: nothing to wait for
        let other = Key::new("https://left.example", "token");
        answered(
            &other,
            "GitLab",
            &Said {
                remaining: Some(3),
                reset: Some(reset),
                ..Default::default()
            },
            now(),
        );
        assert_eq!(held(&other, now()), None);
    }

    #[test]
    fn says_the_time_to_the_minute() {
        assert_eq!(clock("2026-12-26T02:00:00Z".parse().unwrap(), now()), "02:00 UTC");
        assert_eq!(clock("2026-12-26T02:00:01Z".parse().unwrap(), now()), "02:01 UTC");
        assert_eq!(
            clock("2026-12-27T00:10:00Z".parse().unwrap(), now()),
            "2026-12-27 00:10 UTC"
        );
    }
}
