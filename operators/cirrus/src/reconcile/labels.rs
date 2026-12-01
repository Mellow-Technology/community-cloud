//! @file
//! What an image says it needs, through its Dockerfile's LABELs, filled
//! in where the WebApplication says nothing (CC-56).
//!
//! ```dockerfile
//! LABEL technology.community-cloud.postgres="true" \
//!       technology.community-cloud.migrate="[\"bin/rails\",\"db:migrate\"]" \
//!       technology.community-cloud.health="/up"
//! ```
//!
//! - postgres, rabbitmq, bucket: "true" is the same as the field being
//!   in the spec with its defaults. Anything else asks for nothing.
//! - migrate: migrations.command, as a JSON array (exec form), or a
//!   string run with /bin/sh -c.
//! - health: healthCheck.path.
//! - connects: connections, to offerings found by the APIs they speak
//!   (ServiceOffering's apis) rather than by name. A comma separated
//!   list, each `name=api`, or `name=api+api` for one offering
//!   speaking both, or the API alone, which is then the name too:
//!
//!   ```dockerfile
//!   LABEL technology.community-cloud.connects="llm=openai.chat-completions+openai.embeddings, files=s3"
//!   ```
//!
//!   gives LLM_URL and FILES_URL and the rest of each connection's
//!   variables, from the offerings speaking those APIs.
//!
//! They're the same labels Meteorologist's MCP tools hand an agent to
//! write into a Dockerfile (ui/meteorologist/src/lib/webapp/labels.ts),
//! and the two change together.
//!
//! The rules:
//!
//! - The spec wins. A field it sets is used as it is, and a label for
//!   it is ignored. `spec.detect: false` ignores every label.
//! - Labels are read from the image being rolled out, before anything
//!   is provisioned for it, so a new image's database is there before
//!   its migrations run. They're read once per image, as the port is,
//!   since an image's config never changes under its digest.
//! - A service an image asked for stays asked for when a later image
//!   doesn't ask: taking a database away is a person's decision, made
//!   in the spec, never a side effect of a Dockerfile edit. The command
//!   and the path follow the image.
//! - What was filled in is in status.detected, with "image label" as
//!   its evidence, and the LabelsRead condition says what was used, or
//!   which labels it doesn't know.
//!
//! And for connects:
//!
//! - A connection the spec has by that name wins, whichever offering
//!   it's to.
//! - The offering is one the application may connect to: its own
//!   namespace's, or one shared with it. Exactly one has to speak every
//!   API asked for, or exactly one in its own namespace when others
//!   elsewhere do too. Otherwise nothing's connected and LabelsRead
//!   says why, so a person can connect one in the spec; it's looked
//!   for again each time the application is.
//! - Once chosen, an offering stays chosen while it's there and still
//!   speaks them, even when another that does comes along, so an
//!   application doesn't move between services by itself. Only when
//!   it's gone, or stops speaking them, is another chosen; with none
//!   to be had, the connection stays to the one it had, and says it's
//!   missing. Like a service, a connection stays once asked for.

use std::collections::BTreeMap;

use super::Context;
use crate::crd::{
    BucketSpec, ConnectionSpec, DetectedStatus, Detection, HealthCheckSpec, MigrationsSpec, PostgresSpec, RabbitMqSpec,
    WebApplication,
};
use crate::error::{Error, Result};
use crate::offerings::{ServiceOffering, is_api_name, may_connect};
use crate::registry::{ImageReference, Registry};

pub const PREFIX: &str = "technology.community-cloud.";
pub const EVIDENCE: &str = "image label";

const SERVICES: [&str; 3] = ["postgres", "rabbitmq", "bucket"];
const KNOWN: [&str; 6] = ["postgres", "rabbitmq", "bucket", "migrate", "health", "connects"];

// How a connection made from connects is named in status.detected:
// connections.<name>, with the offering as <namespace>/<name>
const CONNECTION_FIELD: &str = "connections.";

/// A connection an image asks for, by the APIs it's to speak.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Wanted {
    /// The connection's name, which its variables start with
    pub name: String,
    pub apis: Vec<String>,
}

/// An offering the application may connect to, and what it speaks.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Offered {
    pub namespace: String,
    pub name: String,
    pub apis: Vec<String>,
}

impl Offered {
    fn speaks(&self, apis: &[String]) -> bool {
        apis.iter().all(|api| self.apis.contains(api))
    }

    fn key(&self) -> String {
        format!("{}/{}", self.namespace, self.name)
    }
}

/// What an image's labels ask for.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Asked {
    pub services: Vec<String>,
    pub migrate: Option<Vec<String>>,
    pub health: Option<String>,
    pub connects: Vec<Wanted>,
    /// Labels under the prefix that aren't one of these
    pub unknown: Vec<String>,
    /// Labels it knows with a value it can't use, and why
    pub invalid: Vec<String>,
}

/// The labels under the prefix, from all an image's labels.
pub fn ours(labels: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    labels
        .iter()
        .filter(|(key, _)| key.starts_with(PREFIX))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

/// What labels ask for.
pub fn parse(labels: &BTreeMap<String, String>) -> Asked {
    let mut asked = Asked::default();
    for (key, value) in labels {
        let Some(name) = key.strip_prefix(PREFIX) else { continue };
        let value = value.trim();
        match name {
            service if SERVICES.contains(&service) => {
                if value.eq_ignore_ascii_case("true") {
                    asked.services.push(service.to_string());
                } else if !value.eq_ignore_ascii_case("false") {
                    asked
                        .invalid
                        .push(format!("{key} is \"{value}\", not \"true\" or \"false\""));
                }
            }
            "migrate" if value.starts_with('[') => match serde_json::from_str::<Vec<String>>(value) {
                Ok(command) if !command.is_empty() => asked.migrate = Some(command),
                _ => asked.invalid.push(format!("{key} isn't a JSON array of strings")),
            },
            "migrate" if !value.is_empty() => {
                asked.migrate = Some(vec!["/bin/sh".to_string(), "-c".to_string(), value.to_string()]);
            }
            "health" if value.starts_with('/') => asked.health = Some(value.to_string()),
            "connects" => match parse_connects(value) {
                Ok(connects) => asked.connects = connects,
                Err(problem) => asked.invalid.push(format!("{key} {problem}")),
            },
            "migrate" | "health" => asked.invalid.push(format!(
                "{key} {}",
                if name == "health" {
                    "isn't a path starting with /"
                } else {
                    "is empty"
                }
            )),
            _ => asked.unknown.push(key.clone()),
        }
    }
    asked
}

/// The connections a connects label asks for, or what's wrong with it.
pub fn parse_connects(value: &str) -> std::result::Result<Vec<Wanted>, String> {
    let mut connects: Vec<Wanted> = Vec::new();
    for entry in value.split(',').map(str::trim).filter(|entry| !entry.is_empty()) {
        let (name, apis) = match entry.split_once('=') {
            Some((name, apis)) => (name.trim(), apis),
            None => (entry, entry),
        };
        let apis: Vec<String> = apis.split('+').map(|api| api.trim().to_string()).collect();
        if let Some(bad) = apis.iter().find(|api| !is_api_name(api)) {
            return Err(format!(
                "has \"{bad}\", which isn't an API's name: lower case, dotted, such as openai.chat-completions"
            ));
        }
        let named = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
        if !named {
            return Err(format!(
                "has \"{name}\", which isn't a connection's name: letters, digits, - _ and ., starting with a letter"
            ));
        }
        if connects.iter().any(|each| each.name == name) {
            return Err(format!("names the connection {name} twice"));
        }
        connects.push(Wanted {
            name: name.to_string(),
            apis,
        });
    }
    if connects.is_empty() {
        return Err("is empty".to_string());
    }
    Ok(connects)
}

/// The offering a connection asking for `apis` is to, or why there
/// isn't one: exactly one that speaks them all, or exactly one of
/// those in the application's own namespace.
pub fn choose<'a>(
    apis: &[String],
    namespace: &str,
    offered: &'a [Offered],
) -> std::result::Result<&'a Offered, String> {
    let speaking: Vec<&Offered> = offered.iter().filter(|each| each.speaks(apis)).collect();
    let own: Vec<&Offered> = speaking
        .iter()
        .copied()
        .filter(|each| each.namespace == namespace)
        .collect();
    match (speaking.as_slice(), own.as_slice()) {
        ([only], _) | (_, [only]) => Ok(only),
        ([], _) => Err(format!(
            "nothing {namespace} may connect to speaks {}",
            apis.join(" and ")
        )),
        (several, _) => Err(format!(
            "{} offerings speak {} ({}), so which is a person's to say: connect one in the spec",
            several.len(),
            apis.join(" and "),
            several.iter().map(|each| each.key()).collect::<Vec<_>>().join(", ")
        )),
    }
}

/// Whether labels may fill anything in for this application.
pub fn enabled(app: &WebApplication) -> bool {
    app.spec.detect != Some(false)
}

/// The application as Cirrus runs it: its spec, with what the labels
/// ask for filled in where the spec says nothing, and what was filled
/// in.
///
/// `earlier` is what was filled in before, from other images: the
/// services and connections it carries stay. `offered` are the
/// offerings the application may connect to, for connects.
pub fn fill(app: &WebApplication, image: &str, asked: &Asked, earlier: &[Detection], offered: &[Offered]) -> Filled {
    let mut effective = app.clone();
    let mut applied = Vec::new();
    let mut unmatched = Vec::new();
    if !enabled(app) {
        return Filled {
            app: effective,
            applied,
            unmatched,
        };
    }
    let namespace = app.metadata.namespace.clone().unwrap_or_default();
    let spec = &mut effective.spec;

    for service in SERVICES {
        let before = earlier.iter().find(|each| each.field == service);
        let now = asked.services.iter().any(|each| each == service);
        let unset = match service {
            "postgres" => spec.postgres.is_none(),
            "rabbitmq" => spec.rabbitmq.is_none(),
            _ => spec.bucket.is_none(),
        };
        if !unset || (before.is_none() && !now) {
            continue;
        }
        match service {
            "postgres" => spec.postgres = Some(PostgresSpec::default()),
            "rabbitmq" => spec.rabbitmq = Some(RabbitMqSpec::default()),
            _ => spec.bucket = Some(BucketSpec::default()),
        }
        applied.push(Detection {
            field: service.to_string(),
            value: None,
            evidence: EVIDENCE.to_string(),
            // Where it was first asked for
            image: before.map_or_else(|| image.to_string(), |each| each.image.clone()),
            apis: Vec::new(),
        });
    }

    if let (None, Some(command)) = (&spec.migrations, &asked.migrate) {
        spec.migrations = Some(MigrationsSpec {
            command: command.clone(),
            ..MigrationsSpec::default()
        });
        applied.push(Detection {
            field: "migrations.command".to_string(),
            value: Some(serde_json::to_string(command).unwrap_or_default()),
            evidence: EVIDENCE.to_string(),
            image: image.to_string(),
            apis: Vec::new(),
        });
    }
    if let (None, Some(path)) = (&spec.health_check, &asked.health) {
        spec.health_check = Some(HealthCheckSpec { path: path.clone() });
        applied.push(Detection {
            field: "healthCheck.path".to_string(),
            value: Some(path.clone()),
            evidence: EVIDENCE.to_string(),
            image: image.to_string(),
            apis: Vec::new(),
        });
    }

    // Connections: those asked for now, then those asked for before
    let mut wanted: Vec<(Wanted, Option<&Detection>)> = asked
        .connects
        .iter()
        .map(|each| {
            let before = earlier
                .iter()
                .find(|detection| detection.field == format!("{CONNECTION_FIELD}{}", each.name));
            (each.clone(), before)
        })
        .collect();
    for before in earlier.iter().filter(|each| each.field.starts_with(CONNECTION_FIELD)) {
        let name = &before.field[CONNECTION_FIELD.len()..];
        if !wanted.iter().any(|(each, _)| each.name == name) {
            let apis = before.apis.clone();
            wanted.push((
                Wanted {
                    name: name.to_string(),
                    apis,
                },
                Some(before),
            ));
        }
    }
    for (each, before) in wanted {
        if spec.connections.iter().any(|connection| connection.name() == each.name) {
            continue;
        }
        let chosen_before = before
            .and_then(|before| before.value.as_deref())
            .and_then(|value| value.split_once('/'));
        // The one chosen before, while it still speaks them; or else a
        // new choice; or, with none to be had, the one chosen before,
        // whose connection then says what's wrong with it
        let still = chosen_before.and_then(|(offering_namespace, offering)| {
            offered
                .iter()
                .find(|candidate| candidate.namespace == offering_namespace && candidate.name == offering)
                .filter(|candidate| candidate.speaks(&each.apis))
        });
        let target = match (still, choose(&each.apis, &namespace, offered)) {
            (Some(still), _) => (still.namespace.clone(), still.name.clone()),
            (None, Ok(chosen)) => (chosen.namespace.clone(), chosen.name.clone()),
            (None, Err(problem)) => match chosen_before {
                Some((offering_namespace, offering)) => (offering_namespace.to_string(), offering.to_string()),
                None => {
                    unmatched.push(format!("the connection {}: {problem}", each.name));
                    continue;
                }
            },
        };
        spec.connections.push(ConnectionSpec {
            offering: target.1.clone(),
            namespace: (target.0 != namespace).then(|| target.0.clone()),
            name: (each.name != target.1).then(|| each.name.clone()),
            apis: each.apis.clone(),
        });
        applied.push(Detection {
            field: format!("{CONNECTION_FIELD}{}", each.name),
            value: Some(format!("{}/{}", target.0, target.1)),
            evidence: EVIDENCE.to_string(),
            image: before.map_or_else(|| image.to_string(), |before| before.image.clone()),
            apis: each.apis,
        });
    }

    Filled {
        app: effective,
        applied,
        unmatched,
    }
}

/// The application with what the labels fill in, what they filled in,
/// and the connections they asked for that couldn't be made, each
/// with why.
#[derive(Clone, Debug)]
pub struct Filled {
    pub app: WebApplication,
    pub applied: Vec<Detection>,
    pub unmatched: Vec<String>,
}

/// A sentence for the LabelsRead condition: what was used, or what's
/// wrong with the labels. The second is whether they're all good.
pub fn summary(asked: &Asked, applied: &[Detection], unmatched: &[String]) -> (bool, String) {
    let mut problems = Vec::new();
    if !asked.unknown.is_empty() {
        problems.push(format!(
            "{} {} a label Cirrus doesn't know (it knows {})",
            asked.unknown.join(", "),
            if asked.unknown.len() == 1 { "isn't" } else { "aren't" },
            KNOWN.map(|name| format!("{PREFIX}{name}")).join(", ")
        ));
    }
    problems.extend(asked.invalid.iter().cloned());
    problems.extend(unmatched.iter().cloned());
    if !problems.is_empty() {
        return (false, problems.join("; "));
    }
    if applied.is_empty() {
        return (
            true,
            "the image's labels fill in nothing the spec doesn't already say".to_string(),
        );
    }
    let fields: Vec<&str> = applied.iter().map(|each| each.field.as_str()).collect();
    (true, format!("from the image's labels: {}", fields.join(", ")))
}

/// The offerings an application connects to, as (namespace, name):
/// those in its spec, and those its image's labels connected it to,
/// as status.detected has them.
pub fn connected_offerings(app: &WebApplication) -> Vec<(String, String)> {
    let namespace = app.metadata.namespace.clone().unwrap_or_default();
    let mut found: Vec<(String, String)> = app
        .spec
        .connections
        .iter()
        .map(|connection| {
            (
                connection.namespace.clone().unwrap_or_else(|| namespace.clone()),
                connection.offering.clone(),
            )
        })
        .collect();
    let detected = app.status.as_ref().and_then(|status| status.detected.as_ref());
    for detection in detected.map(|each| each.applied.as_slice()).unwrap_or_default() {
        if detection.field.starts_with(CONNECTION_FIELD)
            && let Some((offering_namespace, offering)) =
                detection.value.as_deref().and_then(|value| value.split_once('/'))
        {
            found.push((offering_namespace.to_string(), offering.to_string()));
        }
    }
    found
}

/// The reason LabelsRead gives when a connection the labels ask for has
/// no offering to be made to.
pub const NO_OFFERING: &str = "NoOffering";

/// The applications that an offering may be the missing one for: those
/// whose labels found no offering for a connection, in a namespace it's
/// offered to.
pub fn waiting_for(
    apps: &[std::sync::Arc<WebApplication>],
    offering: &ServiceOffering,
) -> Vec<kube::runtime::reflector::ObjectRef<WebApplication>> {
    let Some(offering_namespace) = offering.metadata.namespace.as_deref() else {
        return Vec::new();
    };
    apps.iter()
        .filter(|app| {
            let namespace = app.metadata.namespace.as_deref().unwrap_or_default();
            may_connect(offering_namespace, &offering.spec.share_with, namespace)
                && app.status.as_ref().is_some_and(|status| {
                    status.conditions.iter().any(|condition| {
                        condition.type_ == crate::conditions::LABELS_READ && condition.reason == NO_OFFERING
                    })
                })
        })
        .map(|app| kube::runtime::reflector::ObjectRef::from_obj(app.as_ref()))
        .collect()
}

/// Whether filling in needs the offerings: when connects asks for
/// connections, or connections were made from it before.
pub fn needs_offerings(asked: &Asked, earlier: &[Detection]) -> bool {
    !asked.connects.is_empty() || earlier.iter().any(|each| each.field.starts_with(CONNECTION_FIELD))
}

/// The offerings an application in `namespace` may connect to, with
/// what each speaks.
pub async fn offered(ctx: &Context, namespace: &str) -> Result<Vec<Offered>> {
    let offerings = kube::Api::<ServiceOffering>::all(ctx.client.clone())
        .list(&kube::api::ListParams::default())
        .await?;
    Ok(offerings
        .items
        .into_iter()
        .filter_map(|offering| {
            let offering_namespace = offering.metadata.namespace.clone()?;
            may_connect(&offering_namespace, &offering.spec.share_with, namespace).then(|| Offered {
                namespace: offering_namespace,
                name: offering.metadata.name.clone().unwrap_or_default(),
                apis: offering.spec.apis.iter().map(|api| api.name.clone()).collect(),
            })
        })
        .collect())
}

/// The image's labels under the prefix, from an earlier pass when it
/// was the same image, or else from its registry.
pub async fn read(
    ctx: &Context,
    app: &WebApplication,
    image: &str,
    earlier: Option<&DetectedStatus>,
) -> Result<std::result::Result<BTreeMap<String, String>, String>> {
    if let Some(earlier) = earlier.filter(|earlier| earlier.image == image) {
        return Ok(Ok(earlier.labels.clone()));
    }
    let reference = match ImageReference::parse(image) {
        Ok(reference) => reference,
        Err(error) => return Ok(Err(error.to_string())),
    };
    let credentials = super::port::credentials(ctx, app, &reference.registry).await?;
    match Registry::new(reference, credentials).labels().await {
        Ok(labels) => Ok(Ok(ours(&labels))),
        Err(Error::Registry(problem)) => Ok(Err(format!(
            "couldn't read the labels of {image}, so what they filled in before stands until it can: {problem}"
        ))),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::WebApplicationSpec;

    fn labels(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (format!("{PREFIX}{key}"), value.to_string()))
            .collect()
    }

    fn app(spec: serde_json::Value) -> WebApplication {
        let mut spec = spec;
        spec["image"] = serde_json::json!({"repository": "shop"});
        WebApplication::new("shop", serde_json::from_value::<WebApplicationSpec>(spec).unwrap())
    }

    #[test]
    fn reads_what_the_labels_ask_for() {
        let asked = parse(&labels(&[
            ("postgres", "true"),
            ("rabbitmq", "false"),
            ("migrate", r#"["bin/rails", "db:migrate"]"#),
            ("health", "/up"),
        ]));
        assert_eq!(asked.services, vec!["postgres".to_string()]);
        assert_eq!(asked.migrate, Some(vec!["bin/rails".into(), "db:migrate".into()]));
        assert_eq!(asked.health.as_deref(), Some("/up"));
        assert!(asked.unknown.is_empty() && asked.invalid.is_empty());
    }

    #[test]
    fn a_migrate_string_runs_in_a_shell() {
        let asked = parse(&labels(&[("migrate", "npm run migrate && echo done")]));
        assert_eq!(
            asked.migrate,
            Some(vec![
                "/bin/sh".into(),
                "-c".into(),
                "npm run migrate && echo done".into()
            ])
        );
    }

    #[test]
    fn says_what_it_doesnt_know_or_cant_use() {
        let asked = parse(&labels(&[("redis", "true"), ("postgres", "yes"), ("health", "up")]));
        assert_eq!(asked.unknown, vec![format!("{PREFIX}redis")]);
        assert_eq!(asked.invalid.len(), 2);
        let (ok, message) = summary(&asked, &[], &[]);
        assert!(!ok);
        assert!(message.contains("redis"));
    }

    #[test]
    fn other_labels_are_left_alone() {
        let all = BTreeMap::from([
            ("org.opencontainers.image.source".to_string(), "x".to_string()),
            (format!("{PREFIX}postgres"), "true".to_string()),
        ]);
        assert_eq!(ours(&all).len(), 1);
    }

    #[test]
    fn labels_fill_in_what_the_spec_leaves_out() {
        let asked = parse(&labels(&[
            ("postgres", "true"),
            ("migrate", r#"["migrate"]"#),
            ("health", "/up"),
        ]));
        let Filled {
            app: effective,
            applied,
            ..
        } = fill(&app(serde_json::json!({})), "shop:1", &asked, &[], &[]);
        assert!(effective.spec.postgres.is_some());
        assert_eq!(effective.spec.migrations.unwrap().command, vec!["migrate".to_string()]);
        assert_eq!(effective.spec.health_check.unwrap().path, "/up");
        assert_eq!(
            applied.iter().map(|each| each.field.as_str()).collect::<Vec<_>>(),
            vec!["postgres", "migrations.command", "healthCheck.path"]
        );
        assert!(
            applied
                .iter()
                .all(|each| each.evidence == "image label" && each.image == "shop:1")
        );
    }

    #[test]
    fn the_spec_wins() {
        let asked = parse(&labels(&[("migrate", r#"["from-label"]"#), ("health", "/label")]));
        let spec = app(serde_json::json!({
            "migrations": {"command": ["from-spec"]},
            "healthCheck": {"path": "/spec"},
        }));
        let Filled {
            app: effective,
            applied,
            ..
        } = fill(&spec, "shop:1", &asked, &[], &[]);
        assert_eq!(
            effective.spec.migrations.unwrap().command,
            vec!["from-spec".to_string()]
        );
        assert_eq!(effective.spec.health_check.unwrap().path, "/spec");
        assert!(applied.is_empty());
    }

    #[test]
    fn detect_false_ignores_every_label() {
        let asked = parse(&labels(&[("postgres", "true")]));
        let Filled {
            app: effective,
            applied,
            ..
        } = fill(&app(serde_json::json!({"detect": false})), "shop:1", &asked, &[], &[]);
        assert!(effective.spec.postgres.is_none());
        assert!(applied.is_empty());
    }

    #[test]
    fn a_service_stays_when_a_later_image_stops_asking() {
        let first = parse(&labels(&[("postgres", "true"), ("health", "/up")]));
        let Filled {
            app: _,
            applied: earlier,
            ..
        } = fill(&app(serde_json::json!({})), "shop:1", &first, &[], &[]);
        let Filled {
            app: effective,
            applied,
            ..
        } = fill(&app(serde_json::json!({})), "shop:2", &Asked::default(), &earlier, &[]);
        assert!(effective.spec.postgres.is_some());
        // The path follows the image
        assert!(effective.spec.health_check.is_none());
        assert_eq!(applied[0].image, "shop:1");
    }

    fn offered(namespace: &str, name: &str, apis: &[&str]) -> Offered {
        Offered {
            namespace: namespace.into(),
            name: name.into(),
            apis: apis.iter().map(|api| api.to_string()).collect(),
        }
    }

    fn in_team(spec: serde_json::Value) -> WebApplication {
        let mut app = app(spec);
        app.metadata.namespace = Some("team".into());
        app
    }

    #[test]
    fn connects_names_connections_and_the_apis_each_needs() {
        let asked = parse(&labels(&[(
            "connects",
            "llm=openai.chat-completions+openai.embeddings, files = s3, rerank",
        )]));
        assert!(asked.invalid.is_empty(), "{:?}", asked.invalid);
        assert_eq!(
            asked.connects,
            vec![
                Wanted {
                    name: "llm".into(),
                    apis: vec!["openai.chat-completions".into(), "openai.embeddings".into()]
                },
                Wanted {
                    name: "files".into(),
                    apis: vec!["s3".into()]
                },
                Wanted {
                    name: "rerank".into(),
                    apis: vec!["rerank".into()]
                },
            ]
        );
    }

    #[test]
    fn connects_says_whats_wrong_with_it() {
        for (value, problem) in [
            ("llm=OpenAI", "isn't an API's name"),
            ("9llm=s3", "isn't a connection's name"),
            ("a=s3, a=mcp", "twice"),
            (" , ", "is empty"),
        ] {
            let asked = parse(&labels(&[("connects", value)]));
            assert!(asked.connects.is_empty());
            assert!(asked.invalid[0].contains(problem), "{value}: {:?}", asked.invalid);
        }
    }

    #[test]
    fn connects_to_the_one_offering_that_speaks_it() {
        let asked = parse(&labels(&[("connects", "llm=openai.chat-completions")]));
        let offered = [
            offered("cc-ai", "models", &["openai.chat-completions", "rerank"]),
            offered("team", "search", &["openapi"]),
        ];
        let filled = fill(&in_team(serde_json::json!({})), "shop:1", &asked, &[], &offered);
        assert_eq!(
            filled.app.spec.connections,
            vec![ConnectionSpec {
                offering: "models".into(),
                namespace: Some("cc-ai".into()),
                name: Some("llm".into()),
                apis: vec!["openai.chat-completions".into()],
            }]
        );
        assert_eq!(filled.applied[0].field, "connections.llm");
        assert_eq!(filled.applied[0].value.as_deref(), Some("cc-ai/models"));
        assert!(filled.unmatched.is_empty());
    }

    #[test]
    fn among_several_only_its_own_namespaces_one_is_chosen() {
        let asked = parse(&labels(&[("connects", "s3")]));
        let shared = offered("cc-office", "files", &["s3"]);
        let own = offered("team", "uploads", &["s3"]);
        let filled = fill(
            &in_team(serde_json::json!({})),
            "shop:1",
            &asked,
            &[],
            &[shared.clone(), own],
        );
        // Named for the API, and in its own namespace
        assert_eq!(filled.app.spec.connections[0].offering, "uploads");
        assert_eq!(filled.app.spec.connections[0].namespace, None);
        assert_eq!(filled.app.spec.connections[0].name(), "s3");

        let elsewhere = offered("cc-ai", "more-files", &["s3"]);
        let filled = fill(
            &in_team(serde_json::json!({})),
            "shop:1",
            &asked,
            &[],
            &[shared, elsewhere],
        );
        assert!(filled.app.spec.connections.is_empty());
        assert!(filled.unmatched[0].contains("2 offerings speak s3 (cc-office/files, cc-ai/more-files)"));
        let (ok, message) = summary(&asked, &filled.applied, &filled.unmatched);
        assert!(!ok);
        assert!(message.contains("the connection s3"));
    }

    #[test]
    fn nothing_is_connected_when_nothing_speaks_it() {
        let asked = parse(&labels(&[("connects", "llm=openai.responses")]));
        let filled = fill(
            &in_team(serde_json::json!({})),
            "shop:1",
            &asked,
            &[],
            &[offered("cc-ai", "models", &["openai.chat-completions"])],
        );
        assert!(filled.app.spec.connections.is_empty());
        assert!(filled.unmatched[0].contains("nothing team may connect to speaks openai.responses"));
    }

    #[test]
    fn a_connection_the_spec_names_wins() {
        let asked = parse(&labels(&[("connects", "llm=openai.chat-completions")]));
        let spec = in_team(serde_json::json!({"connections": [{"offering": "other", "name": "llm"}]}));
        let filled = fill(
            &spec,
            "shop:1",
            &asked,
            &[],
            &[offered("cc-ai", "models", &["openai.chat-completions"])],
        );
        assert_eq!(filled.app.spec.connections.len(), 1);
        assert_eq!(filled.app.spec.connections[0].offering, "other");
        assert!(filled.applied.is_empty());
    }

    #[test]
    fn the_offering_chosen_stays_chosen() {
        let asked = parse(&labels(&[("connects", "llm=openai.chat-completions")]));
        let models = offered("cc-ai", "models", &["openai.chat-completions"]);
        let earlier = fill(
            &in_team(serde_json::json!({})),
            "shop:1",
            &asked,
            &[],
            std::slice::from_ref(&models),
        )
        .applied;

        // Another comes along: still the first
        let newer = offered("team", "newer", &["openai.chat-completions"]);
        let filled = fill(
            &in_team(serde_json::json!({})),
            "shop:2",
            &asked,
            &earlier,
            &[models.clone(), newer.clone()],
        );
        assert_eq!(filled.app.spec.connections[0].offering, "models");
        assert_eq!(filled.applied[0].image, "shop:1");

        // A later image that stops asking keeps it
        let filled = fill(
            &in_team(serde_json::json!({})),
            "shop:3",
            &Asked::default(),
            &earlier,
            &[models],
        );
        assert_eq!(filled.app.spec.connections[0].offering, "models");
        assert_eq!(
            filled.app.spec.connections[0].apis,
            vec!["openai.chat-completions".to_string()]
        );

        // Gone, with another to be had: that one
        let filled = fill(&in_team(serde_json::json!({})), "shop:4", &asked, &earlier, &[newer]);
        assert_eq!(filled.app.spec.connections[0].offering, "newer");

        // Gone, with none: the old one, which says it's missing
        let filled = fill(&in_team(serde_json::json!({})), "shop:5", &asked, &earlier, &[]);
        assert_eq!(filled.app.spec.connections[0].offering, "models");
        assert!(filled.unmatched.is_empty());
    }

    #[test]
    fn the_offerings_connected_include_those_the_labels_made() {
        let mut app = in_team(serde_json::json!({"connections": [{"offering": "search"}]}));
        app.status = Some(crate::crd::WebApplicationStatus {
            detected: Some(DetectedStatus {
                image: "shop:1".into(),
                labels: BTreeMap::new(),
                applied: vec![Detection {
                    field: "connections.llm".into(),
                    value: Some("cc-ai/models".into()),
                    evidence: EVIDENCE.into(),
                    image: "shop:1".into(),
                    apis: vec!["openai.chat-completions".into()],
                }],
            }),
            ..Default::default()
        });
        assert_eq!(
            connected_offerings(&app),
            vec![
                ("team".to_string(), "search".to_string()),
                ("cc-ai".to_string(), "models".to_string())
            ]
        );
    }
}
