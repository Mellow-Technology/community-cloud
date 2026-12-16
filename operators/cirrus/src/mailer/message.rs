//! @file
//! The emails the mailer sends, and the facts each needs.
//!
//! To add one: a variant here with its facts, checked in `problems`;
//! its name in `NAMES` and its facts for a preview; and its three
//! templates.

use k8s_openapi::jiff::Timestamp;
use k8s_openapi::jiff::tz::TimeZone;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::organizations::Role;

// Longer than any name anyone would give a customer, and short enough
// to leave no room for a message of somebody's own
const MAX_TITLE: usize = 100;

/// What's asked of the mailer: one email, to one person.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Request {
    pub to: String,
    pub message: Message,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Message {
    Invitation(Invitation),
}

/// Somebody with no account is invited to make one, in an organization.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    /// What people call the organization.
    pub organization: String,
    pub role: Role,
    /// Where they accept it.
    pub link: String,
    /// When the link stops working.
    pub expires: Timestamp,
}

/// Every email there is, by the name its templates have.
pub const NAMES: [&str; 1] = ["invitation"];

impl Message {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Invitation(_) => "invitation",
        }
    }

    /// One with made up facts, for seeing what a template looks like.
    pub fn example(name: &str) -> Option<Self> {
        match name {
            "invitation" => Some(Self::Invitation(Invitation {
                organization: "Acme Ltd".to_string(),
                role: Role::Owner,
                link: "https://auth.example.com/if/flow/community-cloud-join/?itoken=example".to_string(),
                expires: "2027-01-31T12:00:00Z".parse().ok()?,
            })),
            _ => None,
        }
    }

    /// What's wrong with the facts, as sentences. `links` is where a
    /// link may lead.
    pub fn problems(&self, links: Option<&Url>) -> Vec<String> {
        match self {
            Self::Invitation(invitation) => [
                title_problem("the organization's title", &invitation.organization),
                link_problem(&invitation.link, links),
            ]
            .into_iter()
            .flatten()
            .collect(),
        }
    }

    /// The facts as a template sees them.
    pub fn facts(&self) -> Value {
        match self {
            Self::Invitation(invitation) => json!({
                "organization": invitation.organization,
                "role": invitation.role.as_str(),
                "a_role": with_article(invitation.role.as_str()),
                "link": invitation.link,
                "expires": day(invitation.expires),
            }),
        }
    }
}

/// "an owner", "a member".
fn with_article(word: &str) -> String {
    let article = if word.starts_with(['a', 'e', 'i', 'o', 'u']) {
        "an"
    } else {
        "a"
    };
    format!("{article} {word}")
}

/// A day with its month in words, since 02/01 is two different days
/// depending on who's reading.
fn day(at: Timestamp) -> String {
    at.to_zoned(TimeZone::UTC).strftime("%-d %B %Y").to_string()
}

/// A title goes in the subject and the first line, so it can't bring
/// lines or a link of its own: mail programs make anything that looks
/// like an address into one.
fn title_problem(what: &str, title: &str) -> Option<String> {
    if title.trim().is_empty() {
        Some(format!("{what} is empty"))
    } else if title.chars().count() > MAX_TITLE {
        Some(format!("{what} is longer than {MAX_TITLE} characters"))
    } else if title.chars().any(char::is_control) {
        Some(format!("{what} has characters in it that can't be shown"))
    } else if title.contains("://") || title.to_lowercase().contains("www.") {
        Some(format!("{what} has a link in it"))
    } else {
        None
    }
}

/// Compared as a browser would read them, so a link can't look like
/// the cluster's and lead elsewhere.
fn link_problem(link: &str, links: Option<&Url>) -> Option<String> {
    let Some(allowed) = links else {
        return Some("the mailer hasn't been told where links may lead: set MAILER_LINKS_TO".to_string());
    };
    match Url::parse(link) {
        Ok(link) if link.origin() == allowed.origin() && link.username().is_empty() && link.password().is_none() => {
            None
        }
        _ => Some(format!("the link doesn't lead to {allowed}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invitation(organization: &str, link: &str) -> Message {
        Message::Invitation(Invitation {
            organization: organization.into(),
            role: Role::Member,
            link: link.into(),
            expires: "2026-12-22T08:57:29Z".parse().unwrap(),
        })
    }

    fn problems(organization: &str, link: &str) -> Vec<String> {
        let auth = Url::parse("https://auth.example.test").unwrap();
        invitation(organization, link).problems(Some(&auth))
    }

    #[test]
    fn a_link_leads_to_the_clusters_own_sign_in_and_nowhere_else() {
        assert!(problems("Acme", "https://auth.example.test/if/flow/join/?itoken=1").is_empty());
        for bad in [
            "http://auth.example.test/",
            "https://auth.example.test.evil.test/",
            "https://auth.example.test@evil.test/",
            "https://someone@auth.example.test/",
            "https://auth.example.test:8443/",
            "javascript:alert(1)",
            "",
        ] {
            assert_eq!(problems("Acme", bad).len(), 1, "{bad}");
        }
        assert_eq!(invitation("Acme", "https://auth.example.test/").problems(None).len(), 1);
    }

    #[test]
    fn a_title_is_a_name_and_not_a_message() {
        let link = "https://auth.example.test/";
        assert!(problems("Señor & Søns \"Ltd\"", link).is_empty());
        let long = "a".repeat(MAX_TITLE + 1);
        for bad in [
            "",
            "  ",
            "Acme\nBcc: x",
            "see https://evil.test",
            "WWW.evil.test",
            &long,
        ] {
            assert_eq!(problems(bad, link).len(), 1, "{bad}");
        }
    }

    #[test]
    fn the_facts_read_as_people_write_them() {
        let facts = invitation("Acme", "https://auth.example.test/").facts();
        assert_eq!(facts["a_role"], "a member");
        assert_eq!(facts["expires"], "22 December 2026");
        assert_eq!(with_article("owner"), "an owner");
        assert_eq!(with_article("admin"), "an admin");
    }

    #[test]
    fn every_email_has_an_example_of_itself() {
        for name in NAMES {
            assert_eq!(Message::example(name).unwrap().name(), name);
        }
        assert!(Message::example("other").is_none());
    }

    #[test]
    fn a_request_reads_as_it_is_documented() {
        let request: Request = serde_json::from_value(json!({
            "to": "ana@acme.example",
            "message": {
                "kind": "invitation",
                "organization": "Acme Ltd",
                "role": "owner",
                "link": "https://auth.example.test/",
                "expires": "2026-12-22T08:57:29Z",
            },
        }))
        .unwrap();
        assert_eq!(request.message.name(), "invitation");
    }
}
