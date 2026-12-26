//! @file
//! The HTTP side of Cirrus: forge webhooks, and health checks.
//!
//! Every hook has one kind of address, `/hooks/<path>`, where the path
//! is five random words (./hook_path/mod.rs) and says nothing about
//! whose hook it is. Whose it is comes from the Secret that keeps the
//! path, found by its label:
//!
//! - `<app>-cirrus-webhook` is an application's own hook, on GitLab or
//!   GitHub, with a token of its own. GitLab sends the token back as
//!   it is; GitHub signs each delivery with it. Which of the two it is
//!   comes from the application's `spec.source`.
//! - `cirrus-forgejo-webhook` is a namespace's hook for Forgejo, signed
//!   with the namespace's secret: an image pushed to Forgejo's registry
//!   is matched to the namespace's applications by repository, and to
//!   a commit on each one's branch by its tag (see the bottom of this
//!   file, and ./forge/forgejo.rs).
//!
//! The namespace is the Secret's own, and nothing a Secret says can
//! point at another. So a Secret someone labels by hand can only ever
//! be a hook for the namespace it's in, where whoever made it could
//! already do as much. Even so, only the two Secrets Cirrus makes are
//! taken: the right name, Cirrus's labels, the path in both the label
//! and the data, and for an application's, owned by the application
//! it's named for. Two Secrets claiming one path is nobody's hook.
//!
//! A webhook does as little as it can. It checks the request came
//! from the forge, decides whether the pipeline is one to roll out,
//! works out which image that pipeline published, and records it as
//! the application's release. The rollout itself — migrations, the
//! Deployment — is left to the reconciler, which the status change
//! wakes. That keeps one place deciding what runs, and lets GitLab
//! have its answer well inside its ten-second timeout. For GitHub,
//! what a delivery says is only taken as a reason to look: the
//! branch's commits and the registry are asked, as the poll asks them
//! (see the bottom of this file, and ./forge/github.rs).
//!
//! ## The addresses hooks had before
//!
//! Hooks used to be at `/hooks/gitlab/<namespace>/<name>`,
//! `/hooks/github/<namespace>/<name>` and `/hooks/forgejo/<namespace>`.
//! Those are still served, for now, so that nothing is lost between a
//! Cirrus with five-word addresses starting and each hook being moved
//! to its own (reconcile/source.rs), and so that a hook Cirrus can't
//! move keeps delivering: a forge that's unreachable or limiting at
//! the time, or a namespace's hook on the cluster's Forgejo once the
//! namespace has given the capability up.
//!
//! They are going away. An old address says whose hook it means, so
//! the Secret is read by name rather than found by label; from there
//! it's the same proof, the same handling and the same answers as a
//! new one, with one more rule: an old address takes only the proof of
//! the forge it names. So they no longer say what exists either. A
//! namespace or an application that isn't there, one that follows
//! another forge, and a wrong token are all the empty 404.
//!
//! CIRRUS_OLD_HOOK_ADDRESSES=false turns them off, and they're then
//! paths like any other nothing is at. To see whether anything still
//! uses them: each delivery to one that proved itself is logged at
//! info, "a delivery came to the hook's old address", with the forge,
//! the namespace and the application, and counted in
//! `cirrus_webhook_deliveries_total{address="old"}` beside the new
//! ones (metrics.rs). When that stops rising, turn them off; when
//! that has caused nothing, they can be taken out of the code.
//!
//! ## What a request is told
//!
//! As little as possible, and nothing that depends on what exists.
//! This listener is on the internet, and what it answers ends up in
//! the forge's webhook log, which anyone who can administer the
//! project there can read. So every answer is one of a few fixed ones,
//! and everything worth knowing about a request is logged here
//! instead, with the namespace and name, and never the path, token or
//! signature.
//!
//! Until a request has proved it's from the forge, there's one answer,
//! the one a path that never existed gets:
//!
//! | The request | Status | Body |
//! |---|---|---|
//! | Any path that isn't `/hooks/<five words from the list>`, an old address, `/healthz` or `/readyz` | 404 | empty |
//! | An old address, with CIRRUS_OLD_HOOK_ADDRESSES off | 404 | empty |
//! | An old address for a namespace or application that isn't there, or one that has no hook | 404 | empty |
//! | An old address with another forge's proof than the one it names | 404 | empty |
//! | Any method but POST, under `/hooks/` | 404 | empty |
//! | A body over BODY_LIMIT, or one that stops short | 404 | empty |
//! | No hook has the path | 404 | empty |
//! | More than one Secret claims the path, or the one that does isn't one Cirrus made | 404 | empty |
//! | The token or signature is missing or wrong | 404 | empty |
//! | It proved itself, but the hook's application is gone, or follows a forge the proof wasn't for | 404 | empty |
//! | Kubernetes couldn't be asked whose path it is, or for the hook an old address names | 503 | `try again later` |
//!
//! Once it has, at either kind of address:
//!
//! | The request | Status | Body |
//! |---|---|---|
//! | An event Cirrus doesn't act on (another kind, another ref, a pipeline still running, GitHub's ping) | 200 | `ok` |
//! | GitLab or Forgejo: an event acted on, whatever came of it: a release recorded, no image found, or the forge or registry refusing or failing when asked | 200 | `ok` |
//! | GitHub: an event acted on, which is to start looking | 202 | `accepted` |
//! | An event Cirrus acts on whose body can't be read as one | 400 | `bad request` |
//! | Kubernetes couldn't be asked for the application, or told the release | 503 | `try again later` |
//!
//! `/healthz` and `/readyz` answer GET with 200 and `ok`, and are only
//! routed inside the cluster.
//!
//! A forge that fails when Cirrus asks it about a pipeline (a rate
//! limit, say) is answered 200 like anything else. Sending the event
//! again wouldn't help, GitLab counts anything else as a failing hook
//! and disables one that keeps failing, and the forge's own error has
//! no business in the forge's log of our answers. The poll finds the
//! release and reports the trouble in `ReleaseChecked`.
//!
//! The one failure that is told apart is Kubernetes not answering,
//! because sending the event again later does help, and the poll
//! covers it if nobody does. Before the request has proved anything,
//! that's still safe to say: it's said for every well-formed path,
//! whether or not a hook has it, since Cirrus couldn't find out. It
//! was chosen over a 404 because a 404 there would tell a forge, in
//! the middle of an API server restart, that its hooks don't exist,
//! which is the answer that leads someone to delete and remake them.
//! GitLab counts either the same towards disabling a hook.
//!
//! What can still be told from outside is timing. A malformed path is
//! answered without asking Kubernetes anything, so it's quicker than a
//! well-formed one; that only gives away the shape of a path, which is
//! no secret. A well-formed path costs one list of Secrets and the
//! same three comparisons, against a made-up key when there's no hook,
//! whether it exists or not. An old address costs one read of a Secret
//! and the same three comparisons, whether or not there's such a
//! namespace, application or Secret. A request with the right token costs more
//! after that, by which point it has the right token.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use k8s_openapi::api::core::v1::Secret;
use kube::api::{ListParams, Patch, PatchParams};
use kube::{Api, Client};
use serde::Deserialize;
use serde_json::json;
use subtle::ConstantTimeEq;

use crate::crd::{GitHubSource, GitLabSource, WebApplication, labels};
use crate::forge::gitlab::Pipeline;
use crate::forge::provision::{WEBHOOK_KEY, WEBHOOK_SECRET, made_by_cirrus};
use crate::forge::{self, Lookup};
use crate::hook_path;
use crate::reconcile::Context;
use crate::reconcile::postgres::secret_text;
use crate::reconcile::source::PIPELINES_LOOKED_AT;
use crate::reconcile::source::{WEBHOOK_TOKEN_KEY, webhook_secret_name};
use sha2::{Digest, Sha256};

// What a hook's address starts with: the one prefix the Gateway routes
// here from outside (k8s/operators/cirrus/Cirrus.network.yaml)
const PREFIX: &str = "/hooks/";

// The most a delivery's body may be. It's what axum allowed by default
// before this was read by hand, and well above what a forge sends for
// the events Cirrus asks for; the whole body is held to check its
// signature, so it can't be unbounded.
const BODY_LIMIT: usize = 2 * 1024 * 1024;

// The fixed things a request that proved itself is told. Short, and
// the same whatever happened: see the top of this file.
const HANDLED: (StatusCode, &str) = (StatusCode::OK, "ok");
const LOOKING: (StatusCode, &str) = (StatusCode::ACCEPTED, "accepted");
const UNREADABLE: (StatusCode, &str) = (StatusCode::BAD_REQUEST, "bad request");
const TRY_AGAIN: (StatusCode, &str) = (StatusCode::SERVICE_UNAVAILABLE, "try again later");

// The longest name Kubernetes gives an object
const LONGEST_NAME: usize = 253;

// What a request is checked against when no hook has its path, so that
// it costs the same checks as one that does. Nothing is ever let in on
// it.
const NOBODY_S_KEY: &str = "no hook has this path";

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

/// Everything Cirrus answers on its main port: the health checks, one
/// route for every hook, and for now the three routes hooks had
/// before. Anything else, and anything under `/hooks/` that isn't a
/// hook, gets the same empty 404.
///
/// @param ctx
/// @returns
pub fn router(ctx: Arc<Context>) -> Router {
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(|| async { "ok" }))
        // Every method, so that one that isn't POST is answered here,
        // as not found, rather than by axum with a 405 and an Allow
        // header that says a hook's path is a route
        .route("/hooks/{path}", any(hook));
    // The addresses hooks had before, for as long as the setting keeps
    // them. Without them these paths are like any other nothing is at.
    let router = if ctx.settings.old_hook_addresses {
        router
            .route("/hooks/gitlab/{namespace}/{name}", any(old_hook))
            .route("/hooks/github/{namespace}/{name}", any(old_hook))
            .route("/hooks/forgejo/{namespace}", any(old_hook))
    } else {
        router
    };
    router.fallback(|| async { not_found() }).with_state(ctx)
}

/// The router as Cirrus serves it: with a line logged for each request
/// (access.rs). A route is written as it's declared, so a hook's five
/// words never are, nor an old address's namespace and application.
/// A path that matches no route isn't written at all on this listener:
/// a hook's path with a slash or another segment after it matches
/// none, and would be the whole secret.
///
/// @param ctx
/// @returns
pub fn logged_router(ctx: Arc<Context>) -> Router {
    crate::access::logged(router(ctx), "hooks", crate::access::Unmatched::Hidden)
}

/// A forge Cirrus takes hooks from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Forge {
    GitLab,
    GitHub,
    Forgejo,
}

impl Forge {
    /// Its name as the metrics and the log have it.
    ///
    /// @returns
    pub fn as_str(self) -> &'static str {
        match self {
            Forge::GitLab => "gitlab",
            Forge::GitHub => "github",
            Forge::Forgejo => "forgejo",
        }
    }
}

/// Which kind of address a delivery came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Address {
    /// `/hooks/<five words>`
    New,
    /// One that names the forge, the namespace and the application,
    /// as every hook's did before
    Old,
}

impl Address {
    /// Its name as the metrics have it.
    ///
    /// @returns
    pub fn as_str(self) -> &'static str {
        match self {
            Address::New => "new",
            Address::Old => "old",
        }
    }
}

/// What an old address says of itself: the forge, the namespace, and
/// for GitLab and GitHub the application. None for anything that isn't
/// one, a namespace or name Kubernetes wouldn't allow included, so
/// that nothing odd is ever asked of the API server.
///
/// @param path
/// @returns
pub fn old_address(path: &str) -> Option<(Forge, &str, Option<&str>)> {
    let mut parts = path.strip_prefix(PREFIX)?.split('/');
    let forge = match parts.next()? {
        "gitlab" => Forge::GitLab,
        "github" => Forge::GitHub,
        "forgejo" => Forge::Forgejo,
        _ => return None,
    };
    let namespace = parts.next().filter(|namespace| is_name(namespace))?;
    let name = match forge {
        Forge::Forgejo => None,
        _ => Some(parts.next().filter(|name| is_name(name))?),
    };
    parts.next().is_none().then_some((forge, namespace, name))
}

// Whether text could be an object's name: what Kubernetes allows of
// one, which is all an old address was ever made from
fn is_name(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= LONGEST_NAME
        && text
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'.')
}

// Note a delivery that proved itself and is about to be acted on:
// counted for every address, and said at info for an old one, which is
// how it's seen whether anything still uses them.
fn delivered(address: Address, forge: Forge, namespace: &str, name: Option<&str>) {
    crate::metrics::delivered(address.as_str(), forge.as_str());
    if address == Address::Old {
        tracing::info!(
            %namespace,
            name = name.unwrap_or_default(),
            forge = forge.as_str(),
            "a delivery came to the hook's old address"
        );
    }
}

// The answer to everything that hasn't proved it's from a forge. Made
// in one place so each case is the same bytes.
fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

pub fn token_matches(given: &str, expected: &str) -> bool {
    !expected.is_empty() && bool::from(given.as_bytes().ct_eq(expected.as_bytes()))
}

/// Whose hook a Secret is.
#[derive(Debug, PartialEq, Eq)]
pub enum Whose {
    /// An application's own, on GitLab or GitHub: its name, and the
    /// uid of the WebApplication that owns the Secret.
    Application { name: String, uid: String },

    /// The namespace's, for Forgejo.
    Namespace,
}

/// A hook, as its Secret describes it.
#[derive(Debug, PartialEq, Eq)]
pub struct Hook {
    pub namespace: String,
    pub whose: Whose,
    /// The token, or the secret deliveries are signed with
    pub key: String,
    /// Its path, once it has one: a Secret from before hooks had
    /// paths has none until its application's next pass
    pub path: Option<String>,
}

/// The hook a Secret is for `path`, if it's one of the two Secrets
/// Cirrus makes for hooks and it gives that path. See the top of this
/// file for what's checked and why.
///
/// @param secret
/// @param path
/// @returns
pub fn recognise(secret: &Secret, path: &str) -> Option<Hook> {
    describe(secret).filter(|hook| hook.path.as_deref() == Some(path))
}

/// The hook a Secret is, if it's one of the two Secrets Cirrus makes
/// for hooks, whether or not it has a path yet.
///
/// @param secret
/// @returns
pub fn describe(secret: &Secret) -> Option<Hook> {
    let path = hook_path::of(secret);
    let namespace = secret.metadata.namespace.clone()?;
    let name = secret.metadata.name.as_deref()?;
    let key = |key: &str| secret_text(secret, key).filter(|text| !text.is_empty());

    if name == WEBHOOK_SECRET {
        return made_by_cirrus(secret).then_some(Hook {
            namespace,
            whose: Whose::Namespace,
            key: key(WEBHOOK_KEY)?,
            path,
        });
    }

    // The application's name is whatever the Secret's own name, labels
    // and owner all agree it is
    let owner = secret
        .metadata
        .owner_references
        .as_ref()?
        .iter()
        .find(|owner| owner.controller == Some(true))?;
    let ours = owner.kind == "WebApplication" && owner.api_version.starts_with("community-cloud.technology/");
    let app = &owner.name;
    // The labels Cirrus puts on everything of an application's
    let labelled = secret
        .metadata
        .labels
        .as_ref()
        .is_some_and(|given| labels(app).iter().all(|(key, value)| given.get(key) == Some(value)));
    (ours && name == webhook_secret_name(app) && labelled).then_some(Hook {
        namespace,
        whose: Whose::Application {
            name: app.clone(),
            uid: owner.uid.clone(),
        },
        key: key(WEBHOOK_TOKEN_KEY)?,
        path,
    })
}

// The hook with this path: the one Secret, in any namespace, labelled
// with it and recognised. An error is Kubernetes not answering.
async fn find(client: &Client, path: &str) -> kube::Result<Option<Hook>> {
    let labelled = ListParams::default().labels(&format!("{}={path}", hook_path::LABEL));
    let secrets = Api::<Secret>::all(client.clone()).list(&labelled).await?.items;
    let claimed = secrets.len();
    let mut hooks: Vec<Hook> = secrets.iter().filter_map(|secret| recognise(secret, path)).collect();
    if claimed > 1 {
        // Chance would be one in 2^64. Someone has copied a label.
        let namespaces: Vec<&str> = secrets
            .iter()
            .filter_map(|secret| secret.metadata.namespace.as_deref())
            .collect();
        tracing::warn!(
            ?namespaces,
            "more than one Secret claims the same hook path; answering for none"
        );
        return Ok(None);
    }
    Ok(hooks.pop())
}

/// What a request offered as proof it's from the forge, checked
/// against a hook's key every way a forge might give it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Proof {
    /// GitLab's: the token itself, in X-Gitlab-Token
    pub gitlab: bool,
    /// GitHub's: the body signed, in X-Hub-Signature-256
    pub github: bool,
    /// Forgejo's: the body signed, in X-Forgejo-Signature
    pub forgejo: bool,
}

impl Proof {
    /// Check all three, always, so a request costs the same whichever
    /// forge it claims to be and whether or not it's right.
    ///
    /// @param headers
    /// @param key
    /// @param body
    /// @returns
    pub fn check(headers: &HeaderMap, key: &str, body: &[u8]) -> Self {
        let signature = sign(key.as_bytes(), body);
        Self {
            gitlab: token_matches(header(headers, "X-Gitlab-Token"), key),
            github: token_matches(header(headers, "X-Hub-Signature-256"), &format!("sha256={signature}")),
            forgejo: token_matches(header(headers, "X-Forgejo-Signature"), &signature),
        }
    }

    /// The same proof, counted only where it's `forge`'s: an old
    /// address names its forge, and takes no other's proof.
    ///
    /// @param forge
    /// @returns
    pub fn only(self, forge: Forge) -> Self {
        Self {
            gitlab: self.gitlab && forge == Forge::GitLab,
            github: self.github && forge == Forge::GitHub,
            forgejo: self.forgejo && forge == Forge::Forgejo,
        }
    }
}

fn header<'a>(headers: &'a HeaderMap, key: &str) -> &'a str {
    headers
        .get(key)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

// Every hook at a five-word address arrives here. The path, method and
// body are read by hand rather than by axum's extractors, whose
// refusals each have their own status and text.
async fn hook(State(ctx): State<Arc<Context>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let Some(path) = parts
        .uri
        .path()
        .strip_prefix(PREFIX)
        .filter(|path| parts.method == Method::POST && hook_path::well_formed(path))
    else {
        return not_found();
    };
    let Ok(body) = read(body).await else {
        return not_found();
    };

    let found = match find(&ctx.client, path).await {
        Ok(found) => found,
        Err(error) => {
            tracing::warn!(%error, "couldn't ask Kubernetes whose hook a request was for");
            return TRY_AGAIN.into_response();
        }
    };
    deliver(ctx, found, Address::New, None, &parts.headers, &body).await
}

// And every hook at an old address here. The address says whose hook
// it means, so the Secret is read by its name; from there on it's the
// same checks, the same handling and the same answers. Nothing is
// said for a namespace or an application that isn't there that isn't
// said for one that is.
async fn old_hook(State(ctx): State<Arc<Context>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let Some((forge, namespace, name)) = old_address(parts.uri.path()).filter(|_| parts.method == Method::POST) else {
        return not_found();
    };
    let Ok(body) = read(body).await else {
        return not_found();
    };

    let secret = match name {
        Some(name) => webhook_secret_name(name),
        None => WEBHOOK_SECRET.to_string(),
    };
    let found = match Api::<Secret>::namespaced(ctx.client.clone(), namespace)
        .get_opt(&secret)
        .await
    {
        // Only as the hook the address names: the application's own
        // for GitLab and GitHub, the namespace's for Forgejo
        Ok(found) => found.as_ref().and_then(describe).filter(|hook| match &hook.whose {
            Whose::Application { name: owner, .. } => name == Some(owner.as_str()),
            Whose::Namespace => name.is_none(),
        }),
        Err(error) => {
            tracing::warn!(%error, "couldn't ask Kubernetes for the hook an old address names");
            return TRY_AGAIN.into_response();
        }
    };
    deliver(ctx, found, Address::Old, Some(forge), &parts.headers, &body).await
}

// What both kinds of address come to: the proof is checked, against
// the hook's key or against nobody's, and a request that has it is
// handled. `only` is the forge an old address names, whose proof is
// the only one it takes.
async fn deliver(
    ctx: Arc<Context>,
    found: Option<Hook>,
    address: Address,
    only: Option<Forge>,
    headers: &HeaderMap,
    body: &[u8],
) -> Response {
    let proof = Proof::check(
        headers,
        found.as_ref().map_or(NOBODY_S_KEY, |hook| hook.key.as_str()),
        body,
    );
    let proof = only.map_or(proof, |forge| proof.only(forge));
    let Some(hook) = found else {
        tracing::debug!("a request for a hook nothing has");
        return not_found();
    };

    let namespace = hook.namespace;
    match hook.whose {
        Whose::Namespace if proof.forgejo => {
            delivered(address, Forge::Forgejo, &namespace, None);
            forgejo(ctx, namespace, headers, body).await
        }
        Whose::Application { name, uid } if proof.gitlab || proof.github => {
            application(ctx, namespace, name, &uid, proof, address, headers, body).await
        }
        Whose::Namespace => {
            tracing::warn!(%namespace, "a request for the namespace's Forgejo hook without its signature");
            not_found()
        }
        Whose::Application { name, .. } => {
            tracing::warn!(%namespace, %name, "a request for the application's hook without its token or signature");
            not_found()
        }
    }
}

async fn read(body: Body) -> Result<Bytes, axum::Error> {
    axum::body::to_bytes(body, BODY_LIMIT).await
}

// An application's own hook, from a request that has its token. Which
// forge's it is comes from the application, and the proof has to be
// that forge's.
#[allow(clippy::too_many_arguments)]
async fn application(
    ctx: Arc<Context>,
    namespace: String,
    name: String,
    uid: &str,
    proof: Proof,
    address: Address,
    headers: &HeaderMap,
    body: &[u8],
) -> Response {
    let apps = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace);
    let app = match apps.get_opt(&name).await {
        Ok(Some(app)) if app.metadata.uid.as_deref() == Some(uid) => app,
        // Deleted, or deleted and made again, with the Secret not yet
        // collected
        Ok(_) => {
            tracing::warn!(%namespace, %name, "a hook for an application that's gone");
            return not_found();
        }
        Err(error) => {
            tracing::warn!(%namespace, %name, %error, "couldn't read the application");
            return TRY_AGAIN.into_response();
        }
    };
    match (app.gitlab().cloned(), app.github().cloned()) {
        (Some(source), _) if proof.gitlab => {
            delivered(address, Forge::GitLab, &namespace, Some(&name));
            gitlab(&ctx, &apps, &app, &source, headers, body).await
        }
        (_, Some(source)) if proof.github => {
            delivered(address, Forge::GitHub, &namespace, Some(&name));
            github(ctx, apps, app, source, headers, body)
        }
        _ => {
            tracing::warn!(%namespace, %name, "a hook for a forge the application doesn't follow");
            not_found()
        }
    }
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
    ctx: &Context,
    apps: &Api<WebApplication>,
    app: &WebApplication,
    source: &GitLabSource,
    headers: &HeaderMap,
    body: &[u8],
) -> Response {
    let (namespace, name) = crate::reconcile::identity(app);
    let event = header(headers, "X-Gitlab-Event");
    let pipeline = match pipeline_to_roll_out(event, body, source) {
        Ok(Some(pipeline)) => pipeline,
        Ok(None) => {
            tracing::debug!(%namespace, %name, %event, "ignored an event that isn't a pipeline to roll out");
            return HANDLED.into_response();
        }
        Err(error) => {
            tracing::warn!(%namespace, %name, %error, "couldn't read GitLab's pipeline event");
            return UNREADABLE.into_response();
        }
    };

    let release = async {
        let gitlab = forge::gitlab_client(&ctx.client, app, source).await?;
        forge::release_for(&gitlab, app, source, &pipeline).await
    };
    let release = match release.await {
        Ok(Lookup::Release(release)) => release,
        // Answered as handled: GitLab sending it again won't put the
        // image in the registry, and GitLab disables hooks that keep
        // failing. The poll reports it in ReleaseChecked.
        Ok(Lookup::NoImage(why)) => {
            tracing::warn!(%namespace, %name, %why, "the pipeline published no image to roll out");
            return HANDLED.into_response();
        }
        // And so is GitLab refusing or failing when asked, a rate
        // limit among them: what it said is for our log, not for its
        // own log of what we answered
        Err(error) => {
            tracing::warn!(%namespace, %name, %error, "couldn't work out the pipeline's image");
            return HANDLED.into_response();
        }
    };

    let patch = json!({ "status": { "release": release } });
    if let Err(error) = apps
        .patch_status(&name, &PatchParams::default(), &Patch::Merge(patch))
        .await
    {
        tracing::warn!(%namespace, %name, %error, "couldn't record the release");
        return TRY_AGAIN.into_response();
    }
    if app.waits_for_promotion() {
        tracing::info!(%namespace, %name, image = %release.reference(), "new release, which waits to be promoted");
    } else {
        tracing::info!(%namespace, %name, image = %release.reference(), "new release");
    }
    HANDLED.into_response()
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

async fn forgejo(ctx: Arc<Context>, namespace: String, headers: &HeaderMap, body: &[u8]) -> Response {
    let event = header(headers, "X-Forgejo-Event-Type");
    let pushed = match image_pushed(event, body) {
        Ok(Some(pushed)) => pushed,
        Ok(None) => {
            tracing::debug!(%namespace, %event, "ignored an event that isn't an image being pushed");
            return HANDLED.into_response();
        }
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't read Forgejo's package event");
            return UNREADABLE.into_response();
        }
    };

    let apps = Api::<WebApplication>::namespaced(ctx.client.clone(), &namespace);
    let listed = match apps.list(&Default::default()).await {
        Ok(listed) => listed.items,
        Err(error) => {
            tracing::warn!(%namespace, %error, "couldn't list the applications");
            return TRY_AGAIN.into_response();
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
        tracing::debug!(%namespace, image = %format!("{}/{}:{}", pushed.owner, pushed.name, pushed.tag), "nothing to roll out for the image pushed");
    }
    HANDLED.into_response()
}

// ---- GitHub ----

#[derive(Deserialize)]
struct GitHubEvent {
    #[serde(default)]
    action: String,
    #[serde(default)]
    workflow_run: Option<WorkflowRun>,
}

#[derive(Deserialize)]
struct WorkflowRun {
    #[serde(default)]
    conclusion: Option<String>,
}

/// Whether a GitHub event is a reason to look for a new image: a
/// package published, or a workflow that finished well. Which package
/// or which workflow isn't read. The registry is asked what's there,
/// so the worst a stray event does is ask a question.
pub fn worth_a_look(event: &str, body: &[u8]) -> Result<bool, String> {
    match event {
        "registry_package" | "package" => {
            let event: GitHubEvent = serde_json::from_slice(body).map_err(|error| error.to_string())?;
            Ok(event.action == "published" || event.action == "updated")
        }
        "workflow_run" => {
            let event: GitHubEvent = serde_json::from_slice(body).map_err(|error| error.to_string())?;
            Ok(event.action == "completed"
                && event
                    .workflow_run
                    .is_some_and(|run| run.conclusion.as_deref() == Some("success")))
        }
        _ => Ok(false),
    }
}

/// Whether `given`, GitHub's X-Hub-Signature-256, is `body` signed
/// with `secret`.
pub fn github_signature_matches(given: &str, secret: &str, body: &[u8]) -> bool {
    !secret.is_empty() && token_matches(given, &format!("sha256={}", sign(secret.as_bytes(), body)))
}

// Not async: by the time it's called the request has proved itself and
// the application is read, and all that's left before answering is to
// decide whether to look.
fn github(
    ctx: Arc<Context>,
    apps: Api<WebApplication>,
    app: WebApplication,
    source: GitHubSource,
    headers: &HeaderMap,
    body: &[u8],
) -> Response {
    let (namespace, name) = crate::reconcile::identity(&app);
    let event = header(headers, "X-GitHub-Event");
    match worth_a_look(event, body) {
        Ok(true) => {}
        // A ping, when the hook is made, among them
        Ok(false) => {
            tracing::debug!(%namespace, %name, %event, "ignored an event that isn't a reason to look");
            return HANDLED.into_response();
        }
        Err(error) => {
            tracing::warn!(%namespace, %name, %error, "couldn't read GitHub's event");
            return UNREADABLE.into_response();
        }
    }

    // Answered before looking. GitHub waits ten seconds for an answer,
    // and the registry may take longer than that to say what it has;
    // a look cut short would be a release missed until the poll.
    tokio::spawn(async move {
        let known = app
            .status
            .as_ref()
            .and_then(|status| status.release.as_ref())
            .map(|release| release.commit.clone());
        match forge::github_newest(&ctx, &app, &source, known.as_deref(), PIPELINES_LOOKED_AT).await {
            Ok(forge::Newest {
                release: Some(release), ..
            }) => {
                let patch = json!({ "status": { "release": release } });
                match apps
                    .patch_status(&name, &PatchParams::default(), &Patch::Merge(patch))
                    .await
                {
                    Ok(_) => tracing::info!(%namespace, %name, image = %release.reference(), "new release"),
                    Err(error) => tracing::warn!(%namespace, %name, %error, "couldn't record the release"),
                }
            }
            // Nothing newer with an image. The poll reports a commit
            // that has none in ReleaseChecked.
            Ok(_) => {}
            Err(error) => tracing::warn!(%namespace, %name, %error, "couldn't look for a new image on GitHub's word"),
        }
    });
    LOOKING.into_response()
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
    fn github_s_signature_is_the_body_signed_with_the_application_s_secret() {
        // GitHub's own example, from its documentation on validating
        // deliveries
        let (secret, body) = ("It's a Secret to Everybody", b"Hello, World!");
        let signature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
        assert!(github_signature_matches(signature, secret, body));
        assert!(!github_signature_matches(signature, "another", body));
        assert!(!github_signature_matches(signature, secret, b"Hello, World?"));
        // Without the prefix it isn't GitHub's header
        assert!(!github_signature_matches(&signature["sha256=".len()..], secret, body));
        // No secret yet is never a match, whatever is sent
        assert!(!github_signature_matches(
            &format!("sha256={}", sign(b"", body)),
            "",
            body
        ));
    }

    #[test]
    fn github_says_to_look_when_a_package_is_published_or_a_workflow_finishes_well() {
        let event = |value: serde_json::Value| serde_json::to_vec(&value).unwrap();
        let published = event(json!({
            "action": "published",
            "registry_package": {
                "name": "shop", "package_type": "CONTAINER",
                "package_version": {"container_metadata": {"tag": {"name": "0123"}}}
            }
        }));
        assert_eq!(worth_a_look("registry_package", &published), Ok(true));
        assert_eq!(worth_a_look("package", &published), Ok(true));
        assert_eq!(
            worth_a_look("registry_package", &event(json!({"action": "updated"}))),
            Ok(true)
        );

        let run = |action: &str, conclusion: Option<&str>| {
            event(json!({"action": action, "workflow_run": {"conclusion": conclusion, "head_branch": "main"}}))
        };
        assert_eq!(
            worth_a_look("workflow_run", &run("completed", Some("success"))),
            Ok(true)
        );
        assert_eq!(
            worth_a_look("workflow_run", &run("completed", Some("failure"))),
            Ok(false)
        );
        assert_eq!(worth_a_look("workflow_run", &run("requested", None)), Ok(false));
        assert_eq!(worth_a_look("workflow_run", &run("in_progress", None)), Ok(false));

        // The ping a new hook gets, and anything not asked for
        assert_eq!(
            worth_a_look("ping", &event(json!({"zen": "Keep it logically awesome."}))),
            Ok(false)
        );
        assert_eq!(worth_a_look("push", b"not even json"), Ok(false));
        assert!(worth_a_look("registry_package", b"not json").is_err());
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

    // ---- The router itself, over a socket ----
    //
    // Kubernetes and the forges are stand-ins that answer over HTTP,
    // so what's driven is the router and handlers as they run, with
    // nothing in them made for tests.

    use std::net::SocketAddr;

    use base64::Engine;
    use wiremock::matchers::{method, path, path_regex, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const NAMESPACE: &str = "namespace-example";
    // Things an answer must never say: the forge's and Kubernetes's
    // own words, set here so they'd be recognised
    const FORGE_SAID: &str = "FORGE-SAID-THIS";
    const KUBE_SAID: &str = "KUBE-SAID-THIS";
    const COMMIT: &str = "0123abcd4567";

    // One path for each hook the stand-in cluster has
    const GITLAB_PATH: &str = "velvet-lantern-harbor-pebble-walnut";
    const GITHUB_PATH: &str = "cactus-daisy-anchor-banjo-cobalt";
    const FORGEJO_PATH: &str = "thimble-gravel-unicorn-willow-sandbox";
    const LIMITED_PATH: &str = "trombone-skyline-mango-paddle-velvet";
    const UNSAVED_PATH: &str = "walnut-pebble-harbor-lantern-velvet";
    const UNREAD_PATH: &str = "cobalt-banjo-anchor-daisy-cactus";
    const GONE_PATH: &str = "sandbox-willow-unicorn-gravel-thimble";
    const TWICE_PATH: &str = "paddle-mango-skyline-trombone-zoom";
    const FORGED_PATH: &str = "zoom-abacus-zoom-abacus-zoom";
    const UNLISTED_PATH: &str = "abacus-zoom-abacus-zoom-abacus";
    const NOBODY_S_PATH: &str = "daisy-daisy-daisy-daisy-daisy";
    const OTHER_NAMESPACE: &str = "namespace-other";

    const TOKEN: &str = "the-right-token";

    fn encoded(text: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(text)
    }

    fn application_secret(namespace: &str, app: &str, path: &str) -> serde_json::Value {
        json!({
            "apiVersion": "v1", "kind": "Secret",
            "metadata": {
                "name": format!("{app}-cirrus-webhook"), "namespace": namespace,
                "labels": {
                    "app.kubernetes.io/name": app,
                    "app.kubernetes.io/managed-by": "cirrus",
                    hook_path::LABEL: path,
                },
                "ownerReferences": [{
                    "apiVersion": "community-cloud.technology/v1alpha1", "kind": "WebApplication",
                    "name": app, "uid": format!("uid-of-{app}"), "controller": true,
                }],
            },
            "data": { "token": encoded(TOKEN), "path": encoded(path) },
        })
    }

    fn namespace_secret(namespace: &str, path: &str) -> serde_json::Value {
        json!({
            "apiVersion": "v1", "kind": "Secret",
            "metadata": {
                "name": WEBHOOK_SECRET, "namespace": namespace,
                "labels": { "app.kubernetes.io/managed-by": "cirrus", hook_path::LABEL: path },
            },
            "data": { "secret": encoded(TOKEN), "path": encoded(path) },
        })
    }

    fn application(name: &str, source: serde_json::Value) -> serde_json::Value {
        json!({
            "apiVersion": "community-cloud.technology/v1alpha1", "kind": "WebApplication",
            "metadata": { "name": name, "namespace": NAMESPACE, "uid": format!("uid-of-{name}") },
            "spec": {
                "image": { "repository": "registry.example.org/acme/shop" },
                "source": source,
            },
        })
    }

    fn gitlab_source(forge: &MockServer) -> serde_json::Value {
        json!({ "gitlab": {
            "url": forge.uri(), "project": "acme/shop", "ref": "main",
            "tokenSecret": { "name": "forge-token" }, "imageTag": "{commit_sha}",
        }})
    }

    fn kube_failure() -> ResponseTemplate {
        ResponseTemplate::new(500).set_body_json(json!({
            "kind": "Status", "apiVersion": "v1", "status": "Failure",
            "reason": "InternalError", "code": 500, "message": KUBE_SAID,
        }))
    }

    async fn secrets_at(api: &MockServer, hook: &str, items: Vec<serde_json::Value>) {
        Mock::given(method("GET"))
            .and(path("/api/v1/secrets"))
            .and(query_param("labelSelector", format!("{}={hook}", hook_path::LABEL)))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "apiVersion": "v1", "kind": "SecretList", "metadata": {}, "items": items,
            })))
            .mount(api)
            .await;
    }

    async fn application_at(api: &MockServer, app: serde_json::Value, saves: bool) {
        let name = app["metadata"]["name"].as_str().unwrap().to_string();
        let at = format!("/apis/community-cloud.technology/v1alpha1/namespaces/{NAMESPACE}/webapplications/{name}");
        Mock::given(method("GET"))
            .and(path(&at))
            .respond_with(ResponseTemplate::new(200).set_body_json(&app))
            .mount(api)
            .await;
        Mock::given(method("PATCH"))
            .and(path(format!("{at}/status")))
            .respond_with(if saves {
                ResponseTemplate::new(200).set_body_json(&app)
            } else {
                kube_failure()
            })
            .mount(api)
            .await;
    }

    /// A stand-in cluster and two stand-in forges, with Cirrus's own
    /// router served in front of them.
    struct Served {
        address: SocketAddr,
        // Kept so they outlive the requests
        _api: MockServer,
        _forge: MockServer,
        _limiting: MockServer,
    }

    // Served as main.rs serves it: the logged router, told where each
    // connection came from
    async fn serve_with(client: Client, old_hook_addresses: bool) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let ctx = Arc::new(Context {
            client,
            settings: crate::settings::Settings {
                old_hook_addresses,
                ..Default::default()
            },
        });
        let router = logged_router(ctx).into_make_service_with_connect_info::<crate::access::Peer>();
        tokio::spawn(async move { axum::serve(listener, router).await });
        address
    }

    fn client_for(uri: &str) -> Client {
        crate::install_crypto_provider();
        Client::try_from(kube::Config::new(uri.parse().unwrap())).unwrap()
    }

    async fn served() -> Served {
        served_with(true).await
    }

    // A Secret read by its name, as an old address has it read
    async fn secret_named(api: &MockServer, secret: serde_json::Value) {
        let at = format!(
            "/api/v1/namespaces/{}/secrets/{}",
            secret["metadata"]["namespace"].as_str().unwrap(),
            secret["metadata"]["name"].as_str().unwrap()
        );
        Mock::given(method("GET"))
            .and(path(at))
            .respond_with(ResponseTemplate::new(200).set_body_json(secret))
            .mount(api)
            .await;
    }

    async fn served_with(old_hook_addresses: bool) -> Served {
        // The requests below are made with a client that needs one,
        // and no other test is sure to have run first
        crate::install_crypto_provider();
        let api = MockServer::start().await;
        let forge = MockServer::start().await;
        let limiting = MockServer::start().await;

        // A GitLab whose registry doesn't hold the image, so the tag
        // is the one imageTag gives; and one that's rate limiting
        Mock::given(method("GET"))
            .and(path("/api/v4/projects/acme%2Fshop/registry/repositories"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(&forge)
            .await;
        Mock::given(path_regex(".*"))
            .respond_with(ResponseTemplate::new(429).set_body_json(json!({ "message": FORGE_SAID })))
            .mount(&limiting)
            .await;

        let shop = application("shop", gitlab_source(&forge));
        let limited = application("limited", gitlab_source(&limiting));
        let unsaved = application("unsaved", gitlab_source(&forge));
        let site = application(
            "site",
            json!({ "github": { "url": forge.uri(), "repository": "acme/shop", "tokenSecret": { "name": "forge-token" } }}),
        );
        application_at(&api, shop.clone(), true).await;
        application_at(&api, limited, true).await;
        application_at(&api, unsaved, false).await;
        application_at(&api, site, true).await;
        let applications = "/apis/community-cloud.technology/v1alpha1/namespaces";
        Mock::given(method("GET"))
            .and(path(format!("{applications}/{NAMESPACE}/webapplications/unread")))
            .respond_with(kube_failure())
            .mount(&api)
            .await;
        Mock::given(method("GET"))
            .and(path(format!("{applications}/{NAMESPACE}/webapplications/gone")))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "reason": "NotFound", "code": 404, "message": KUBE_SAID,
            })))
            .mount(&api)
            .await;
        Mock::given(method("GET"))
            .and(path(format!("{applications}/{NAMESPACE}/webapplications")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "apiVersion": "community-cloud.technology/v1alpha1", "kind": "WebApplicationList",
                "metadata": {}, "items": [shop],
            })))
            .mount(&api)
            .await;
        Mock::given(method("GET"))
            .and(path(format!("{applications}/{OTHER_NAMESPACE}/webapplications")))
            .respond_with(kube_failure())
            .mount(&api)
            .await;
        Mock::given(method("GET"))
            .and(path(format!("/api/v1/namespaces/{NAMESPACE}/secrets/forge-token")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "apiVersion": "v1", "kind": "Secret",
                "metadata": { "name": "forge-token", "namespace": NAMESPACE },
                "data": { "token": encoded("a-forge-token") },
            })))
            .mount(&api)
            .await;

        secrets_at(
            &api,
            GITLAB_PATH,
            vec![application_secret(NAMESPACE, "shop", GITLAB_PATH)],
        )
        .await;
        secrets_at(
            &api,
            GITHUB_PATH,
            vec![application_secret(NAMESPACE, "site", GITHUB_PATH)],
        )
        .await;
        secrets_at(&api, FORGEJO_PATH, vec![namespace_secret(NAMESPACE, FORGEJO_PATH)]).await;
        secrets_at(
            &api,
            UNLISTED_PATH,
            vec![namespace_secret(OTHER_NAMESPACE, UNLISTED_PATH)],
        )
        .await;
        secrets_at(
            &api,
            LIMITED_PATH,
            vec![application_secret(NAMESPACE, "limited", LIMITED_PATH)],
        )
        .await;
        secrets_at(
            &api,
            UNSAVED_PATH,
            vec![application_secret(NAMESPACE, "unsaved", UNSAVED_PATH)],
        )
        .await;
        secrets_at(
            &api,
            UNREAD_PATH,
            vec![application_secret(NAMESPACE, "unread", UNREAD_PATH)],
        )
        .await;
        secrets_at(&api, GONE_PATH, vec![application_secret(NAMESPACE, "gone", GONE_PATH)]).await;
        // The same path claimed in two namespaces, one of them rightly
        secrets_at(
            &api,
            TWICE_PATH,
            vec![
                application_secret(NAMESPACE, "shop", TWICE_PATH),
                application_secret(OTHER_NAMESPACE, "shop", TWICE_PATH),
            ],
        )
        .await;
        // A Secret someone labelled by hand, to stand for shop's
        let mut forged = application_secret(NAMESPACE, "shop", FORGED_PATH);
        forged["metadata"]["name"] = json!("anything-else");
        secrets_at(&api, FORGED_PATH, vec![forged]).await;
        // The same Secrets by name, for the old addresses. shop's has
        // no path yet, as before its application's first pass; and
        // there's none for an application called nothing, or in a
        // namespace that isn't there
        let mut pathless = application_secret(NAMESPACE, "shop", GITLAB_PATH);
        pathless["data"].as_object_mut().unwrap().remove("path");
        pathless["metadata"]["labels"]
            .as_object_mut()
            .unwrap()
            .remove(hook_path::LABEL);
        secret_named(&api, pathless).await;
        secret_named(&api, application_secret(NAMESPACE, "site", GITHUB_PATH)).await;
        secret_named(&api, application_secret(NAMESPACE, "gone", GONE_PATH)).await;
        secret_named(&api, namespace_secret(NAMESPACE, FORGEJO_PATH)).await;
        Mock::given(method("GET"))
            .and(path_regex("^/api/v1/namespaces/[^/]+/secrets/[^/]+$"))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "reason": "NotFound", "code": 404, "message": KUBE_SAID,
            })))
            .with_priority(10)
            .mount(&api)
            .await;
        // Every other path: nothing has it
        Mock::given(method("GET"))
            .and(path("/api/v1/secrets"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "apiVersion": "v1", "kind": "SecretList", "metadata": {}, "items": [],
            })))
            .with_priority(10)
            .mount(&api)
            .await;

        Served {
            address: serve_with(client_for(&api.uri()), old_hook_addresses).await,
            _api: api,
            _forge: forge,
            _limiting: limiting,
        }
    }

    /// An answer, as far as it could tell one request from another:
    /// the status, every header but the date, and the body.
    #[derive(Debug, PartialEq, Eq)]
    struct Answer {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    async fn send(request: reqwest::RequestBuilder) -> Answer {
        let response = request.send().await.unwrap();
        let mut headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .filter(|(name, _)| name.as_str() != "date")
            .map(|(name, value)| (name.to_string(), value.to_str().unwrap().to_string()))
            .collect();
        headers.sort();
        Answer {
            status: response.status().as_u16(),
            headers,
            body: response.bytes().await.unwrap().to_vec(),
        }
    }

    fn pipeline_event() -> Vec<u8> {
        serde_json::to_vec(&json!({
            "object_kind": "pipeline",
            "object_attributes": { "id": 1, "status": "success", "ref": "main", "sha": COMMIT }
        }))
        .unwrap()
    }

    impl Served {
        fn post(&self, at: &str) -> reqwest::RequestBuilder {
            reqwest::Client::new().post(format!("http://{}{at}", self.address))
        }

        fn gitlab(&self, hook: &str, event: &str, body: Vec<u8>) -> reqwest::RequestBuilder {
            self.post(&format!("/hooks/{hook}"))
                .header("X-Gitlab-Token", TOKEN)
                .header("X-Gitlab-Event", event)
                .body(body)
        }

        fn github(&self, event: &str, body: Vec<u8>) -> reqwest::RequestBuilder {
            self.github_at(GITHUB_PATH, event, body)
        }

        fn github_at(&self, hook: &str, event: &str, body: Vec<u8>) -> reqwest::RequestBuilder {
            self.post(&format!("/hooks/{hook}"))
                .header(
                    "X-Hub-Signature-256",
                    format!("sha256={}", sign(TOKEN.as_bytes(), &body)),
                )
                .header("X-GitHub-Event", event)
                .body(body)
        }

        fn forgejo(&self, hook: &str, event: &str, body: Vec<u8>) -> reqwest::RequestBuilder {
            self.post(&format!("/hooks/{hook}"))
                .header("X-Forgejo-Signature", sign(TOKEN.as_bytes(), &body))
                .header("X-Forgejo-Event-Type", event)
                .body(body)
        }

        /// Every request that hasn't proved it's from a forge, or
        /// that has but for a hook that's nobody's: each with what's
        /// wrong with it.
        fn refused(&self) -> Vec<(&'static str, reqwest::RequestBuilder)> {
            let hook = |hook: &str| self.post(&format!("/hooks/{hook}"));
            let other_method = |method: reqwest::Method| {
                reqwest::Client::new()
                    .request(method, format!("http://{}/hooks/{GITLAB_PATH}", self.address))
                    .header("X-Gitlab-Token", TOKEN)
            };
            let body = pipeline_event();
            let signature = sign(TOKEN.as_bytes(), &body);
            vec![
                ("a path that isn't under /hooks/", self.post("/nowhere")),
                ("nothing after /hooks/", self.post("/hooks/")),
                // The addresses hooks had before, which still work for
                // the forge they name with its proof, and say nothing
                // otherwise
                (
                    "an old address, for an application that isn't there",
                    self.gitlab(&format!("gitlab/{NAMESPACE}/nothing"), "Pipeline Hook", body.clone()),
                ),
                (
                    "an old address, in a namespace that isn't there",
                    self.gitlab("gitlab/namespace-nowhere/shop", "Pipeline Hook", body.clone()),
                ),
                (
                    "an old Forgejo address, for a namespace that isn't there",
                    self.forgejo("forgejo/namespace-nowhere", "package", body.clone()),
                ),
                (
                    "an old address with a wrong token",
                    hook(&format!("gitlab/{NAMESPACE}/shop"))
                        .header("X-Gitlab-Token", "a-wrong-token")
                        .body(body.clone()),
                ),
                (
                    "an old address with no token",
                    hook(&format!("gitlab/{NAMESPACE}/shop")).body(body.clone()),
                ),
                (
                    "an old GitHub address, for an application that follows GitLab",
                    hook(&format!("github/{NAMESPACE}/shop"))
                        .header("X-Hub-Signature-256", format!("sha256={signature}"))
                        .body(body.clone()),
                ),
                (
                    "an old GitHub address, with GitLab's proof",
                    self.gitlab(&format!("github/{NAMESPACE}/site"), "Pipeline Hook", body.clone()),
                ),
                (
                    "an old GitLab address, for an application that follows GitHub",
                    self.gitlab(&format!("gitlab/{NAMESPACE}/site"), "Pipeline Hook", body.clone()),
                ),
                (
                    "an old Forgejo address with a wrong signature",
                    hook(&format!("forgejo/{NAMESPACE}"))
                        .header("X-Forgejo-Signature", sign(b"another", &body))
                        .body(body.clone()),
                ),
                (
                    "an old Forgejo address, with the secret itself",
                    hook(&format!("forgejo/{NAMESPACE}")).header("X-Gitlab-Token", TOKEN),
                ),
                (
                    "an old address, for an application that's gone",
                    self.gitlab(&format!("gitlab/{NAMESPACE}/gone"), "Pipeline Hook", body.clone()),
                ),
                (
                    "a GET for an old address",
                    reqwest::Client::new()
                        .get(format!("http://{}/hooks/gitlab/{NAMESPACE}/shop", self.address))
                        .header("X-Gitlab-Token", TOKEN),
                ),
                (
                    "an old address with a body over the limit",
                    self.gitlab(
                        &format!("gitlab/{NAMESPACE}/shop"),
                        "Pipeline Hook",
                        vec![b' '; BODY_LIMIT + 1],
                    ),
                ),
                (
                    "an old address with a name Kubernetes wouldn't have",
                    self.gitlab("gitlab/Namespace_Example/shop", "Pipeline Hook", body.clone()),
                ),
                (
                    "an old address, and then more",
                    self.gitlab(&format!("gitlab/{NAMESPACE}/shop/more"), "Pipeline Hook", body.clone()),
                ),
                (
                    "an old address for a forge there never was",
                    self.gitlab(&format!("bitbucket/{NAMESPACE}/shop"), "Pipeline Hook", body.clone()),
                ),
                (
                    "a hook's path with a slash after it",
                    self.gitlab(&format!("{GITLAB_PATH}/"), "Pipeline Hook", body.clone()),
                ),
                ("too few words", hook("velvet-lantern-harbor-pebble")),
                ("words not in the list", hook("one-two-three-four-five")),
                ("a path that isn't text", hook("%FF%FE")),
                ("a hook's path, and then more", hook(&format!("{GITLAB_PATH}/more"))),
                (
                    "a hook's path, in capitals",
                    hook(&GITLAB_PATH.to_uppercase()).header("X-Gitlab-Token", TOKEN),
                ),
                (
                    "a path nothing has",
                    hook(NOBODY_S_PATH).header("X-Gitlab-Token", TOKEN),
                ),
                (
                    "the key no hook has, for a path nothing has",
                    hook(NOBODY_S_PATH).header("X-Gitlab-Token", NOBODY_S_KEY),
                ),
                ("a GET for a hook", other_method(reqwest::Method::GET)),
                ("a PUT for a hook", other_method(reqwest::Method::PUT)),
                ("a DELETE for a hook", other_method(reqwest::Method::DELETE)),
                ("no token", hook(GITLAB_PATH)),
                (
                    "a wrong token",
                    hook(GITLAB_PATH).header("X-Gitlab-Token", "a-wrong-token"),
                ),
                ("an empty token", hook(GITLAB_PATH).header("X-Gitlab-Token", "")),
                (
                    "GitHub's proof for a GitLab hook",
                    hook(GITLAB_PATH)
                        .header("X-Hub-Signature-256", format!("sha256={signature}"))
                        .body(body.clone()),
                ),
                (
                    "GitLab's proof for a GitHub hook",
                    hook(GITHUB_PATH).header("X-Gitlab-Token", TOKEN),
                ),
                (
                    "a wrong signature for a GitHub hook",
                    hook(GITHUB_PATH)
                        .header("X-Hub-Signature-256", format!("sha256={}", sign(b"another", &body)))
                        .body(body.clone()),
                ),
                (
                    "a signature of another body",
                    hook(FORGEJO_PATH)
                        .header("X-Forgejo-Signature", sign(TOKEN.as_bytes(), b"another body"))
                        .body(body.clone()),
                ),
                (
                    "the secret itself for a Forgejo hook",
                    hook(FORGEJO_PATH).header("X-Gitlab-Token", TOKEN),
                ),
                (
                    "a path two Secrets claim",
                    self.gitlab(TWICE_PATH, "Pipeline Hook", body.clone()),
                ),
                (
                    "a path on a Secret Cirrus didn't make",
                    self.gitlab(FORGED_PATH, "Pipeline Hook", body.clone()),
                ),
                (
                    "a hook whose application is gone",
                    self.gitlab(GONE_PATH, "Pipeline Hook", body.clone()),
                ),
                (
                    "a body over the limit",
                    self.gitlab(GITLAB_PATH, "Pipeline Hook", vec![b' '; BODY_LIMIT + 1]),
                ),
            ]
        }

        /// Every request that proved itself, with what it should be
        /// told.
        fn accepted(&self) -> Vec<(&'static str, reqwest::RequestBuilder, (StatusCode, &'static str))> {
            let package = |action: &str| {
                serde_json::to_vec(&json!({
                    "action": action,
                    "package": { "type": "container", "name": "shop", "version": COMMIT, "owner": {"login": "acme"} }
                }))
                .unwrap()
            };
            let run =
                serde_json::to_vec(&json!({"action": "completed", "workflow_run": {"conclusion": "success"}})).unwrap();
            vec![
                (
                    "GitLab: an event that isn't a pipeline",
                    self.gitlab(GITLAB_PATH, "Push Hook", b"{}".to_vec()),
                    HANDLED,
                ),
                (
                    "GitLab: a pipeline rolled out",
                    self.gitlab(GITLAB_PATH, "Pipeline Hook", pipeline_event()),
                    HANDLED,
                ),
                (
                    "GitLab: a pipeline event that can't be read",
                    self.gitlab(GITLAB_PATH, "Pipeline Hook", b"not json".to_vec()),
                    UNREADABLE,
                ),
                (
                    "GitLab: rate limited when asked about the pipeline",
                    self.gitlab(LIMITED_PATH, "Pipeline Hook", pipeline_event()),
                    HANDLED,
                ),
                (
                    "GitLab: Kubernetes wouldn't record the release",
                    self.gitlab(UNSAVED_PATH, "Pipeline Hook", pipeline_event()),
                    TRY_AGAIN,
                ),
                (
                    "GitLab: Kubernetes wouldn't give the application",
                    self.gitlab(UNREAD_PATH, "Pipeline Hook", pipeline_event()),
                    TRY_AGAIN,
                ),
                (
                    "GitHub: a ping",
                    self.github("ping", b"{\"zen\": \"Keep it logically awesome.\"}".to_vec()),
                    HANDLED,
                ),
                (
                    "GitHub: a workflow that finished well",
                    self.github("workflow_run", run.clone()),
                    LOOKING,
                ),
                (
                    "GitHub: a package event that can't be read",
                    self.github("registry_package", b"not json".to_vec()),
                    UNREADABLE,
                ),
                (
                    "Forgejo: an event that isn't a package",
                    self.forgejo(FORGEJO_PATH, "push", b"{}".to_vec()),
                    HANDLED,
                ),
                (
                    "Forgejo: an image pushed",
                    self.forgejo(FORGEJO_PATH, "package", package("created")),
                    HANDLED,
                ),
                (
                    "Forgejo: a package event that can't be read",
                    self.forgejo(FORGEJO_PATH, "package", b"not json".to_vec()),
                    UNREADABLE,
                ),
                (
                    "GitLab, at its old address: a pipeline rolled out",
                    self.gitlab(&format!("gitlab/{NAMESPACE}/shop"), "Pipeline Hook", pipeline_event()),
                    HANDLED,
                ),
                (
                    "GitLab, at its old address: a pipeline event that can't be read",
                    self.gitlab(
                        &format!("gitlab/{NAMESPACE}/shop"),
                        "Pipeline Hook",
                        b"not json".to_vec(),
                    ),
                    UNREADABLE,
                ),
                (
                    "GitHub, at its old address: a workflow that finished well",
                    self.github_at(&format!("github/{NAMESPACE}/site"), "workflow_run", run.clone()),
                    LOOKING,
                ),
                (
                    "Forgejo, at its old address: an image pushed",
                    self.forgejo(&format!("forgejo/{NAMESPACE}"), "package", package("created")),
                    HANDLED,
                ),
                (
                    "Forgejo: Kubernetes wouldn't list the applications",
                    self.forgejo(UNLISTED_PATH, "package", package("created")),
                    TRY_AGAIN,
                ),
            ]
        }
    }

    #[tokio::test]
    async fn everything_unproven_gets_the_answer_a_path_that_never_existed_gets() {
        let served = served().await;
        let never_existed = send(served.post("/hooks/never/existed")).await;
        assert_eq!(
            never_existed,
            Answer {
                status: 404,
                headers: vec![("content-length".to_string(), "0".to_string())],
                body: Vec::new(),
            }
        );
        for (what, request) in served.refused() {
            assert_eq!(send(request).await, never_existed, "{what}");
        }
    }

    #[tokio::test]
    async fn a_request_that_proved_itself_is_told_one_of_four_fixed_things() {
        let served = served().await;
        for (what, request, (status, body)) in served.accepted() {
            let answer = send(request).await;
            assert_eq!(
                (answer.status, String::from_utf8_lossy(&answer.body).as_ref()),
                (status.as_u16(), body),
                "{what}"
            );
        }
        // The rate limit was really met, and still answered as handled
        assert!(!served._limiting.received_requests().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_pipeline_s_release_is_recorded_and_the_answer_doesn_t_say_what_it_was() {
        let served = served().await;
        let answer = send(served.gitlab(GITLAB_PATH, "Pipeline Hook", pipeline_event())).await;
        assert_eq!((answer.status, answer.body.as_slice()), (200, b"ok".as_slice()));
        let recorded: Vec<serde_json::Value> = served
            ._api
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| request.method.as_str() == "PATCH")
            .map(|request| serde_json::from_slice(&request.body).unwrap())
            .collect();
        assert_eq!(
            recorded,
            [json!({ "status": { "release": {
                "commit": COMMIT, "tag": COMMIT, "repository": "registry.example.org/acme/shop",
            }}})]
        );
    }

    #[tokio::test]
    async fn no_answer_says_anything_about_what_s_here_or_what_went_wrong() {
        let served = served().await;
        let mut requests: Vec<(&str, reqwest::RequestBuilder)> = served.refused();
        requests.extend(served.accepted().into_iter().map(|(what, request, _)| (what, request)));
        let telling = [
            NAMESPACE,
            OTHER_NAMESPACE,
            "shop",
            "site",
            "limited",
            "unsaved",
            "unread",
            "gone",
            "acme",
            "registry.example.org",
            COMMIT,
            FORGE_SAID,
            KUBE_SAID,
            "429",
            "Secret",
            "token",
            "signature",
            "application",
            "expected",
        ];
        for (what, request) in requests {
            let answer = send(request).await;
            let body = String::from_utf8_lossy(&answer.body).to_lowercase();
            for word in telling {
                assert!(!body.contains(&word.to_lowercase()), "{what}: {body:?} says {word:?}");
            }
            assert!(body.len() <= "try again later".len(), "{what}: {body:?}");
        }
    }

    #[tokio::test]
    async fn kubernetes_not_answering_is_said_of_every_well_formed_path_alike() {
        // The requests below are made with a client that needs one,
        // and no other test is sure to have run first
        crate::install_crypto_provider();
        // An API server that refuses everything, as one restarting does
        let api = MockServer::start().await;
        Mock::given(path_regex(".*"))
            .respond_with(kube_failure())
            .mount(&api)
            .await;
        let address = serve_with(client_for(&api.uri()), true).await;
        let post = |at: &str| reqwest::Client::new().post(format!("http://{address}{at}"));

        let a_hook_s = send(post(&format!("/hooks/{GITLAB_PATH}")).header("X-Gitlab-Token", TOKEN)).await;
        let nobody_s = send(post(&format!("/hooks/{NOBODY_S_PATH}"))).await;
        assert_eq!(a_hook_s, nobody_s);
        assert_eq!(
            (a_hook_s.status, a_hook_s.body.as_slice()),
            (503, b"try again later".as_slice())
        );

        // An old address is the same, whoever it names
        let old = send(post("/hooks/gitlab/namespace-example/shop").header("X-Gitlab-Token", TOKEN)).await;
        let old_nobody_s = send(post("/hooks/forgejo/namespace-nowhere")).await;
        assert_eq!(old, a_hook_s);
        assert_eq!(old_nobody_s, a_hook_s);

        // And nothing else is: what isn't a hook's path still isn't
        let malformed = send(post("/hooks/gitlab/namespace-example")).await;
        assert_eq!((malformed.status, malformed.body.as_slice()), (404, b"".as_slice()));
    }

    #[tokio::test]
    async fn the_health_checks_answer_as_they_did() {
        let served = served().await;
        for check in ["/healthz", "/readyz"] {
            let response = reqwest::get(format!("http://{}{check}", served.address)).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.text().await.unwrap(), "ok");
        }
    }

    /// What's logged while it's kept, a line of JSON each, as Cirrus
    /// writes them.
    #[derive(Clone, Default)]
    struct Lines(Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for Lines {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Lines {
        fn keep() -> (Self, tracing::subscriber::DefaultGuard) {
            let lines = Lines::default();
            let writer = lines.clone();
            let guard = tracing::subscriber::set_default(
                tracing_subscriber::fmt()
                    .json()
                    .with_max_level(tracing::Level::INFO)
                    .with_writer(move || writer.clone())
                    .finish(),
            );
            (lines, guard)
        }

        fn text(&self) -> String {
            String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
        }

        fn read(&self) -> Vec<serde_json::Value> {
            self.text()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        // The deliveries said to have come to an old address, as
        // (forge, namespace, name)
        fn old_deliveries(&self) -> Vec<(String, String, String)> {
            self.read()
                .iter()
                .filter(|line| line["fields"]["message"] == "a delivery came to the hook's old address")
                .map(|line| {
                    let field = |name: &str| line["fields"][name].as_str().unwrap().to_string();
                    assert_eq!(line["level"], "INFO");
                    (field("forge"), field("namespace"), field("name"))
                })
                .collect()
        }

        // The request log's lines (access.rs), as (route, status)
        fn requests(&self) -> Vec<(String, u64)> {
            self.read()
                .iter()
                .filter(|line| line["fields"]["message"] == "request")
                .map(|line| {
                    (
                        line["fields"]["route"].as_str().unwrap().to_string(),
                        line["fields"]["status"].as_u64().unwrap(),
                    )
                })
                .collect()
        }
    }

    #[tokio::test]
    async fn an_old_address_still_works_for_each_forge_and_is_said_to_be_old() {
        let (lines, _guard) = Lines::keep();
        let served = served().await;
        let counted = |forge: &str| crate::metrics::delivered_so_far("old", forge);
        let before = [counted("gitlab"), counted("github"), counted("forgejo")];

        let body = pipeline_event();
        let gitlab = send(served.gitlab(&format!("gitlab/{NAMESPACE}/shop"), "Pipeline Hook", body)).await;
        assert_eq!((gitlab.status, gitlab.body.as_slice()), (200, b"ok".as_slice()));
        // Handled as at the new address: the release was recorded
        let recorded = served
            ._api
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|request| request.method.as_str() == "PATCH")
            .count();
        assert_eq!(recorded, 1);

        let run =
            serde_json::to_vec(&json!({"action": "completed", "workflow_run": {"conclusion": "success"}})).unwrap();
        let github = send(served.github_at(&format!("github/{NAMESPACE}/site"), "workflow_run", run)).await;
        assert_eq!((github.status, github.body.as_slice()), (202, b"accepted".as_slice()));

        let forgejo = send(served.forgejo(&format!("forgejo/{NAMESPACE}"), "push", b"{}".to_vec())).await;
        assert_eq!((forgejo.status, forgejo.body.as_slice()), (200, b"ok".as_slice()));

        // One that didn't prove itself isn't said to be anything
        send(
            served
                .post(&format!("/hooks/gitlab/{NAMESPACE}/shop"))
                .header("X-Gitlab-Token", "a-wrong-token"),
        )
        .await;
        // Nor is one to a new address said to be old
        send(served.gitlab(GITLAB_PATH, "Push Hook", b"{}".to_vec())).await;

        let said = |forge: &str, name: &str| (forge.to_string(), NAMESPACE.to_string(), name.to_string());
        assert_eq!(
            lines.old_deliveries(),
            [said("gitlab", "shop"), said("github", "site"), said("forgejo", "")]
        );
        let logged = lines.text();
        for secret in [TOKEN, "a-wrong-token", &sign(TOKEN.as_bytes(), b"{}"), GITLAB_PATH] {
            assert!(!logged.contains(secret), "{secret} was logged");
        }
        // Other tests deliver to old addresses too, so at least these
        assert!(counted("gitlab") > before[0]);
        assert!(counted("github") > before[1]);
        assert!(counted("forgejo") > before[2]);
    }

    #[tokio::test]
    async fn with_old_addresses_turned_off_the_right_proof_gets_what_an_unknown_path_gets() {
        let (lines, _guard) = Lines::keep();
        let served = served_with(false).await;
        let never_existed = send(served.post("/hooks/never/existed")).await;
        assert_eq!(
            (never_existed.status, never_existed.body.as_slice()),
            (404, b"".as_slice())
        );

        let run =
            serde_json::to_vec(&json!({"action": "completed", "workflow_run": {"conclusion": "success"}})).unwrap();
        for (what, request) in [
            (
                "GitLab's",
                served.gitlab(&format!("gitlab/{NAMESPACE}/shop"), "Pipeline Hook", pipeline_event()),
            ),
            (
                "GitHub's",
                served.github_at(&format!("github/{NAMESPACE}/site"), "workflow_run", run),
            ),
            (
                "Forgejo's",
                served.forgejo(&format!("forgejo/{NAMESPACE}"), "push", b"{}".to_vec()),
            ),
        ] {
            assert_eq!(send(request).await, never_existed, "{what}");
        }
        // Nothing was asked of Kubernetes for them, and nothing done
        assert!(served._api.received_requests().await.unwrap().is_empty());
        assert!(lines.old_deliveries().is_empty());

        // The new addresses are as they were
        let new = send(served.gitlab(GITLAB_PATH, "Pipeline Hook", pipeline_event())).await;
        assert_eq!((new.status, new.body.as_slice()), (200, b"ok".as_slice()));
    }

    #[tokio::test]
    async fn the_request_log_never_has_a_hook_s_words_or_whose_an_old_address_is() {
        let (lines, _guard) = Lines::keep();
        let served = served().await;
        let at = |hook: &str| served.gitlab(hook, "Push Hook", b"{}".to_vec());
        let get = reqwest::Client::new().get(format!("http://{}/hooks/{GITLAB_PATH}", served.address));
        for request in [
            at(GITLAB_PATH),
            get,
            // Near misses, which match no route
            at(&format!("{GITLAB_PATH}/")),
            at(&format!("{GITLAB_PATH}/more")),
            served.post(&format!("/{GITLAB_PATH}")),
            // Old addresses, one that's there and one that isn't
            at(&format!("gitlab/{NAMESPACE}/shop")),
            at("gitlab/namespace-nowhere/nothing"),
            served.forgejo(&format!("forgejo/{NAMESPACE}"), "push", b"{}".to_vec()),
        ] {
            send(request).await;
        }

        let route = |route: &str, status: u64| (route.to_string(), status);
        assert_eq!(
            lines.requests(),
            [
                route("/hooks/{path}", 200),
                route("/hooks/{path}", 404),
                route("(no such path)", 404),
                route("(no such path)", 404),
                route("(no such path)", 404),
                route("/hooks/gitlab/{namespace}/{name}", 200),
                route("/hooks/gitlab/{namespace}/{name}", 404),
                route("/hooks/forgejo/{namespace}", 200),
            ]
        );
        // The five words are nowhere in what was logged, by the
        // request log or by anything else
        assert!(!lines.text().contains(GITLAB_PATH));
        // And the request log's own lines don't say whose an old
        // address was; the line for a delivery that proved itself does
        for line in lines.read() {
            if line["fields"]["message"] == "request" {
                let line = line.to_string();
                assert!(!line.contains(NAMESPACE) && !line.contains("nowhere"), "{line}");
            }
        }
    }

    #[test]
    fn an_old_address_names_a_forge_a_namespace_and_for_two_an_application() {
        assert_eq!(
            old_address("/hooks/gitlab/namespace-example/shop"),
            Some((Forge::GitLab, "namespace-example", Some("shop")))
        );
        assert_eq!(
            old_address("/hooks/github/namespace-example/shop.v2"),
            Some((Forge::GitHub, "namespace-example", Some("shop.v2")))
        );
        assert_eq!(
            old_address("/hooks/forgejo/namespace-example"),
            Some((Forge::Forgejo, "namespace-example", None))
        );
        for path in [
            "/hooks/gitlab/namespace-example",
            "/hooks/gitlab/namespace-example/shop/more",
            "/hooks/gitlab/namespace-example/",
            "/hooks/gitlab//shop",
            "/hooks/forgejo/namespace-example/shop",
            "/hooks/forgejo/",
            "/hooks/bitbucket/namespace-example/shop",
            "/hooks/GitLab/namespace-example/shop",
            "/hooks/gitlab/Namespace/shop",
            "/hooks/gitlab/namespace-example/sh%6Fp",
            "/hooks/gitlab/namespace-example/shop?x",
            "/gitlab/namespace-example/shop",
        ] {
            assert_eq!(old_address(path), None, "{path}");
        }
        let long = "a".repeat(LONGEST_NAME + 1);
        assert_eq!(old_address(&format!("/hooks/forgejo/{long}")), None);
    }

    #[test]
    fn an_old_address_takes_only_its_own_forge_s_proof() {
        let all = Proof {
            gitlab: true,
            github: true,
            forgejo: true,
        };
        let nothing = Proof::default();
        assert_eq!(
            all.only(Forge::GitLab),
            Proof {
                gitlab: true,
                ..nothing
            }
        );
        assert_eq!(
            all.only(Forge::GitHub),
            Proof {
                github: true,
                ..nothing
            }
        );
        assert_eq!(
            all.only(Forge::Forgejo),
            Proof {
                forgejo: true,
                ..nothing
            }
        );
        assert_eq!(
            Proof {
                github: true,
                ..nothing
            }
            .only(Forge::GitLab),
            nothing
        );
    }

    #[test]
    fn a_hook_s_secret_from_before_paths_is_still_a_hook_but_at_no_path() {
        let mut pathless = application_secret(NAMESPACE, "shop", GITLAB_PATH);
        pathless["data"].as_object_mut().unwrap().remove("path");
        pathless["metadata"]["labels"]
            .as_object_mut()
            .unwrap()
            .remove(hook_path::LABEL);
        let pathless = hook_secret(pathless);
        let described = describe(&pathless).unwrap();
        assert_eq!(described.path, None);
        assert_eq!(described.key, TOKEN);
        assert_eq!(recognise(&pathless, GITLAB_PATH), None);
    }

    fn hook_secret(value: serde_json::Value) -> Secret {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn recognises_only_the_secrets_cirrus_makes_for_hooks() {
        let app = hook_secret(application_secret(NAMESPACE, "shop", GITLAB_PATH));
        assert_eq!(
            recognise(&app, GITLAB_PATH),
            Some(Hook {
                namespace: NAMESPACE.to_string(),
                whose: Whose::Application {
                    name: "shop".to_string(),
                    uid: "uid-of-shop".to_string()
                },
                key: TOKEN.to_string(),
                path: Some(GITLAB_PATH.to_string()),
            })
        );
        let namespace = hook_secret(namespace_secret(NAMESPACE, FORGEJO_PATH));
        assert_eq!(
            recognise(&namespace, FORGEJO_PATH),
            Some(Hook {
                namespace: NAMESPACE.to_string(),
                whose: Whose::Namespace,
                key: TOKEN.to_string(),
                path: Some(FORGEJO_PATH.to_string()),
            })
        );
        // Not for another path than its own
        assert_eq!(recognise(&app, FORGEJO_PATH), None);

        let changed = |base: &serde_json::Value, pointer: &str, value: serde_json::Value| {
            let mut changed = base.clone();
            *changed.pointer_mut(pointer).unwrap() = value;
            hook_secret(changed)
        };
        let base = application_secret(NAMESPACE, "shop", GITLAB_PATH);
        for (pointer, value) in [
            // Named for another application than the one that owns it
            ("/metadata/name", json!("site-cirrus-webhook")),
            ("/metadata/name", json!("shop")),
            ("/metadata/ownerReferences/0/name", json!("site")),
            // Owned by something that isn't a WebApplication
            ("/metadata/ownerReferences/0/kind", json!("Deployment")),
            ("/metadata/ownerReferences/0/apiVersion", json!("apps/v1")),
            ("/metadata/ownerReferences/0/controller", json!(false)),
            ("/metadata/ownerReferences", json!([])),
            // Not labelled as Cirrus labels it
            ("/metadata/labels/app.kubernetes.io~1managed-by", json!("someone")),
            ("/metadata/labels/app.kubernetes.io~1name", json!("site")),
            // The path in the data is another, or no path at all
            ("/data/path", json!(encoded(FORGEJO_PATH))),
            ("/data/path", json!(encoded("not-a-path"))),
            // No token to check anything against
            ("/data/token", json!("")),
        ] {
            assert_eq!(
                recognise(&changed(&base, pointer, value.clone()), GITLAB_PATH),
                None,
                "{pointer} {value}"
            );
        }
        let base = namespace_secret(NAMESPACE, FORGEJO_PATH);
        for (pointer, value) in [
            ("/metadata/name", json!("cirrus-forgejo-webhook-2")),
            ("/metadata/labels/app.kubernetes.io~1managed-by", json!("someone")),
            ("/data/secret", json!("")),
        ] {
            assert_eq!(
                recognise(&changed(&base, pointer, value.clone()), FORGEJO_PATH),
                None,
                "{pointer} {value}"
            );
        }
    }

    #[test]
    fn proof_is_checked_each_forge_s_way() {
        let body = b"{}";
        let signature = sign(TOKEN.as_bytes(), body);
        let with = |name: &'static str, value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(name, value.parse().unwrap());
            Proof::check(&headers, TOKEN, body)
        };
        let nothing = Proof::default();
        assert_eq!(
            with("X-Gitlab-Token", TOKEN),
            Proof {
                gitlab: true,
                ..nothing
            }
        );
        assert_eq!(
            with("X-Hub-Signature-256", &format!("sha256={signature}")),
            Proof {
                github: true,
                ..nothing
            }
        );
        assert_eq!(
            with("X-Forgejo-Signature", &signature),
            Proof {
                forgejo: true,
                ..nothing
            }
        );
        // Each only in its own header
        assert_eq!(with("X-Gitlab-Token", &signature), nothing);
        assert_eq!(with("X-Hub-Signature-256", &signature), nothing);
        assert_eq!(with("X-Forgejo-Signature", TOKEN), nothing);
        assert_eq!(Proof::check(&HeaderMap::new(), TOKEN, body), nothing);
        // No key is never proof
        assert_eq!(Proof::check(&HeaderMap::new(), "", body), nothing);
    }
}
