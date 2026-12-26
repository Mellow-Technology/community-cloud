//! @file
//! What Cirrus asks of Forgejo.
//!
//! Unlike GitLab, Forgejo can say when an image is pushed: a `package`
//! webhook fires as a container image lands in its registry, with the
//! image's name and tag. That's the signal, so whatever pushed the
//! image — Forgejo Actions, another CI, someone's laptop — rolls it out
//! the same way. The tag is matched back to a commit on the tracked
//! branch by its name, as for GitLab, and the digest behind it comes
//! from the registry itself (../registry.rs).
//!
//! A package event goes to hooks on the package's owner — the
//! organization or user — and to a repository's hooks only for
//! packages linked to that repository. Forgejo links an image to the
//! repository of the same name by itself. So:
//! - with the cluster's own Forgejo, where Cirrus is an administrator,
//!   each namespace's organization has one hook (./provision.rs),
//!   which hears about every image in it, whatever it's called;
//! - with any other, each application has a hook on its repository,
//!   which hears about the images linked to it, and the poll covers
//!   the rest.
//!
//! Every hook points at the namespace's address on Cirrus
//! (`/hooks/<path>`, five random words kept with the namespace's
//! secret; see ../hook_path/mod.rs) and is signed with the namespace's
//! secret, so one handler serves both.
//!
//! The administrator calls are for ./provision.rs: an organization, a
//! bot account in it, and a token for the bot. Forgejo won't mint a
//! token for another user, even for an administrator, so Cirrus gives
//! the bot a new random password, signs in as it once to make the
//! token, and keeps only the token.

use std::time::Duration;

use reqwest::StatusCode;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::Previous;
use crate::error::{Error, Result};

const TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

// How much of a refusal's body is kept in the error
const BODY_SHOWN: usize = 300;

// Forgejo's limit on user and organization names
pub const MAX_NAME: usize = 40;

/// The events a Cirrus hook asks for.
const HOOK_EVENTS: [&str; 1] = ["package"];

/// How a request is signed.
#[derive(Clone)]
enum Auth {
    Token(String),
    Basic { username: String, password: String },
}

/// A Forgejo instance, as one user.
#[derive(Clone)]
pub struct Forgejo {
    http: reqwest::Client,
    base: String,
    auth: Auth,
    // Whether an application chose the address, and so whether it's
    // held to public addresses. See outbound.rs.
    guarded: bool,
}

#[derive(Debug, Deserialize)]
struct Commit {
    sha: String,
}

#[derive(Debug, Deserialize)]
struct Tag {
    name: String,
    commit: TagCommit,
}

#[derive(Debug, Deserialize)]
struct TagCommit {
    sha: String,
}

#[derive(Debug, Deserialize)]
struct Hook {
    id: u64,
    #[serde(default)]
    config: HookConfig,
}

#[derive(Debug, Default, Deserialize)]
struct HookConfig {
    #[serde(default)]
    url: String,
}

#[derive(Debug, Deserialize)]
struct Team {
    id: u64,
    name: String,
}

#[derive(Debug, Deserialize)]
struct Token {
    sha1: String,
}

#[derive(Debug, Deserialize)]
struct RegistrationToken {
    token: String,
}

impl Forgejo {
    /// `base` is where Forgejo is reached, without /api/v1.
    ///
    /// For the cluster's own Forgejo, whose address the cluster chose:
    /// it's inside the cluster, where a tenant's choice may not point.
    pub fn with_token(base: &str, token: &str) -> Self {
        Self::new(base, Auth::Token(token.to_string()), false)
    }

    /// A Forgejo somewhere else, at an address an application's source
    /// names, which is held to public addresses.
    ///
    /// @param base
    /// @param token
    /// @returns
    pub fn elsewhere(base: &str, token: &str) -> Self {
        Self::new(base, Auth::Token(token.to_string()), true)
    }

    /// Signed in with a username and password: the administrator, or
    /// the bot when making its token.
    pub fn with_password(base: &str, username: &str, password: &str) -> Self {
        Self::new(
            base,
            Auth::Basic {
                username: username.to_string(),
                password: password.to_string(),
            },
            false,
        )
    }

    fn new(base: &str, auth: Auth, guarded: bool) -> Self {
        crate::install_crypto_provider();
        let builder = if guarded {
            crate::outbound::client()
        } else {
            reqwest::Client::builder()
        };
        Self {
            http: builder
                .connect_timeout(CONNECT_TIMEOUT)
                .timeout(TIMEOUT)
                .build()
                .expect("a reqwest client builds"),
            base: base.trim_end_matches('/').to_string(),
            auth,
            guarded,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}/api/v1{path}", self.base)
    }

    // A repository's path, owner/name, as it goes in a URL
    fn repo_url(&self, repository: &str, rest: &str) -> String {
        let path: Vec<String> = repository
            .split('/')
            .map(|part| urlencoding::encode(part).into_owned())
            .collect();
        self.url(&format!("/repos/{}{rest}", path.join("/")))
    }

    /// Send a request; Ok(None) for a 404, an error that says what was
    /// being done for anything else that isn't success.
    async fn send(&self, request: reqwest::RequestBuilder, what: &str) -> Result<Option<reqwest::Response>> {
        let request = match &self.auth {
            Auth::Token(token) => request.header("Authorization", format!("token {token}")),
            Auth::Basic { username, password } => request.basic_auth(username, Some(password)),
        };
        let sent = if self.guarded {
            crate::outbound::send(request).await.map_err(|error| error.to_string())
        } else {
            request.send().await.map_err(|error| error.to_string())
        };
        let response = sent.map_err(|error| Error::Forge(format!("{what}: Forgejo couldn't be reached: {error}")))?;
        let status = response.status();
        if status.is_success() {
            return Ok(Some(response));
        }
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let body = response.text().await.unwrap_or_default();
        Err(refusal(what, status, &body))
    }

    async fn get<T: DeserializeOwned>(&self, url: String, what: &str) -> Result<Option<T>> {
        match self.send(self.http.get(url), what).await? {
            Some(response) => Ok(Some(response.json().await?)),
            None => Ok(None),
        }
    }

    // A request whose 404 means something is missing that should be
    // there, rather than "not yet"
    async fn must(&self, request: reqwest::RequestBuilder, what: &str) -> Result<reqwest::Response> {
        self.send(request, what)
            .await?
            .ok_or_else(|| Error::Forge(format!("{what}: Forgejo answered 404 Not Found")))
    }

    // ---- Repositories ----

    /// The newest commits on a branch, newest first.
    pub async fn commits(&self, repository: &str, git_ref: &str, limit: u8) -> Result<Vec<String>> {
        let url = format!(
            "{}?sha={}&limit={limit}&stat=false&verification=false&files=false",
            self.repo_url(repository, "/commits"),
            urlencoding::encode(git_ref)
        );
        let what = format!("reading the commits on {repository}'s {git_ref}");
        let commits: Vec<Commit> = self
            .get(url, &what)
            .await?
            .ok_or_else(|| Error::Forge(format!("{what}: there's no such repository, or the token can't see it")))?;
        Ok(commits.into_iter().map(|commit| commit.sha).collect())
    }

    /// A repository's tags, as (name, commit), the newest first as
    /// Forgejo lists them.
    pub async fn tags(&self, repository: &str, limit: u8) -> Result<Vec<(String, String)>> {
        let url = format!("{}?limit={limit}", self.repo_url(repository, "/tags"));
        let what = format!("reading the tags on {repository}");
        let tags: Vec<Tag> = self
            .get(url, &what)
            .await?
            .ok_or_else(|| Error::Forge(format!("{what}: there's no such repository, or the token can't see it")))?;
        Ok(tags.into_iter().map(|tag| (tag.name, tag.commit.sha)).collect())
    }

    /// Make sure the repository has a hook at `url` for package events,
    /// signed with `secret`, and return its id.
    ///
    /// @param repository
    /// @param url
    /// @param secret
    /// @param previous
    /// @returns
    pub async fn ensure_repo_hook(
        &self,
        repository: &str,
        url: &str,
        secret: &str,
        previous: &Previous,
    ) -> Result<u64> {
        let hooks = self.repo_url(repository, "/hooks");
        self.ensure_hook(&hooks, url, secret, previous, &format!("the webhook on {repository}"))
            .await
    }

    /// Remove a repository's hook. One already gone counts as removed.
    pub async fn delete_repo_hook(&self, repository: &str, id: u64) -> Result<()> {
        let url = self.repo_url(repository, &format!("/hooks/{id}"));
        self.send(
            self.http.delete(url),
            &format!("removing webhook {id} from {repository}"),
        )
        .await?;
        Ok(())
    }

    /// Make sure an organization has a hook at `url` for package
    /// events, signed with `secret`, and return its id.
    ///
    /// @param org
    /// @param url
    /// @param secret
    /// @param previous
    /// @returns
    pub async fn ensure_org_hook(&self, org: &str, url: &str, secret: &str, previous: &Previous) -> Result<u64> {
        let hooks = self.url(&format!("/orgs/{}/hooks", urlencoding::encode(org)));
        self.ensure_hook(
            &hooks,
            url,
            secret,
            previous,
            &format!("the webhook on the organization {org}"),
        )
        .await
    }

    // An existing hook at the same address is updated rather than
    // duplicated, since Forgejo never shows a hook's secret to check.
    // So is the one Cirrus made before, when its address has changed:
    // it's moved, not left behind (super::hook_to_update).
    async fn ensure_hook(&self, hooks: &str, url: &str, secret: &str, previous: &Previous, what: &str) -> Result<u64> {
        let listed: Vec<Hook> = self
            .get(hooks.to_string(), &format!("listing {what}"))
            .await?
            .unwrap_or_default();
        let config = json!({ "url": url, "content_type": "json", "secret": secret });
        let existing = listed.iter().map(|hook| (hook.id, hook.config.url.as_str()));
        let response = match super::hook_to_update(existing, url, previous) {
            Some(id) => {
                let body = json!({ "active": true, "events": HOOK_EVENTS, "config": config });
                self.must(
                    self.http.patch(format!("{hooks}/{id}")).json(&body),
                    &format!("saving {what}"),
                )
                .await?
            }
            None => {
                let body = json!({ "type": "forgejo", "active": true, "events": HOOK_EVENTS, "config": config });
                self.must(self.http.post(hooks).json(&body), &format!("saving {what}"))
                    .await?
            }
        };
        let hook: Hook = response.json().await?;
        Ok(hook.id)
    }

    // ---- Administration, for ./provision.rs ----

    /// Make sure there's a private organization called `name`.
    pub async fn ensure_org(&self, name: &str, description: &str) -> Result<()> {
        let what = format!("making the organization {name}");
        if self
            .get::<Value>(self.url(&format!("/orgs/{}", urlencoding::encode(name))), &what)
            .await?
            .is_some()
        {
            return Ok(());
        }
        let body = json!({ "username": name, "visibility": "private", "description": description });
        self.must(self.http.post(self.url("/orgs")).json(&body), &what).await?;
        Ok(())
    }

    /// Make sure there's an account called `name`, which signs in only
    /// with a token.
    pub async fn ensure_user(&self, name: &str, email: &str, password: &str) -> Result<()> {
        let what = format!("making the account {name}");
        if self
            .get::<Value>(self.url(&format!("/users/{}", urlencoding::encode(name))), &what)
            .await?
            .is_some()
        {
            return Ok(());
        }
        let body = json!({
            "username": name,
            "email": email,
            "password": password,
            "must_change_password": false,
            "visibility": "private",
        });
        self.must(self.http.post(self.url("/admin/users")).json(&body), &what)
            .await?;
        Ok(())
    }

    /// Give an account a new password.
    pub async fn set_password(&self, name: &str, password: &str) -> Result<()> {
        let body = json!({ "password": password, "must_change_password": false });
        self.must(
            self.http
                .patch(self.url(&format!("/admin/users/{}", urlencoding::encode(name))))
                .json(&body),
            &format!("setting a password for {name}"),
        )
        .await?;
        Ok(())
    }

    /// Make sure the organization has a team called `team` that can
    /// write to every repository in it, packages and Actions included,
    /// with `member` in it.
    pub async fn ensure_team_member(&self, org: &str, team: &str, member: &str) -> Result<()> {
        let what = format!("giving {member} a team in {org}");
        let teams: Vec<Team> = self
            .get(self.url(&format!("/orgs/{}/teams", urlencoding::encode(org))), &what)
            .await?
            .unwrap_or_default();
        let id = match teams.iter().find(|each| each.name == team) {
            Some(found) => found.id,
            None => {
                let body = json!({
                    "name": team,
                    "description": "Cirrus, which rolls out what's pushed here",
                    "permission": "write",
                    "includes_all_repositories": true,
                    "can_create_org_repo": true,
                    "units": ["repo.code", "repo.packages", "repo.actions", "repo.releases"],
                });
                let response = self
                    .must(
                        self.http
                            .post(self.url(&format!("/orgs/{}/teams", urlencoding::encode(org))))
                            .json(&body),
                        &what,
                    )
                    .await?;
                response.json::<Team>().await?.id
            }
        };
        self.must(
            self.http
                .put(self.url(&format!("/teams/{id}/members/{}", urlencoding::encode(member)))),
            &what,
        )
        .await?;
        Ok(())
    }

    /// A new token called `name` for the account this client signs in
    /// as, replacing one of that name.
    pub async fn create_token(&self, user: &str, name: &str, scopes: &[&str]) -> Result<String> {
        let tokens = self.url(&format!("/users/{}/tokens", urlencoding::encode(user)));
        let what = format!("making a token for {user}");
        self.send(
            self.http.delete(format!("{tokens}/{}", urlencoding::encode(name))),
            &what,
        )
        .await?;
        let body = json!({ "name": name, "scopes": scopes });
        let response = self.must(self.http.post(tokens).json(&body), &what).await?;
        Ok(response.json::<Token>().await?.sha1)
    }

    /// A token a runner registers with, for an organization's runners.
    pub async fn runner_registration_token(&self, org: &str) -> Result<String> {
        let what = format!("getting a runner registration token for {org}");
        let token: RegistrationToken = self
            .get(
                self.url(&format!(
                    "/orgs/{}/actions/runners/registration-token",
                    urlencoding::encode(org)
                )),
                &what,
            )
            .await?
            .ok_or_else(|| Error::Forge(format!("{what}: Forgejo Actions may be off")))?;
        Ok(token.token)
    }
}

/// A runner, as Forgejo registered it: what goes in its `.runner` file.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct RegisteredRunner {
    pub id: String,
    pub uuid: String,
    pub token: String,
}

#[derive(Deserialize)]
struct Registered {
    runner: RegisteredRunner,
}

impl Forgejo {
    /// Register a runner with a registration token, as forgejo-runner
    /// register does: one request to the runner API, which speaks
    /// Connect's JSON form. Done by Cirrus rather than the runner, so
    /// the runner's credentials are kept in a Secret and a restarted
    /// pod doesn't register again.
    pub async fn register_runner(
        &self,
        registration_token: &str,
        name: &str,
        labels: &[&str],
    ) -> Result<RegisteredRunner> {
        let what = format!("registering the runner {name}");
        let body = json!({ "name": name, "token": registration_token, "version": "cirrus", "labels": labels });
        let response = self
            .must(
                self.http
                    .post(format!("{}/api/actions/runner.v1.RunnerService/Register", self.base))
                    .header("Connect-Protocol-Version", "1")
                    .json(&body),
                &what,
            )
            .await?;
        Ok(response.json::<Registered>().await?.runner)
    }
}

/// An error for a request Forgejo refused, with what it said.
fn refusal(what: &str, status: StatusCode, body: &str) -> Error {
    let said = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|parsed| parsed["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| body.trim().chars().take(BODY_SHOWN).collect());
    let advice = match status {
        StatusCode::UNAUTHORIZED => ": the token is wrong or has expired",
        StatusCode::FORBIDDEN => ": the token's scopes or its user's permissions don't allow it",
        _ => "",
    };
    Error::Forge(format!("{what} answered {status}{advice}. Forgejo said: {said}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{body_partial_json, header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn lists_commits_newest_first() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/repos/acme/shop/commits"))
            .and(query_param("sha", "main"))
            .and(query_param("limit", "3"))
            .and(header("Authorization", "token secret"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([{"sha": "bbb"}, {"sha": "aaa"}])))
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_token(&server.uri(), "secret");
        assert_eq!(
            forgejo.commits("acme/shop", "main", 3).await.unwrap(),
            vec!["bbb", "aaa"]
        );
    }

    #[tokio::test]
    async fn a_missing_repository_says_so() {
        let server = MockServer::start().await;
        let forgejo = Forgejo::with_token(&server.uri(), "secret");
        let error = forgejo.commits("acme/gone", "main", 3).await.unwrap_err().to_string();
        assert!(error.contains("no such repository"), "{error}");
    }

    #[tokio::test]
    async fn updates_a_hook_at_the_same_address_rather_than_adding_one() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/repos/acme/shop/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": 7, "config": {"url": "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut"}}
            ])))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/v1/repos/acme/shop/hooks/7"))
            .and(body_partial_json(
                json!({"events": ["package"], "config": {"secret": "s"}}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": 7})))
            .expect(1)
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_token(&server.uri(), "secret");
        let id = forgejo
            .ensure_repo_hook(
                "acme/shop",
                "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut",
                "s",
                &Previous::default(),
            )
            .await
            .unwrap();
        assert_eq!(id, 7);
    }

    // Hooks made when addresses named the namespace, which is where
    // every hook was before they were random words. The organization's
    // is known only by the id recorded for it (./provision.rs); a
    // repository's by `status.webhook`, id and address both.
    #[tokio::test]
    async fn moves_an_organization_s_hook_by_its_id_rather_than_adding_one() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/orgs/team/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": 2, "config": {"url": "https://ci.example/other"}},
                {"id": 5, "config": {"url": "http://cirrus/hooks/forgejo/namespace-example"}},
            ])))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/v1/orgs/team/hooks/5"))
            .and(body_partial_json(
                json!({"config": {"url": "http://cirrus/hooks/velvet-lantern-harbor-pebble-walnut", "secret": "s"}}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": 5})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_password(&server.uri(), "admin", "pw");
        let previous = Previous { id: Some(5), url: None };
        let id = forgejo
            .ensure_org_hook(
                "team",
                "http://cirrus/hooks/velvet-lantern-harbor-pebble-walnut",
                "s",
                &previous,
            )
            .await
            .unwrap();
        assert_eq!(id, 5);
    }

    #[tokio::test]
    async fn moves_a_repository_s_hook_found_by_its_old_address_rather_than_adding_one() {
        let old = "https://cirrus/hooks/forgejo/namespace-example";
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/repos/acme/shop/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": 7, "config": {"url": old}}
            ])))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/v1/repos/acme/shop/hooks/7"))
            .and(body_partial_json(
                json!({"config": {"url": "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut"}}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": 7})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_token(&server.uri(), "secret");
        // The id is another application's record of a hook since
        // replaced; the address still finds it
        let previous = Previous {
            id: Some(99),
            url: Some(old.to_string()),
        };
        let id = forgejo
            .ensure_repo_hook(
                "acme/shop",
                "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut",
                "s",
                &previous,
            )
            .await
            .unwrap();
        assert_eq!(id, 7);
    }

    #[tokio::test]
    async fn adds_a_forgejo_hook_for_package_events() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/orgs/team/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v1/orgs/team/hooks"))
            .and(body_partial_json(json!({"type": "forgejo", "events": ["package"]})))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({"id": 3})))
            .expect(1)
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_password(&server.uri(), "admin", "pw");
        assert_eq!(
            forgejo
                .ensure_org_hook("team", "http://cirrus/x", "s", &Previous::default())
                .await
                .unwrap(),
            3
        );
    }

    #[tokio::test]
    async fn makes_an_organization_only_when_there_isnt_one() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/orgs/team"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": 1})))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v1/orgs"))
            .respond_with(ResponseTemplate::new(201))
            .expect(0)
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_password(&server.uri(), "admin", "pw");
        forgejo.ensure_org("team", "").await.unwrap();
    }

    #[tokio::test]
    async fn replaces_a_token_of_the_same_name() {
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/api/v1/users/bot/tokens/cirrus"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/v1/users/bot/tokens"))
            .and(body_partial_json(
                json!({"name": "cirrus", "scopes": ["read:repository"]}),
            ))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({"sha1": "minted"})))
            .mount(&server)
            .await;
        let forgejo = Forgejo::with_password(&server.uri(), "bot", "pw");
        let token = forgejo
            .create_token("bot", "cirrus", &["read:repository"])
            .await
            .unwrap();
        assert_eq!(token, "minted");
    }

    #[test]
    fn refusals_say_what_forgejo_said() {
        let error = refusal(
            "doing it",
            StatusCode::FORBIDDEN,
            r#"{"message":"token does not have scope"}"#,
        )
        .to_string();
        assert!(error.contains("doing it answered 403"), "{error}");
        assert!(error.contains("token does not have scope"), "{error}");
    }
}

/// Against a real Forgejo, when FORGEJO_TEST_URL and
/// FORGEJO_TEST_ADMIN ("user:password") say where one is:
/// `cargo test -- --ignored live_forgejo`. Makes an organization, a
/// bot and a token, then a repository, a hook and commits, as
/// provisioning and the poll do.
#[cfg(test)]
mod live {
    use super::*;

    #[tokio::test]
    #[ignore]
    async fn live_forgejo() {
        let (Ok(url), Ok(admin)) = (std::env::var("FORGEJO_TEST_URL"), std::env::var("FORGEJO_TEST_ADMIN")) else {
            panic!("set FORGEJO_TEST_URL and FORGEJO_TEST_ADMIN");
        };
        let (user, password) = admin.split_once(':').expect("user:password");
        let admin = Forgejo::with_password(&url, user, password);
        let suffix = std::process::id();
        let org = format!("live-{suffix}");
        let bot = format!("cirrus-live-{suffix}");

        admin.ensure_org(&org, "a test").await.unwrap();
        admin.ensure_org(&org, "a test").await.unwrap();
        admin
            .ensure_user(&bot, &format!("{bot}@cirrus.invalid"), "First-pass-123456")
            .await
            .unwrap();
        admin.set_password(&bot, "Second-pass-123456").await.unwrap();
        admin.ensure_team_member(&org, "cirrus", &bot).await.unwrap();
        admin.ensure_team_member(&org, "cirrus", &bot).await.unwrap();
        let token = Forgejo::with_password(&url, &bot, "Second-pass-123456")
            .create_token(&bot, "cirrus", &crate::forge::provision::TOKEN_SCOPES)
            .await
            .unwrap();
        // Again, replacing it
        let token = Forgejo::with_password(&url, &bot, "Second-pass-123456")
            .create_token(&bot, "cirrus", &crate::forge::provision::TOKEN_SCOPES)
            .await
            .map(|again| {
                assert_ne!(again, token);
                again
            })
            .unwrap();

        // The bot makes a repository in the organization, as a person
        // would, and the poll reads its commits
        let as_bot = Forgejo::with_token(&url, &token);
        as_bot
            .send(
                as_bot
                    .http
                    .post(as_bot.url(&format!("/orgs/{org}/repos")))
                    .json(&json!({"name": "shop", "auto_init": true, "default_branch": "main", "private": true})),
                "making a repository",
            )
            .await
            .unwrap();
        let commits = as_bot.commits(&format!("{org}/shop"), "main", 5).await.unwrap();
        assert_eq!(commits.len(), 1);

        // A tag, and reading it back as the tag poll does
        as_bot
            .send(
                as_bot
                    .http
                    .post(as_bot.url(&format!("/repos/{org}/shop/tags")))
                    .json(&json!({"tag_name": "v1.0.0", "target": "main"})),
                "making a tag",
            )
            .await
            .unwrap();
        let tags = as_bot.tags(&format!("{org}/shop"), 10).await.unwrap();
        assert_eq!(tags, vec![("v1.0.0".to_string(), commits[0].clone())]);

        let first = admin
            .ensure_org_hook(&org, "http://cirrus.invalid/hooks/x", "s1", &Previous::default())
            .await
            .unwrap();
        let again = admin
            .ensure_org_hook(&org, "http://cirrus.invalid/hooks/x", "s2", &Previous::default())
            .await
            .unwrap();
        assert_eq!(first, again);
        // Moved to another address, by its id, rather than a second
        // one made
        let moved = admin
            .ensure_org_hook(
                &org,
                "http://cirrus.invalid/hooks/y",
                "s2",
                &Previous {
                    id: Some(first),
                    url: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(first, moved);
        let listed: Vec<Hook> = admin
            .get(admin.url(&format!("/orgs/{org}/hooks")), "listing the hooks")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].config.url, "http://cirrus.invalid/hooks/y");
        let repo_hook = as_bot
            .ensure_repo_hook(
                &format!("{org}/shop"),
                "http://cirrus.invalid/hooks/x",
                "s",
                &Previous::default(),
            )
            .await
            .unwrap();
        as_bot
            .delete_repo_hook(&format!("{org}/shop"), repo_hook)
            .await
            .unwrap();
        as_bot
            .delete_repo_hook(&format!("{org}/shop"), repo_hook)
            .await
            .unwrap();

        let registration = admin.runner_registration_token(&org).await.unwrap();
        let runner = Forgejo::with_token(&url, "")
            .register_runner(&registration, &bot, &["cc-build:host"])
            .await
            .unwrap();
        assert!(!runner.uuid.is_empty() && !runner.token.is_empty());
    }
}
