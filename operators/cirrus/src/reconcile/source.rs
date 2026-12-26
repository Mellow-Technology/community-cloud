//! @file
//! Keeping up with the forge: the webhook that tells Cirrus about new
//! images, and a slow poll in case it doesn't.
//!
//! The webhook is the fast path, but webhooks get lost — Cirrus
//! restarting at the wrong moment, GitLab giving up after retries, a
//! hook deleted by someone tidying the project settings. So every ten
//! minutes the reconciler also asks for the newest successful
//! pipeline itself. The two meet in the same place: a Release in the
//! status, which the rollout acts on whichever found it.
//!
//! The poll is also how a new application finds what to run first:
//! one never checked is due at once, so its first rollout is the
//! newest release rather than `spec.image.tag`. Only a check that
//! worked counts as checked. One that failed — a bad token, GitLab
//! down — is tried again on the next pass rather than ten minutes
//! later, since until it works the application may be running a
//! stale tag.
//!
//! A pipeline that succeeded without publishing an image under the
//! tag `imageTag` makes is different: GitLab answered, and asking
//! again won't change what it says. It counts as checked, is reported
//! in `ReleaseChecked`, and doesn't stand in the way. The poll looks
//! past it to the newest pipeline that did publish one, so a pipeline
//! that only ran tests can't hold up the one before it.
//!
//! Each GitLab or GitHub webhook is registered with a token of its
//! own, kept in `<app>-cirrus-webhook`, so a request for one
//! application can't be forged by knowing another's. GitLab sends it
//! back as it is; GitHub signs each delivery with it.

use std::collections::BTreeMap;

use k8s_openapi::ByteString;
use k8s_openapi::api::core::v1::Secret;
use k8s_openapi::jiff::{SignedDuration, Timestamp};
use kube::Api;
use kube::api::{ObjectMeta, PostParams};

use super::postgres::{generate_password, secret_text};
use super::{Context, owner_reference};
use crate::crd::{ForgejoSource, GitHubSource, GitLabSource, Release, WebApplication, WebhookStatus, labels};
use crate::error::Result;
use crate::forge::{self, Lookup, provision};

// Slow enough to be no burden on GitLab across many applications;
// quick enough that a lost webhook costs minutes, not a day
pub const POLL_INTERVAL_MINUTES: i64 = 10;

// How many successful pipelines the poll looks through for one with an
// image. Each costs a registry lookup, and more than a few in a row
// without an image means imageTag is wrong rather than that some
// pipelines don't build.
pub const PIPELINES_LOOKED_AT: u8 = 5;

pub const WEBHOOK_TOKEN_KEY: &str = "token";

pub fn webhook_secret_name(name: &str) -> String {
    format!("{name}-cirrus-webhook")
}

/// What keeping up with the forge found this time.
#[derive(Default)]
pub struct SourceResult {
    pub webhook: Option<WebhookStatus>,
    pub webhook_problem: Option<String>,
    pub release: Option<Release>,
    // Set only when the forge was asked and answered
    pub checked_at: Option<String>,
    // A newer pipeline the check passed over, for having no image
    pub no_image: Option<String>,
    // Why the forge couldn't be asked, or didn't answer
    pub problem: Option<String>,
    // What kind of problem it was, for the metrics
    pub failing: Option<crate::metrics::Reason>,
    // When the forge may be asked again, while Cirrus is waiting out
    // a rate limit or a refused token (forge/pace.rs)
    pub waiting_until: Option<Timestamp>,
}

pub fn poll_due(last_checked: Option<&str>, now: Timestamp) -> bool {
    match last_checked.and_then(|text| text.parse::<Timestamp>().ok()) {
        Some(at) => now.duration_since(at) >= SignedDuration::from_mins(POLL_INTERVAL_MINUTES),
        None => true,
    }
}

/// The application's webhook token, made the first time it's needed.
pub async fn webhook_token(ctx: &Context, app: &WebApplication) -> Result<String> {
    let (namespace, name) = super::identity(app);
    let secrets = Api::<Secret>::namespaced(ctx.client.clone(), &namespace);
    let secret_name = webhook_secret_name(&name);
    if let Some(existing) = secrets.get_opt(&secret_name).await?
        && let Some(token) = secret_text(&existing, WEBHOOK_TOKEN_KEY)
    {
        return Ok(token);
    }
    let token = generate_password();
    let secret = Secret {
        metadata: ObjectMeta {
            name: Some(secret_name),
            namespace: Some(namespace),
            labels: Some(labels(&name)),
            owner_references: Some(vec![owner_reference(app)]),
            ..Default::default()
        },
        data: Some(BTreeMap::from([(
            WEBHOOK_TOKEN_KEY.to_string(),
            ByteString(token.clone().into_bytes()),
        )])),
        ..Default::default()
    };
    secrets.create(&PostParams::default(), &secret).await?;
    Ok(token)
}

pub async fn sync(ctx: &Context, app: &WebApplication) -> SourceResult {
    match (app.gitlab(), app.forgejo(), app.github()) {
        (Some(source), None, None) => sync_gitlab(ctx, app, source).await,
        (None, Some(source), None) => sync_forgejo(ctx, app, source).await,
        (None, None, Some(source)) => sync_github(ctx, app, source).await,
        (None, None, None) => SourceResult::default(),
        _ => SourceResult {
            problem: Some("spec.source names more than one forge; an application follows one".to_string()),
            ..Default::default()
        },
    }
}

async fn sync_gitlab(ctx: &Context, app: &WebApplication, source: &GitLabSource) -> SourceResult {
    let mut result = SourceResult::default();
    let (namespace, name) = super::identity(app);
    let status = app.status.clone().unwrap_or_default();

    let gitlab = match forge::gitlab_client(&ctx.client, app, source).await {
        Ok(gitlab) => gitlab,
        Err(error) => {
            result.problem = Some(error.to_string());
            result.webhook_problem = Some(error.to_string());
            return result;
        }
    };

    // The webhook, registered again only when its address changes
    match ctx.settings.webhook_url(&namespace, &name) {
        None => {
            result.webhook_problem = Some(
                "Cirrus has no public address (CIRRUS_WEBHOOK_BASE_URL), so new images are found by polling"
                    .to_string(),
            )
        }
        Some(url) if status.webhook.as_ref().is_some_and(|hook| hook.url == url) => {
            result.webhook = status.webhook.clone()
        }
        Some(url) => {
            let registered = async {
                let token = webhook_token(ctx, app).await?;
                gitlab.ensure_hook(&source.project, &url, &token).await
            };
            match registered.await {
                Ok(hook_id) => result.webhook = Some(WebhookStatus { hook_id, url }),
                Err(error) => result.webhook_problem = Some(error.to_string()),
            }
        }
    }

    // The poll
    let now = Timestamp::now();
    if poll_due(status.last_checked.as_deref(), now) {
        let known = status.release.as_ref().map(|release| release.commit.clone());
        let found = async {
            let pipelines = gitlab
                .successful_pipelines(&source.project, &source.git_ref, PIPELINES_LOOKED_AT)
                .await?;
            // Newest first, stopping at what's already running
            let mut passed_over = None;
            for pipeline in pipelines {
                if Some(&pipeline.sha) == known.as_ref() {
                    break;
                }
                match forge::release_for(&gitlab, app, source, &pipeline).await? {
                    Lookup::Release(release) => return Ok((Some(release), passed_over)),
                    Lookup::NoImage(why) => {
                        passed_over.get_or_insert(why);
                    }
                }
            }
            Ok::<_, crate::error::Error>((None, passed_over))
        };
        match found.await {
            Ok((release, passed_over)) => {
                result.no_image = passed_over.map(|why| match &release {
                    Some(release) => format!("{why}. Rolling out {} instead, the newest that has one", release.commit),
                    None => why,
                });
                result.release = release;
                result.checked_at = Some(now.to_string());
            }
            Err(error) => {
                result.failing = Some(crate::metrics::Reason::of(&error));
                result.problem = Some(error.to_string());
            }
        }
    }
    result.waiting_until = gitlab.waiting_until();
    result
}

/// Forgejo: its hook, and a poll of the branch's newest commits for
/// one with an image.
async fn sync_forgejo(ctx: &Context, app: &WebApplication, source: &ForgejoSource) -> SourceResult {
    let mut result = SourceResult::default();
    let (namespace, _) = super::identity(app);
    let status = app.status.clone().unwrap_or_default();

    let access = match forge::forgejo_client(&ctx.client, app, source).await {
        Ok(access) => access,
        Err(error) => {
            result.problem = Some(error.to_string());
            result.webhook_problem = Some(error.to_string());
            return result;
        }
    };

    // The hook. The cluster's own Forgejo has one on the namespace's
    // organization, made with the namespace's place there; any other
    // has one on the repository, made here.
    if access.builtin {
        result.webhook = builtin_hook(ctx, &namespace).await;
        if result.webhook.is_none() {
            result.webhook_problem = Some(format!(
                "{namespace}'s organization on Forgejo has no hook yet, so new images are found by polling; Cirrus \
                 makes one with the namespace's Forgejo capability ({}=\"true\")",
                provision::FORGEJO_LABEL
            ));
        }
    } else {
        match ctx.settings.forgejo_hook_url(&namespace, false) {
            None => {
                result.webhook_problem = Some(
                    "Cirrus has no public address (CIRRUS_WEBHOOK_BASE_URL), so new images are found by polling"
                        .to_string(),
                )
            }
            Some(url) if status.webhook.as_ref().is_some_and(|hook| hook.url == url) => {
                result.webhook = status.webhook.clone()
            }
            Some(url) => {
                let registered = async {
                    let secret = provision::webhook_secret(&ctx.client, &namespace).await?;
                    access.forgejo.ensure_repo_hook(&source.repository, &url, &secret).await
                };
                match registered.await {
                    Ok(hook_id) => result.webhook = Some(WebhookStatus { hook_id, url }),
                    Err(error) => result.webhook_problem = Some(error.to_string()),
                }
            }
        }
    }

    // The poll: the branch's newest commits, or the newest matching
    // tags, newest first, stopping at what's already running
    let now = Timestamp::now();
    if poll_due(status.last_checked.as_deref(), now) {
        let known = status.release.as_ref().map(|release| release.commit.clone());
        let found = async {
            let candidates = forge::forgejo_candidates(&access.forgejo, source, PIPELINES_LOOKED_AT).await?;
            let mut passed_over = None;
            for (git_ref, commit) in candidates {
                if Some(&commit) == known.as_ref() {
                    break;
                }
                match forge::forgejo_release(ctx, app, source, &commit, &git_ref).await? {
                    Lookup::Release(release) => return Ok((Some(release), passed_over)),
                    Lookup::NoImage(why) => {
                        passed_over.get_or_insert(why);
                    }
                }
            }
            Ok::<_, crate::error::Error>((None, passed_over))
        };
        match found.await {
            Ok((release, passed_over)) => {
                result.no_image = passed_over.map(|why| match &release {
                    Some(release) => format!("{why}. Rolling out {} instead, the newest that has one", release.commit),
                    None => why,
                });
                result.release = release;
                result.checked_at = Some(now.to_string());
            }
            Err(error) => {
                result.failing = Some(crate::metrics::Reason::of(&error));
                result.problem = Some(error.to_string());
            }
        }
    }
    result
}

/// GitHub: a hook on the repository, and a poll of the branch's
/// newest commits, or the newest matching tags, for one with an image.
async fn sync_github(ctx: &Context, app: &WebApplication, source: &GitHubSource) -> SourceResult {
    let mut result = SourceResult::default();
    let (namespace, name) = super::identity(app);
    let status = app.status.clone().unwrap_or_default();

    let github = match forge::github_client(&ctx.client, app, source).await {
        Ok(github) => github,
        Err(error) => {
            result.problem = Some(error.to_string());
            result.webhook_problem = Some(error.to_string());
            return result;
        }
    };

    // The hook, registered again only when its address changes
    match ctx.settings.github_hook_url(&namespace, &name) {
        None => {
            result.webhook_problem = Some(
                "Cirrus has no public address (CIRRUS_WEBHOOK_BASE_URL), so new images are found by polling"
                    .to_string(),
            )
        }
        Some(url) if status.webhook.as_ref().is_some_and(|hook| hook.url == url) => {
            result.webhook = status.webhook.clone()
        }
        Some(url) => {
            let registered = async {
                let secret = webhook_token(ctx, app).await?;
                github.ensure_hook(&source.repository, &url, &secret).await
            };
            match registered.await {
                Ok(hook_id) => result.webhook = Some(WebhookStatus { hook_id, url }),
                Err(error) => result.webhook_problem = Some(error.to_string()),
            }
        }
    }

    // The poll
    let now = Timestamp::now();
    if poll_due(status.last_checked.as_deref(), now) {
        let known = status.release.as_ref().map(|release| release.commit.as_str());
        match forge::github_newest(ctx, app, source, known, PIPELINES_LOOKED_AT).await {
            Ok(newest) => {
                result.no_image = newest.passed_over.map(|why| match &newest.release {
                    Some(release) => format!("{why}. Rolling out {} instead, the newest that has one", release.commit),
                    None => why,
                });
                result.release = newest.release;
                result.checked_at = Some(now.to_string());
            }
            Err(error) => {
                result.failing = Some(crate::metrics::Reason::of(&error));
                result.problem = Some(error.to_string());
            }
        }
    }
    result
}

/// The hook on a namespace's organization on the cluster's own
/// Forgejo, as recorded on the token's Secret when it was made.
async fn builtin_hook(ctx: &Context, namespace: &str) -> Option<WebhookStatus> {
    let secret = Api::<Secret>::namespaced(ctx.client.clone(), namespace)
        .get_opt(provision::CONNECTION_SECRET)
        .await
        .ok()??;
    let hook_id = secret
        .metadata
        .annotations
        .as_ref()?
        .get(provision::HOOK_ANNOTATION)?
        .parse()
        .ok()?;
    Some(WebhookStatus {
        hook_id,
        url: ctx.settings.forgejo_hook_url(namespace, true)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn polls_when_never_checked_or_stale() {
        let now = Timestamp::now();
        assert!(poll_due(None, now));
        assert!(poll_due(Some("not a time"), now));
        assert!(!poll_due(Some(&(now - SignedDuration::from_mins(2)).to_string()), now));
        assert!(poll_due(Some(&(now - SignedDuration::from_mins(11)).to_string()), now));
    }
}
