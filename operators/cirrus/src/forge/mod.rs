//! @file
//! Code forges: where new images come from.
//!
//! GitLab and Forgejo. Everything outside this module asks for a
//! Release — a commit, the tag its image was published under, and the
//! digest if the registry could say — and never touches a forge's API
//! itself. Each forge is a file here and a block under `spec.source`:
//!
//! - GitLab (./gitlab.rs) says when a pipeline succeeds, and its
//!   registry API is asked which tag that pipeline pushed;
//! - Forgejo (./forgejo.rs) says when an image is pushed, and the tag
//!   is matched to a commit on the tracked branch, with the digest
//!   read from the registry itself.
//!
//! The cluster's own Forgejo, when there is one, is found from the
//! installer's record of it (./builtin.rs), and each namespace that
//! asks is given a place on it (./provision.rs).

pub mod builder;
pub mod builtin;
pub mod forgejo;
pub mod gitlab;
pub mod provision;

use k8s_openapi::api::core::v1::Secret;
use kube::{Api, Client};

use crate::crd::{ForgejoSource, GitLabSource, Release, WebApplication};
use crate::error::{Error, Result};
use crate::reconcile::Context;
use crate::registry::{ImageReference, Registry};
use forgejo::Forgejo;
use gitlab::{Finding, GitLab, Image, LIKELY_TEMPLATES, Pipeline, render_tag};

/// A GitLab client with the token the application's spec points at.
pub async fn gitlab_client(client: &Client, app: &WebApplication, source: &GitLabSource) -> Result<GitLab> {
    let namespace = app.metadata.namespace.as_deref().unwrap_or("default");
    let token = read_secret_key(client, namespace, &source.token_secret.name, &source.token_secret.key).await?;
    Ok(GitLab::new(&source.url, &token))
}

/// One key of a Secret, as text.
pub async fn read_secret_key(client: &Client, namespace: &str, name: &str, key: &str) -> Result<String> {
    let secret = Api::<Secret>::namespaced(client.clone(), namespace)
        .get_opt(name)
        .await?
        .ok_or_else(|| Error::Config(format!("the Secret {namespace}/{name} doesn't exist")))?;
    let value = secret
        .data
        .and_then(|mut data| data.remove(key))
        .ok_or_else(|| Error::Config(format!("the Secret {namespace}/{name} has no \"{key}\"")))?;
    String::from_utf8(value.0)
        .map(|text| text.trim().to_string())
        .map_err(|_| Error::Config(format!("\"{key}\" in {namespace}/{name} isn't text")))
}

/// What a pipeline left to roll out.
pub enum Lookup {
    Release(Release),

    /// The pipeline succeeded but its image can't be found in the
    /// registry, with why, and what to set instead. Not a failure to
    /// retry: asking again won't make the image appear.
    NoImage(String),
}

/// The release `pipeline` produced.
pub async fn release_for(
    gitlab: &GitLab,
    app: &WebApplication,
    source: &GitLabSource,
    pipeline: &Pipeline,
) -> Result<Lookup> {
    let repository = app.spec.image.repository.clone();
    let finding = Finding {
        repository: &repository,
        template: source.image_tag.as_deref(),
        by_push_time: source.find_image_by_push_time,
    };
    let (tag, digest) = match gitlab.find_image(&source.project, pipeline, &finding).await? {
        Image::Found { tag, digest } => (tag, digest),
        Image::Missing(why) => return Ok(Lookup::NoImage(why)),
        // Rolled out by the tag alone, since there's no asking what's
        // behind it; and with nothing to look through, the tag has to
        // be given
        Image::Elsewhere => match &source.image_tag {
            Some(template) => (gitlab::render_tag(template, &pipeline.sha, &pipeline.git_ref), None),
            None => {
                return Ok(Lookup::NoImage(format!(
                    "{repository} isn't one of {}'s own registry repositories, so its tags can't be looked \
                     through; set imageTag to the tag CI pushes",
                    source.project
                )));
            }
        },
    };
    Ok(Lookup::Release(Release {
        commit: pipeline.sha.clone(),
        tag,
        digest,
        repository,
    }))
}

/// How Cirrus reaches an application's Forgejo: the client, signed in
/// with the application's token, and whether it's the cluster's own.
pub struct ForgejoAccess {
    pub forgejo: Forgejo,
    pub builtin: bool,
}

/// A Forgejo client for an application. With no url, the cluster's
/// own Forgejo, reached inside the cluster, with the token Cirrus made
/// for the namespace unless the source names another. A url that is
/// the cluster's own Forgejo's is taken as it, and reached inside the
/// cluster too.
pub async fn forgejo_client(client: &Client, app: &WebApplication, source: &ForgejoSource) -> Result<ForgejoAccess> {
    let namespace = app.metadata.namespace.as_deref().unwrap_or("default");
    let builtin = match &source.url {
        None => Some(builtin::require(client).await?),
        Some(url) => builtin::find(client)
            .await?
            .filter(|found| found.url == url.trim_end_matches('/')),
    };
    let token = match (&source.token_secret, &builtin) {
        (Some(secret), _) => read_secret_key(client, namespace, &secret.name, &secret.key).await?,
        (None, Some(_)) => read_secret_key(client, namespace, provision::CONNECTION_SECRET, provision::TOKEN_KEY)
            .await
            .map_err(|_| {
                Error::Config(format!(
                    "{namespace} has no token for the cluster's Forgejo yet: it needs the Forgejo capability \
                     ({}=\"true\"), and Cirrus makes {} once it's there",
                    provision::FORGEJO_LABEL,
                    provision::CONNECTION_SECRET
                ))
            })?,
        (None, None) => {
            return Err(Error::Config(
                "a Forgejo source with a url needs a tokenSecret".to_string(),
            ));
        }
    };
    let (base, is_builtin) = match (&builtin, &source.url) {
        (Some(found), _) => (found.api_url.clone(), true),
        (None, Some(url)) => (url.clone(), false),
        (None, None) => unreachable!("no url means the cluster's own Forgejo"),
    };
    Ok(ForgejoAccess {
        forgejo: Forgejo::with_token(&base, &token),
        builtin: is_builtin,
    })
}

/// The tags an image for `commit` may have been pushed under, in the
/// order they're tried.
pub fn forgejo_tags(source: &ForgejoSource, commit: &str) -> Vec<String> {
    let templates: Vec<&str> = match &source.image_tag {
        Some(template) => vec![template.as_str()],
        None => LIKELY_TEMPLATES.to_vec(),
    };
    let mut tags: Vec<String> = templates
        .iter()
        .map(|template| render_tag(template, commit, &source.git_ref))
        .collect();
    tags.dedup();
    tags
}

/// The release for a commit: the first of its likely tags the
/// registry has, by digest.
pub async fn forgejo_release(
    ctx: &Context,
    app: &WebApplication,
    source: &ForgejoSource,
    commit: &str,
) -> Result<Lookup> {
    let repository = app.spec.image.repository.clone();
    let tags = forgejo_tags(source, commit);
    let first = tags.first().cloned().unwrap_or_default();
    let reference = ImageReference::parse(&format!("{repository}:{first}"))?;
    let credentials = crate::reconcile::port::credentials(ctx, app, &reference.registry).await?;
    let mut registry = Registry::new(reference, credentials);
    for tag in &tags {
        if let Some(digest) = registry.digest(tag).await? {
            return Ok(Lookup::Release(Release {
                commit: commit.to_string(),
                tag: tag.clone(),
                digest: Some(digest),
                repository,
            }));
        }
    }
    Ok(Lookup::NoImage(format!(
        "{repository} has no image for {} on {}: looked for {}. Push one under one of those tags, or set imageTag \
         to the tag CI uses",
        &commit[..commit.len().min(8)],
        source.git_ref,
        tags.join(", ")
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forgejo_tags_follow_the_template_or_the_usual_ones() {
        let source = ForgejoSource {
            repository: "team/shop".into(),
            git_ref: "main".into(),
            ..Default::default()
        };
        let sha = "0123456789abcdef";
        assert_eq!(
            forgejo_tags(&source, sha),
            vec!["0123456789abcdef", "01234567", "main-0123456789abcdef", "main-01234567"]
        );
        let pinned = ForgejoSource {
            image_tag: Some("v-{short_sha}".into()),
            ..source
        };
        assert_eq!(forgejo_tags(&pinned, sha), vec!["v-01234567"]);
    }
}
