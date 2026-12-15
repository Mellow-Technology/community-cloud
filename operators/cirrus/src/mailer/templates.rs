//! @file
//! What the emails say.
//!
//! Each email is three templates: its subject, its text and its HTML,
//! which fits inside `layout.html`, shared by them all. The mailer
//! comes with its own, in the cluster's name and in the colours its
//! sign in pages and Meteorologist have
//! (k8s/apps/authentik/Authentik.blueprint.yaml).
//!
//! Any of them can be replaced by a file of the same name in a
//! directory, which on a cluster is the ConfigMap `mailer-templates`.
//! One at a time: somebody who only wants another footer replaces the
//! layout and keeps the rest. They're read for every email, so a change
//! is used as soon as Kubernetes has it in the pod.
//!
//! An email matters more than how it looks. When a replacement can't be
//! used the mailer's own go out instead, and the log says what was
//! wrong; `cirrus-mailer preview` says it before anyone is sent one.
//!
//! Jinja, by way of MiniJinja: it's widely known, it escapes what it
//! puts in HTML, and a template can do nothing but make text.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use minijinja::{Environment, UndefinedBehavior, context};

use super::message::Message;
use super::settings::Brand;

/// The mailer's own templates, by the names a replacement has.
pub const OWN: [(&str, &str); 4] = [
    ("layout.html", include_str!("templates/layout.html")),
    ("invitation.subject", include_str!("templates/invitation.subject")),
    ("invitation.txt", include_str!("templates/invitation.txt")),
    ("invitation.html", include_str!("templates/invitation.html")),
];

/// An email's words, ready to send.
#[derive(Debug, PartialEq)]
pub struct Rendered {
    pub subject: String,
    pub text: String,
    pub html: String,
}

pub struct Templates {
    directory: PathBuf,
}

/// The mailer's own template of a name.
pub fn own(name: &str) -> Option<&'static str> {
    OWN.iter().find(|(each, _)| *each == name).map(|(_, text)| *text)
}

/// A template from the directory, when there's one there. Only a plain
/// name is looked for, so one template can't bring in a file from
/// somewhere else in the pod.
fn replacement(directory: &Path, name: &str) -> Result<Option<String>, minijinja::Error> {
    if name.starts_with('.') || name.contains(['/', '\\']) {
        return Ok(None);
    }
    match fs::read_to_string(directory.join(name)) {
        Ok(text) => Ok(Some(text)),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(error) => Err(minijinja::Error::new(
            minijinja::ErrorKind::InvalidOperation,
            format!("{name} couldn't be read: {error}"),
        )),
    }
}

/// An error with what it came from, which is where MiniJinja says the
/// useful part.
fn explain(error: &minijinja::Error) -> String {
    let mut text = error.to_string();
    let mut cause = std::error::Error::source(error);
    while let Some(next) = cause {
        text.push_str(&format!(": {next}"));
        cause = next.source();
    }
    text
}

impl Templates {
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self {
            directory: directory.into(),
        }
    }

    /// The template in force of a name: a replacement, or the mailer's
    /// own.
    pub fn text(&self, name: &str) -> Result<Option<String>, String> {
        let replaced = replacement(&self.directory, name).map_err(|error| explain(&error))?;
        Ok(replaced.or_else(|| own(name).map(str::to_string)))
    }

    /// The names in the directory that replace nothing: a misspelled
    /// one would otherwise go unnoticed. One used by another template
    /// is fine, so this is only worth mentioning.
    pub fn unknown(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.directory)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            // Kubernetes's own, in a mounted ConfigMap
            .filter(|name| !name.starts_with('.') && own(name).is_none())
            .collect();
        names.sort();
        names
    }

    /// An email's words, with any replacements, or why they can't be
    /// used.
    pub fn strictly(&self, message: &Message, brand: &Brand, to: &str) -> Result<Rendered, String> {
        render(Some(&self.directory), message, brand, to).map_err(|error| explain(&error))
    }

    /// An email's words: with any replacements, or the mailer's own
    /// when those can't be used.
    pub fn render(&self, message: &Message, brand: &Brand, to: &str) -> Result<Rendered, String> {
        self.strictly(message, brand, to).or_else(|why| {
            tracing::warn!(
                message = "a replaced template can't be used, so the mailer's own went out",
                email = message.name(),
                why
            );
            render(None, message, brand, to).map_err(|error| explain(&error))
        })
    }
}

fn render(directory: Option<&Path>, message: &Message, brand: &Brand, to: &str) -> Result<Rendered, minijinja::Error> {
    let mut environment = Environment::new();
    // A misspelled fact is a mistake to be told about, not a gap in
    // somebody's email
    environment.set_undefined_behavior(UndefinedBehavior::Strict);
    let directory = directory.map(Path::to_path_buf);
    environment.set_loader(move |name| {
        let replaced = match &directory {
            Some(directory) => replacement(directory, name)?,
            None => None,
        };
        Ok(replaced.or_else(|| own(name).map(str::to_string)))
    });
    let facts = minijinja::Value::from(minijinja::value::Serde(message.facts()));
    let context = context! {
        brand => context! { title => &brand.title, logo => &brand.logo },
        to => to,
        ..facts
    };
    let part = |kind: &str| {
        environment
            .get_template(&format!("{}.{kind}", message.name()))?
            .render(&context)
    };
    let subject = part("subject")?.split_whitespace().collect::<Vec<_>>().join(" ");
    if subject.is_empty() {
        return Err(minijinja::Error::new(
            minijinja::ErrorKind::InvalidOperation,
            format!("{}.subject is empty", message.name()),
        ));
    }
    Ok(Rendered {
        subject,
        text: part("txt")?,
        html: part("html")?,
    })
}

#[cfg(test)]
mod tests {
    use super::super::message::NAMES;
    use super::*;

    fn brand() -> Brand {
        Brand {
            title: "Example Cloud".into(),
            logo: None,
        }
    }

    /// A directory of this test's own, with these files in it.
    fn directory(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let directory = std::env::temp_dir().join(format!("cirrus-mailer-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        for (file, text) in files {
            fs::write(directory.join(file), text).unwrap();
        }
        directory
    }

    fn example() -> Message {
        Message::example("invitation").unwrap()
    }

    #[test]
    fn every_email_has_its_templates_and_says_what_it_should() {
        for name in NAMES {
            for kind in ["subject", "txt", "html"] {
                assert!(own(&format!("{name}.{kind}")).is_some(), "{name}.{kind}");
            }
        }
        let email = Templates::new("/nowhere")
            .strictly(&example(), &brand(), "ana@acme.example")
            .unwrap();
        assert_eq!(email.subject, "You're invited to Acme Ltd on Example Cloud");
        for part in [&email.text, &email.html] {
            for said in [
                "Acme Ltd",
                "Example Cloud",
                "an owner",
                "ana@acme.example",
                "31 January 2027",
                "itoken=example",
            ] {
                assert!(part.contains(said), "{said} in {part}");
            }
        }
    }

    #[test]
    fn a_logo_is_shown_when_there_is_one() {
        let render = |logo: Option<&str>| {
            let brand = Brand {
                logo: logo.map(str::to_string),
                ..brand()
            };
            Templates::new("/nowhere")
                .strictly(&example(), &brand, "a@b")
                .unwrap()
                .html
        };
        assert!(!render(None).contains("<img"));
        assert!(render(Some("https://example.test/logo.png")).contains("<img"));
    }

    #[test]
    fn a_title_cannot_bring_markup_with_it() {
        let brand = Brand {
            title: "<b>Cloud</b>".into(),
            logo: None,
        };
        let email = Templates::new("/nowhere").strictly(&example(), &brand, "a@b").unwrap();
        assert!(!email.html.contains("<b>Cloud"));
        // Nothing to escape for in the others, where it would show
        assert!(email.subject.contains("<b>Cloud</b>"));
        assert!(email.text.contains("<b>Cloud</b>"));
    }

    #[test]
    fn one_template_can_be_replaced_and_the_rest_kept() {
        let directory = directory("one", &[("invitation.subject", "Join {{ organization }}\n")]);
        let email = Templates::new(&directory)
            .strictly(&example(), &brand(), "a@b")
            .unwrap();
        assert_eq!(email.subject, "Join Acme Ltd");
        assert!(email.html.contains("an owner"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn one_that_cannot_be_used_does_not_stop_the_email() {
        for (name, broken) in [
            ("misspelled", "Join {{ organisation }}"),
            ("unfinished", "Join {% if %}"),
            ("empty", " \n"),
            ("outside", "{% include '../../etc/hostname' %}"),
        ] {
            let directory = directory(name, &[("invitation.subject", broken)]);
            let templates = Templates::new(&directory);
            let why = templates.strictly(&example(), &brand(), "a@b").unwrap_err();
            assert!(!why.is_empty());
            let email = templates.render(&example(), &brand(), "a@b").unwrap();
            assert_eq!(email.subject, "You're invited to Acme Ltd on Example Cloud");
            fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    fn a_name_that_replaces_nothing_is_noticed() {
        let directory = directory("unknown", &[("invite.html", ""), ("layout.html", "")]);
        assert_eq!(Templates::new(&directory).unknown(), ["invite.html"]);
        fs::remove_dir_all(directory).unwrap();
        assert!(Templates::new("/nowhere").unknown().is_empty());
    }
}
