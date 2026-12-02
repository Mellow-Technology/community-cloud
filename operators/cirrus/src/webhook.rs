//! @file
//! The HTTP side of Cirrus: forge webhooks, and health checks.
//!
//! GitLab's hooks are one per application, at
//! `/hooks/gitlab/<namespace>/<name>`, each with a token of its own.
//! Forgejo's are one per namespace, at `/hooks/forgejo/<namespace>`,
//! signed with the namespace's secret: an image pushed to Forgejo's
//! registry is matched to the namespace's applications by repository,
//! and to a commit on each one's branch by its tag (see the bottom of
//! this file, and ../forge/forgejo.rs).
//!
//! A webhook does as little as it can. It checks the request came
//! from the forge, decides whether the pipeline is one to roll out,
//! works out which image that pipeline published, and records it as
//! the application's release. The rollout itself — migrations, the
//! Deployment — is left to the reconciler, which the status change
//! wakes. That keeps one place deciding what runs, and lets GitLab
//! have its answer well inside its ten-second timeout.
//!
//! Each application has its own address and its own token, so the
//! token is checked against that application's Secret, in constant
//! time. Anything that isn't a successful pipeline on the tracked ref
//! is acknowledged and ignored: GitLab disables a hook that keeps
//! failing, and an ignored event isn't a failure.

use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use kube::Api;
use kube::api::{Patch, PatchParams};
use serde::Deserialize;
use serde_json::json;
use subtle::ConstantTimeEq;

use crate::crd::{GitLabSource, WebApplication};
use crate::forge::gitlab::Pipeline;
use crate::forge::provision::{WEBHOOK_KEY, WEBHOOK_SECRET};
use crate::forge::{self, Lookup};
use crate::reconcile::Context;
use crate::reconcile::source::PIPELINES_LOOKED_AT;
use crate::reconcile::source::{WEBHOOK_TOKEN_KEY, webhook_secret_name};
use sha2::{Digest, Sha256};

#[derive(Debug, Deserialize)]
pub struct PipelineEvent {
    pub object_attributes: PipelineAttributes,
}

#[derive(Debug, Deserialize)]
pub struct PipelineAttributes {
    pub id: u64,
    pub status: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub sha: String,
}

pub fn router(ctx: Arc<Context>) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(|| async { "ok" }))
        .route("/hooks/gitlab/{namespace}/{name}", post(gitlab))
        .route("/hooks/forgejo/{namespace}", post(forgejo))
        .with_state(ctx)
}

pub fn token_matches(given: &str, expected: &str) -> bool {
    !expected.is_empty() && bool::from(given.as_bytes().ct_eq(expected.as_bytes()))
}

/// The pipeline to roll out, if this event is a successful one on the
/// tracked ref.
pub fn pipeline_to_roll_out(event: &str, body: &[u8], source: &GitLabSource) -> Result<Option<Pipeline>, String> {
    if event != "Pipeline Hook" {
        return Ok(None);
    }
    let pipeline: PipelineEvent = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    let attributes = pipeline.object_attributes;
    Ok(
        (attributes.status == "success" && attributes.git_ref == source.git_ref).then_some(Pipeline {
            id: attributes.id,
            sha: attributes.sha,
            git_ref: attributes.git_ref,
            status: attributes.status,
        }),
    )
}

async fn gitlab(
    State(ctx): State<Arc<Context>>,
    Path((namespace, name)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, String) {
    let header = |key: &str| {
        headers
            .get(key)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string()
    };

    let apps = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace);
    // A 5xx when Kubernetes can't be asked, so GitLab retries; a 404
    // only when the application really isn't there
    let app = match apps.get_opt(&name).await {
        Ok(Some(app)) => app,
        Ok(None) => return (StatusCode::NOT_FOUND, "no such application".to_string()),
        Err(error) => {
            tracing::warn!(%namespace, %name, %error, "couldn't read the application");
            return (StatusCode::SERVICE_UNAVAILABLE, "try again later".to_string());
        }
    };
    let Some(source) = app.gitlab() else {
        return (
            StatusCode::NOT_FOUND,
            "this application has no GitLab source".to_string(),
        );
    };

    let expected = forge::read_secret_key(&ctx.client, &namespace, &webhook_secret_name(&name), WEBHOOK_TOKEN_KEY)
        .await
        .unwrap_or_default();
    if !token_matches(&header("X-Gitlab-Token"), &expected) {
        return (StatusCode::UNAUTHORIZED, "wrong token".to_string());
    }

    let pipeline = match pipeline_to_roll_out(&header("X-Gitlab-Event"), &body, source) {
        Ok(Some(pipeline)) => pipeline,
        Ok(None) => return (StatusCode::OK, "ignored".to_string()),
        Err(error) => return (StatusCode::BAD_REQUEST, error),
    };

    let release = async {
        let gitlab = forge::gitlab_client(&ctx.client, &app, source).await?;
        forge::release_for(&gitlab, &app, source, &pipeline).await
    };
    let release = match release.await {
        Ok(Lookup::Release(release)) => release,
        // Answered as handled: GitLab sending it again won't put the
        // image in the registry, and GitLab disables hooks that keep
        // failing. The poll reports it in ReleaseChecked.
        Ok(Lookup::NoImage(why)) => {
            tracing::warn!(%namespace, %name, %why, "the pipeline published no image to roll out");
            return (StatusCode::OK, format!("nothing to roll out: {why}"));
        }
        Err(error) => {
            tracing::warn!(%namespace, %name, %error, "couldn't work out the pipeline's image");
            return (StatusCode::BAD_GATEWAY, error.to_string());
        }
    };

    let patch = json!({ "status": { "release": release } });
    if let Err(error) = apps
        .patch_status(&name, &PatchParams::default(), &Patch::Merge(patch))
        .await
    {
        return (StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    tracing::info!(%namespace, %name, image = %release.reference(), "new release");
    (StatusCode::OK, format!("rolling out {}", release.reference()))
}

// ---- Forgejo ----

/// An image pushed to Forgejo's registry: its owner, its name under
/// the owner, and its tag.
#[derive(Debug, PartialEq)]
pub struct Pushed {
    pub owner: String,
    pub name: String,
    pub tag: String,
}

#[derive(Deserialize)]
struct PackageEvent {
    action: String,
    package: PackagePayload,
}

#[derive(Deserialize)]
struct PackagePayload {
    #[serde(rename = "type")]
    kind: String,
    name: String,
    version: String,
    owner: PackageOwner,
}

#[derive(Deserialize)]
struct PackageOwner {
    login: String,
}

/// The image this event says was pushed, if it's a container image
/// being added.
pub fn image_pushed(event: &str, body: &[u8]) -> Result<Option<Pushed>, String> {
    if event != "package" {
        return Ok(None);
    }
    let event: PackageEvent = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    Ok(
        (event.action == "created" && event.package.kind == "container").then_some(Pushed {
            owner: event.package.owner.login,
            name: event.package.name,
            tag: event.package.version,
        }),
    )
}

/// Whether an image repository, registry/owner/name, is the one
/// pushed. Forgejo's owners are case-insensitive; registries lower-case
/// them.
pub fn is_pushed_repository(repository: &str, pushed: &Pushed) -> bool {
    let path = repository.split_once('/').map(|(_, path)| path).unwrap_or_default();
    path.eq_ignore_ascii_case(&format!("{}/{}", pushed.owner, pushed.name))
}

/// HMAC-SHA256, as hex: what Forgejo signs a hook's body with.
pub fn sign(secret: &[u8], body: &[u8]) -> String {
    const BLOCK: usize = 64;
    let mut key = [0u8; BLOCK];
    if secret.len() > BLOCK {
        key[..32].copy_from_slice(&Sha256::digest(secret));
    } else {
        key[..secret.len()].copy_from_slice(secret);
    }
    let pad = |byte: u8| key.iter().map(|k| k ^ byte).collect::<Vec<u8>>();
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(body).finalize();
    let outer = Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize();
    outer.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn forgejo(
    State(ctx): State<Arc<Context>>,
    Path(namespace): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, String) {
    let header = |key: &str| {
        headers
            .get(key)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string()
    };

    let secret = forge::read_secret_key(&ctx.client, &namespace, WEBHOOK_SECRET, WEBHOOK_KEY)
        .await
        .unwrap_or_default();
    if !token_matches(&header("X-Forgejo-Signature"), &sign(secret.as_bytes(), &body)) || secret.is_empty() {
        return (StatusCode::UNAUTHORIZED, "wrong signature".to_string());
    }

    let pushed = match image_pushed(&header("X-Forgejo-Event-Type"), &body) {
        Ok(Some(pushed)) => pushed,
        Ok(None) => return (StatusCode::OK, "ignored".to_string()),
        Err(error) => return (StatusCode::BAD_REQUEST, error),
    };

    let apps = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace);
    let listed = match apps.list(&Default::default()).await {
        Ok(listed) => listed.items,
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't list the applications");
            return (StatusCode::SERVICE_UNAVAILABLE, "try again later".to_string());
        }
    };

    let mut rolled = Vec::new();
    for app in listed {
        let Some(source) = app.forgejo() else { continue };
        if !is_pushed_repository(&app.spec.image.repository, &pushed) {
            continue;
        }
        let name = app.metadata.name.clone().unwrap_or_default();
        // The commit this image is for: among the newest on its branch,
        // or the newest tags it follows
        let release = async {
            let access = forge::forgejo_client(&ctx.client, &app, source).await?;
            let candidates = forge::forgejo_candidates(&access.forgejo, source, PIPELINES_LOOKED_AT).await?;
            let Some((git_ref, commit)) = candidates
                .into_iter()
                .find(|(git_ref, commit)| forge::forgejo_tags(source, commit, git_ref).contains(&pushed.tag))
            else {
                return Ok::<_, crate::error::Error>(None);
            };
            match forge::forgejo_release(&ctx, &app, source, &commit, &git_ref).await? {
                Lookup::Release(release) => Ok(Some(release)),
                Lookup::NoImage(_) => Ok(None),
            }
        };
        match release.await {
            Ok(Some(release)) => {
                let patch = json!({ "status": { "release": release } });
                match apps
                    .patch_status(&name, &PatchParams::default(), &Patch::Merge(patch))
                    .await
                {
                    Ok(_) => {
                        tracing::info!(%namespace, %name, image = %release.reference(), "new release");
                        rolled.push(name);
                    }
                    Err(error) => tracing::warn!(%namespace, %name, %error, "couldn't record the release"),
                }
            }
            // A tag for another branch, or not a commit's at all
            Ok(None) => {}
            Err(error) => tracing::warn!(%namespace, %name, %error, "couldn't work out the pushed image's commit"),
        }
    }
    if rolled.is_empty() {
        (StatusCode::OK, "nothing to roll out".to_string())
    } else {
        (StatusCode::OK, format!("rolling out {}", rolled.join(", ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package_event(action: &str, kind: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "action": action,
            "package": {
                "type": kind, "name": "shop", "version": "01234567",
                "owner": {"login": "Team-A"}
            }
        }))
        .unwrap()
    }

    #[test]
    fn takes_container_images_being_pushed() {
        assert_eq!(
            image_pushed("package", &package_event("created", "container")),
            Ok(Some(Pushed {
                owner: "Team-A".into(),
                name: "shop".into(),
                tag: "01234567".into()
            }))
        );
        assert_eq!(
            image_pushed("package", &package_event("deleted", "container")),
            Ok(None)
        );
        assert_eq!(image_pushed("package", &package_event("created", "npm")), Ok(None));
        assert_eq!(image_pushed("push", b"{}"), Ok(None));
        assert!(image_pushed("package", b"not json").is_err());
    }

    #[test]
    fn matches_the_repository_by_owner_and_name() {
        let pushed = Pushed {
            owner: "Team-A".into(),
            name: "shop/web".into(),
            tag: "x".into(),
        };
        assert!(is_pushed_repository("git.example.org/team-a/shop/web", &pushed));
        assert!(!is_pushed_repository("git.example.org/team-a/shop", &pushed));
        assert!(!is_pushed_repository("git.example.org/team-b/shop/web", &pushed));
    }

    #[test]
    fn signs_as_hmac_sha256() {
        // RFC 4231, test case 2
        assert_eq!(
            sign(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    fn source() -> GitLabSource {
        GitLabSource {
            project: "acme/shop".into(),
            git_ref: "main".into(),
            ..Default::default()
        }
    }

    fn pipeline(status: &str, git_ref: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "object_kind": "pipeline",
            "object_attributes": { "id": 1, "status": status, "ref": git_ref, "sha": "abc123" }
        }))
        .unwrap()
    }

    #[test]
    fn rolls_out_successful_pipelines_on_the_ref() {
        assert_eq!(
            pipeline_to_roll_out("Pipeline Hook", &pipeline("success", "main"), &source()),
            Ok(Some(Pipeline {
                id: 1,
                sha: "abc123".into(),
                git_ref: "main".into(),
                status: "success".into(),
            }))
        );
    }

    #[test]
    fn ignores_everything_else() {
        assert_eq!(
            pipeline_to_roll_out("Pipeline Hook", &pipeline("running", "main"), &source()),
            Ok(None)
        );
        assert_eq!(
            pipeline_to_roll_out("Pipeline Hook", &pipeline("success", "feature"), &source()),
            Ok(None)
        );
        assert_eq!(pipeline_to_roll_out("Push Hook", b"{}", &source()), Ok(None));
        assert!(pipeline_to_roll_out("Pipeline Hook", b"not json", &source()).is_err());
    }

    #[test]
    fn tokens() {
        assert!(token_matches("abc", "abc"));
        assert!(!token_matches("abd", "abc"));
        assert!(!token_matches("", ""));
    }
}
