//! @file
//! Code forges: where new images come from.
//!
//! GitLab, Forgejo and GitHub. Everything outside this module asks for a
//! Release — a commit, the tag its image was published under, and the
//! digest if the registry could say — and never touches a forge's API
//! itself. Each forge is a file here and a block under `spec.source`:
//!
//! - GitLab (./gitlab.rs) says when a pipeline succeeds, and its
//!   registry API is asked which tag that pipeline pushed;
//! - Forgejo (./forgejo.rs) says when an image is pushed, and the tag
//!   is matched to a commit on the tracked branch, with the digest
//!   read from the registry itself;
//! - GitHub (./github.rs) is followed as another Forgejo is: its hook
//!   says to look, and the branch's newest commits are matched to
//!   images in the registry by their tags.
//!
//! The cluster's own Forgejo, when there is one, is found from the
//! installer's record of it (./builtin.rs), and each namespace that
//! asks is given a place on it (./provision.rs).
//!
//! Builds run on a builder Cirrus keeps for the namespace, in a
//! namespace of its own: a Forgejo Actions runner for the cluster's
//! Forgejo (./builder.rs), a GitLab Runner for a GitLab elsewhere
//! (./gitlab_builder.rs), each with BuildKit beside it.

pub mod builder;
pub mod builtin;
pub mod forgejo;
pub mod github;
pub mod gitlab;
pub mod gitlab_builder;
pub mod pace;
pub mod provision;

use k8s_openapi::api::core::v1::Secret;
use kube::{Api, Client};

use crate::crd::{ForgejoSource, GitHubSource, GitLabSource, Release, WebApplication, WebhookStatus};
use crate::error::{Error, Result};
use crate::reconcile::Context;
use crate::registry::{ImageReference, Registry};
use forgejo::Forgejo;
use github::GitHub;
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

/// Where Cirrus last left an application's hook at the forge: the id
/// the forge gave it and the address it was sent to, as far as either
/// is known. `status.webhook` for most; for a namespace's organization
/// on the cluster's own Forgejo, only the id (./provision.rs).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Previous {
    pub id: Option<u64>,
    pub url: Option<String>,
}

impl Previous {
    /// What an application's status says of its hook.
    ///
    /// @param status
    /// @returns
    pub fn recorded(status: Option<&WebhookStatus>) -> Self {
        Self {
            id: status.map(|hook| hook.hook_id),
            url: status.map(|hook| hook.url.clone()),
        }
    }
}

/// Which of a forge's hooks to change so that there's one at `url`, if
/// any of them: the one already there, else the one Cirrus made before
/// by its id, else one at the address Cirrus used before. None means a
/// new hook is needed.
///
/// This is what moves a hook when its address changes rather than
/// leaving the old one behind, still being sent to and failing. The
/// one already at `url` comes first so that a move whose record was
/// never written is found again rather than made twice. `hooks` is
/// each hook's id and address, as the forge lists them.
///
/// @param hooks
/// @param url
/// @param previous
/// @returns
pub fn hook_to_update<'a>(
    hooks: impl Iterator<Item = (u64, &'a str)> + Clone,
    url: &str,
    previous: &Previous,
) -> Option<u64> {
    let at = |wanted: &str| hooks.clone().find(|(_, each)| *each == wanted).map(|(id, _)| id);
    at(url)
        .or_else(|| previous.id.filter(|known| hooks.clone().any(|(id, _)| id == *known)))
        .or_else(|| previous.url.as_deref().and_then(at))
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
    // The cluster's own is inside the cluster, at an address the
    // cluster chose; any other is the application's choice
    let forgejo = if is_builtin {
        Forgejo::with_token(&base, &token)
    } else {
        Forgejo::elsewhere(&base, &token)
    };
    Ok(ForgejoAccess {
        forgejo,
        builtin: is_builtin,
    })
}

// Where a tag's image is looked for when imageTag isn't set: the tag's
// own name, as cc-build pushes it, then its commit
const TAG_TEMPLATES: [&str; 3] = ["{ref}", "{commit_sha}", "{short_sha}"];

/// The image tags an image for `commit` may have been pushed under, in
/// the order they're tried. `git_ref` is the branch, or the git tag
/// when the source follows tags.
pub fn forgejo_tags(source: &ForgejoSource, commit: &str, git_ref: &str) -> Vec<String> {
    likely_tags(source.image_tag.as_deref(), source.tags.is_some(), commit, git_ref)
}

/// The same for a GitHub source, with one more when nothing says
/// which: "sha-" and the commit's first seven characters, which is
/// how docker/metadata-action's `type=sha` tags an image, and so what
/// a great many workflows on GitHub push.
pub fn github_tags(source: &GitHubSource, commit: &str, git_ref: &str) -> Vec<String> {
    let mut tags = likely_tags(source.image_tag.as_deref(), source.tags.is_some(), commit, git_ref);
    if source.image_tag.is_none() {
        let metadata_action = format!("sha-{}", &commit[..commit.len().min(7)]);
        if !tags.contains(&metadata_action) {
            tags.push(metadata_action);
        }
    }
    tags
}

// The tags for a commit: the one imageTag makes, or the usual ones
fn likely_tags(image_tag: Option<&str>, following_tags: bool, commit: &str, git_ref: &str) -> Vec<String> {
    let templates: Vec<&str> = match (image_tag, following_tags) {
        (Some(template), _) => vec![template],
        (None, true) => TAG_TEMPLATES.to_vec(),
        (None, false) => LIKELY_TEMPLATES.to_vec(),
    };
    let mut tags: Vec<String> = templates
        .iter()
        .map(|template| render_tag(template, commit, git_ref))
        .collect();
    tags.dedup();
    tags
}

/// Whether a name matches a tag pattern: "*" for anything, "?" for one
/// character, everything else as itself.
pub fn pattern_matches(pattern: &str, name: &str) -> bool {
    fn go(pattern: &[char], name: &[char]) -> bool {
        match pattern.split_first() {
            None => name.is_empty(),
            Some(('*', rest)) => (0..=name.len()).any(|skip| go(rest, &name[skip..])),
            Some(('?', rest)) => !name.is_empty() && go(rest, &name[1..]),
            Some((c, rest)) => name.first() == Some(c) && go(rest, &name[1..]),
        }
    }
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    go(&pattern, &name)
}

/// The numbers in some text, for putting v1.10.0 after v1.9.2.
fn numbers_in(text: &str) -> Vec<u64> {
    text.split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse().ok())
        .collect()
}

/// How a tag's name sorts: its version's numbers, then a release
/// before its pre-releases (v1.10.0 after v1.10.0-rc1, as semver has
/// it), then the pre-release's own numbers.
fn version_of(name: &str) -> (Vec<u64>, bool, Vec<u64>) {
    // The pre-release starts at the first "-" after the version begins
    let start = name.find(|c: char| c.is_ascii_digit()).unwrap_or(name.len());
    let (core, pre) = match name[start..].find('-') {
        Some(dash) => name.split_at(start + dash),
        None => (name, ""),
    };
    (numbers_in(core), pre.is_empty(), numbers_in(pre))
}

/// The tags matching a pattern, the newest version first. Ones with the
/// same numbers keep Forgejo's order, which is newest first.
pub fn newest_tags(tags: Vec<(String, String)>, pattern: &str) -> Vec<(String, String)> {
    let mut matching: Vec<(String, String)> = tags
        .into_iter()
        .filter(|(name, _)| pattern_matches(pattern, name))
        .collect();
    matching.sort_by_key(|(name, _)| std::cmp::Reverse(version_of(name)));
    matching
}

/// What an application might roll out, newest first: (git ref, commit)
/// for the newest commits on its branch, or its newest matching tags.
pub async fn forgejo_candidates(forgejo: &Forgejo, source: &ForgejoSource, limit: u8) -> Result<Vec<(String, String)>> {
    match &source.tags {
        Some(pattern) => Ok(newest_tags(forgejo.tags(&source.repository, 50).await?, pattern)
            .into_iter()
            .take(usize::from(limit))
            .collect()),
        None => Ok(forgejo
            .commits(&source.repository, &source.git_ref, limit)
            .await?
            .into_iter()
            .map(|commit| (source.git_ref.clone(), commit))
            .collect()),
    }
}

/// The release for a commit: the first of its likely tags the
/// registry has, by digest.
pub async fn forgejo_release(
    ctx: &Context,
    app: &WebApplication,
    source: &ForgejoSource,
    commit: &str,
    git_ref: &str,
) -> Result<Lookup> {
    registry_release(ctx, app, forgejo_tags(source, commit, git_ref), commit, git_ref).await
}

// The first of a commit's tags the application's registry has
async fn registry_release(
    ctx: &Context,
    app: &WebApplication,
    tags: Vec<String>,
    commit: &str,
    git_ref: &str,
) -> Result<Lookup> {
    let repository = app.spec.image.repository.clone();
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
        "{repository} has no image for {} ({}): looked for {}. Push one under one of those tags, or set imageTag \
         to the tag CI uses",
        &commit[..commit.len().min(8)],
        git_ref,
        tags.join(", ")
    )))
}

// ---- GitHub ----

/// A GitHub client with the token the application's spec points at.
pub async fn github_client(client: &Client, app: &WebApplication, source: &GitHubSource) -> Result<GitHub> {
    let namespace = app.metadata.namespace.as_deref().unwrap_or("default");
    let token = read_secret_key(client, namespace, &source.token_secret.name, &source.token_secret.key).await?;
    Ok(GitHub::new(&source.url, &token))
}

/// What an application might roll out, newest first: (git ref, commit)
/// for the newest commits on its branch, or its newest matching tags.
pub async fn github_candidates(github: &GitHub, source: &GitHubSource, limit: u8) -> Result<Vec<(String, String)>> {
    match &source.tags {
        Some(pattern) => Ok(newest_tags(github.tags(&source.repository).await?, pattern)
            .into_iter()
            .take(usize::from(limit))
            .collect()),
        None => Ok(github
            .commits(&source.repository, &source.git_ref, limit)
            .await?
            .into_iter()
            .map(|commit| (source.git_ref.clone(), commit))
            .collect()),
    }
}

/// What looking at GitHub found.
#[derive(Default)]
pub struct Newest {
    /// The newest release that isn't the one already known
    pub release: Option<Release>,

    /// Why a newer commit than that was passed over, for having no
    /// image
    pub passed_over: Option<String>,
}

/// The newest of an application's commits, or tags, that has an image,
/// stopping at the one already rolled out. Both the poll and the
/// webhook ask this, so what a hook says is never what decides.
pub async fn github_newest(
    ctx: &Context,
    app: &WebApplication,
    source: &GitHubSource,
    known: Option<&str>,
    limit: u8,
) -> Result<Newest> {
    let github = github_client(&ctx.client, app, source).await?;
    let mut newest = Newest::default();
    for (git_ref, commit) in github_candidates(&github, source, limit).await? {
        if Some(commit.as_str()) == known {
            break;
        }
        let tags = github_tags(source, &commit, &git_ref);
        match registry_release(ctx, app, tags, &commit, &git_ref).await? {
            Lookup::Release(release) => {
                newest.release = Some(release);
                break;
            }
            Lookup::NoImage(why) => {
                newest.passed_over.get_or_insert(why);
            }
        }
    }
    Ok(newest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_hook_to_change_before_making_another() {
        let hooks = [
            (2, "https://ci.example/other"),
            (3, "https://c/old"),
            (4, "https://c/new"),
        ];
        let pick = |hooks: &[(u64, &'static str)], url: &str, id: Option<u64>, old: Option<&str>| {
            hook_to_update(
                hooks.iter().copied(),
                url,
                &Previous {
                    id,
                    url: old.map(str::to_string),
                },
            )
        };
        // The one already there, whatever was recorded
        assert_eq!(pick(&hooks, "https://c/new", Some(3), Some("https://c/old")), Some(4));
        // Else the one recorded, by id, then by its address
        assert_eq!(pick(&hooks[..2], "https://c/new", Some(3), None), Some(3));
        assert_eq!(
            pick(&hooks[..2], "https://c/new", Some(99), Some("https://c/old")),
            Some(3)
        );
        assert_eq!(pick(&hooks[..2], "https://c/new", None, Some("https://c/old")), Some(3));
        // Never someone else's
        assert_eq!(
            pick(&hooks[..1], "https://c/new", Some(99), Some("https://c/old")),
            None
        );
        assert_eq!(pick(&hooks[..2], "https://c/new", None, None), None);
    }

    #[test]
    fn forgejo_tags_follow_the_template_or_the_usual_ones() {
        let source = ForgejoSource {
            repository: "team/shop".into(),
            git_ref: "main".into(),
            ..Default::default()
        };
        let sha = "0123456789abcdef";
        assert_eq!(
            forgejo_tags(&source, sha, "main"),
            vec!["0123456789abcdef", "01234567", "main-0123456789abcdef", "main-01234567"]
        );
        let following_tags = ForgejoSource {
            tags: Some("v*".into()),
            ..source.clone()
        };
        assert_eq!(
            forgejo_tags(&following_tags, sha, "release/v1.2"),
            vec!["release-v1.2", "0123456789abcdef", "01234567"]
        );
        let pinned = ForgejoSource {
            image_tag: Some("v-{short_sha}".into()),
            ..source
        };
        assert_eq!(forgejo_tags(&pinned, sha, "main"), vec!["v-01234567"]);
    }

    #[test]
    fn github_tags_add_the_one_metadata_action_makes() {
        let source = GitHubSource {
            repository: "acme/shop".into(),
            git_ref: "main".into(),
            ..Default::default()
        };
        let sha = "0123456789abcdef";
        assert_eq!(
            github_tags(&source, sha, "main"),
            vec![
                "0123456789abcdef",
                "01234567",
                "main-0123456789abcdef",
                "main-01234567",
                "sha-0123456"
            ]
        );
        let following_tags = GitHubSource {
            tags: Some("v*".into()),
            ..source.clone()
        };
        assert_eq!(
            github_tags(&following_tags, sha, "v1.2.0"),
            vec!["v1.2.0", "0123456789abcdef", "01234567", "sha-0123456"]
        );
        // Told which, only that one
        let pinned = GitHubSource {
            image_tag: Some("{ref}-{short_sha}".into()),
            ..source
        };
        assert_eq!(github_tags(&pinned, sha, "main"), vec!["main-01234567"]);
    }

    #[test]
    fn tag_patterns() {
        assert!(pattern_matches("v*", "v1.2.0"));
        assert!(pattern_matches("v*", "v"));
        assert!(!pattern_matches("v*", "release-1"));
        assert!(pattern_matches("release-?.?", "release-1.2"));
        assert!(!pattern_matches("release-?.?", "release-1.20"));
        assert!(pattern_matches("*", "anything"));
        assert!(pattern_matches("v1.2.0", "v1.2.0"));
    }

    #[test]
    fn the_newest_version_first() {
        let tags = vec![
            ("v1.9.2".to_string(), "a".to_string()),
            ("v1.10.0".to_string(), "b".to_string()),
            ("nightly".to_string(), "c".to_string()),
            ("v1.10.0-rc1".to_string(), "d".to_string()),
        ];
        let newest: Vec<String> = newest_tags(tags, "v*").into_iter().map(|(name, _)| name).collect();
        assert_eq!(newest, vec!["v1.10.0", "v1.10.0-rc1", "v1.9.2"]);
    }
}
