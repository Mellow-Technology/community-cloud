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
//!
//! The same Secret keeps the hook's path, the five random words that
//! are its address on Cirrus (../hook_path/mod.rs), made once like the
//! token. When the address a hook should have isn't the one in
//! `status.webhook`, the hook at the forge is changed in place rather
//! than a second one added: that's how the hooks made when addresses
//! named the namespace and application are moved to their new ones.

use std::collections::BTreeMap;

use k8s_openapi::ByteString;
use k8s_openapi::api::core::v1::Secret;
use k8s_openapi::jiff::{SignedDuration, Timestamp};
use kube::Api;
use kube::api::{ObjectMeta, Patch, PatchParams, PostParams};
use serde_json::json;

use super::postgres::{generate_password, secret_text};
use super::{Context, owner_reference};
use crate::crd::{ForgejoSource, GitHubSource, GitLabSource, Release, WebApplication, WebhookStatus, labels};
use crate::error::Result;
use crate::forge::{self, Lookup, Previous, provision};
use crate::hook_path;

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

// Said in WebhookRegistered when there's nowhere for a forge to send
// a hook
const NO_PUBLIC_ADDRESS: &str =
    "Cirrus has no public address (CIRRUS_WEBHOOK_BASE_URL), so new images are found by polling";

/// What an application's hook is registered with: the token the forge
/// proves itself with, and the path that is the hook's address.
pub struct HookCredentials {
    pub token: String,
    pub path: String,
}

/// The application's webhook token and path, each made the first time
/// it's needed and kept from then on. A Secret from before hooks had
/// paths is given one, with its token left as it is, as is one whose
/// path has lost its label.
///
/// @param ctx
/// @param app
/// @returns
pub async fn webhook_credentials(ctx: &Context, app: &WebApplication) -> Result<HookCredentials> {
    let (namespace, name) = super::identity(app);
    let secrets = Api::<Secret>::namespaced(ctx.client.clone(), &namespace);
    let secret_name = webhook_secret_name(&name);
    let existing = secrets.get_opt(&secret_name).await?;
    let token = existing
        .as_ref()
        .and_then(|secret| secret_text(secret, WEBHOOK_TOKEN_KEY))
        .filter(|token| !token.is_empty());
    if let (Some(existing), Some(token)) = (&existing, token) {
        if let Some(path) = hook_path::of(existing) {
            return Ok(HookCredentials { token, path });
        }
        // The path it has, if only the label was lost, so the address
        // the forge already sends to stays right
        let path = secret_text(existing, hook_path::KEY)
            .filter(|path| hook_path::well_formed(path))
            .unwrap_or_else(hook_path::generate);
        let patch = json!({
            "metadata": { "labels": { hook_path::LABEL: path } },
            "data": { hook_path::KEY: ByteString(path.clone().into_bytes()) },
        });
        secrets
            .patch(&secret_name, &PatchParams::default(), &Patch::Merge(patch))
            .await?;
        return Ok(HookCredentials { token, path });
    }
    let credentials = HookCredentials {
        token: generate_password(),
        path: hook_path::generate(),
    };
    let mut labels = labels(&name);
    labels.insert(hook_path::LABEL.to_string(), credentials.path.clone());
    let secret = Secret {
        metadata: ObjectMeta {
            name: Some(secret_name),
            namespace: Some(namespace),
            labels: Some(labels),
            owner_references: Some(vec![owner_reference(app)]),
            ..Default::default()
        },
        data: Some(BTreeMap::from([
            (
                WEBHOOK_TOKEN_KEY.to_string(),
                ByteString(credentials.token.clone().into_bytes()),
            ),
            (
                hook_path::KEY.to_string(),
                ByteString(credentials.path.clone().into_bytes()),
            ),
        ])),
        ..Default::default()
    };
    secrets.create(&PostParams::default(), &secret).await?;
    Ok(credentials)
}

// Where an application's own hook goes and what it's registered with,
// or None when Cirrus has no public address. The Secret is read on
// every pass rather than trusted to be as `status.webhook` left it:
// one deleted by hand is made again, with a new path, and the hook
// follows it.
async fn own_hook(ctx: &Context, app: &WebApplication) -> Result<Option<(String, String)>> {
    if ctx.settings.webhook_base_url.is_none() {
        return Ok(None);
    }
    let credentials = webhook_credentials(ctx, app).await?;
    Ok(ctx
        .settings
        .hook_url(&credentials.path)
        .map(|url| (url, credentials.token)))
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
    let status = app.status.clone().unwrap_or_default();

    let gitlab = match forge::gitlab_client(&ctx.client, app, source).await {
        Ok(gitlab) => gitlab,
        Err(error) => {
            result.problem = Some(error.to_string());
            result.webhook_problem = Some(error.to_string());
            return result;
        }
    };

    // The webhook, registered again only when its address changes,
    // and then by changing the hook it has
    match own_hook(ctx, app).await {
        Ok(None) => result.webhook_problem = Some(NO_PUBLIC_ADDRESS.to_string()),
        Ok(Some((url, _))) if status.webhook.as_ref().is_some_and(|hook| hook.url == url) => {
            result.webhook = status.webhook.clone()
        }
        Ok(Some((url, token))) => {
            let previous = Previous::recorded(status.webhook.as_ref());
            match gitlab.ensure_hook(&source.project, &url, &token, &previous).await {
                Ok(hook_id) => result.webhook = Some(WebhookStatus { hook_id, url }),
                Err(error) => result.webhook_problem = Some(error.to_string()),
            }
        }
        Err(error) => result.webhook_problem = Some(error.to_string()),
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
        // Signed with the namespace's secret and sent to the
        // namespace's path, which every application here on a Forgejo
        // elsewhere shares
        let hook = async {
            if ctx.settings.webhook_base_url.is_none() {
                return Ok::<_, crate::error::Error>(None);
            }
            let hook = provision::webhook_secret(&ctx.client, &namespace).await?;
            Ok(ctx.settings.hook_url(&hook.path).map(|url| (url, hook.secret)))
        };
        match hook.await {
            Ok(None) => result.webhook_problem = Some(NO_PUBLIC_ADDRESS.to_string()),
            Ok(Some((url, _))) if status.webhook.as_ref().is_some_and(|hook| hook.url == url) => {
                result.webhook = status.webhook.clone()
            }
            Ok(Some((url, secret))) => {
                let previous = Previous::recorded(status.webhook.as_ref());
                match access
                    .forgejo
                    .ensure_repo_hook(&source.repository, &url, &secret, &previous)
                    .await
                {
                    Ok(hook_id) => result.webhook = Some(WebhookStatus { hook_id, url }),
                    Err(error) => result.webhook_problem = Some(error.to_string()),
                }
            }
            Err(error) => result.webhook_problem = Some(error.to_string()),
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
    let status = app.status.clone().unwrap_or_default();

    let github = match forge::github_client(&ctx.client, app, source).await {
        Ok(github) => github,
        Err(error) => {
            result.problem = Some(error.to_string());
            result.webhook_problem = Some(error.to_string());
            return result;
        }
    };

    // The hook, registered again only when its address changes, and
    // then by changing the hook it has
    match own_hook(ctx, app).await {
        Ok(None) => result.webhook_problem = Some(NO_PUBLIC_ADDRESS.to_string()),
        Ok(Some((url, _))) if status.webhook.as_ref().is_some_and(|hook| hook.url == url) => {
            result.webhook = status.webhook.clone()
        }
        Ok(Some((url, secret))) => {
            let previous = Previous::recorded(status.webhook.as_ref());
            match github.ensure_hook(&source.repository, &url, &secret, &previous).await {
                Ok(hook_id) => result.webhook = Some(WebhookStatus { hook_id, url }),
                Err(error) => result.webhook_problem = Some(error.to_string()),
            }
        }
        Err(error) => result.webhook_problem = Some(error.to_string()),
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
/// Forgejo, as recorded on the token's Secret when it was made or
/// last moved: its id, and the address it was given. One recorded
/// without an address is from before hooks had paths and hasn't been
/// moved yet, so it's sending to an address that's gone, and isn't
/// reported as a hook.
async fn builtin_hook(ctx: &Context, namespace: &str) -> Option<WebhookStatus> {
    let secret = Api::<Secret>::namespaced(ctx.client.clone(), namespace)
        .get_opt(provision::CONNECTION_SECRET)
        .await
        .ok()??;
    let annotations = secret.metadata.annotations.as_ref()?;
    Some(WebhookStatus {
        hook_id: annotations.get(provision::HOOK_ANNOTATION)?.parse().ok()?,
        url: annotations.get(provision::HOOK_URL_ANNOTATION)?.clone(),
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
