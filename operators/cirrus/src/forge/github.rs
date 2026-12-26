//! @file
//! What Cirrus asks of GitHub: a branch's newest commits, a
//! repository's tags, and a webhook on it.
//!
//! GitHub is followed the way another Forgejo is. The signal is an
//! image arriving in a registry, and the image is matched back to a
//! commit on the tracked branch by its tag, with the digest read from
//! the registry itself (../registry.rs). So nothing here knows about
//! GitHub Actions: whatever built the image, on GitHub's runners or
//! anywhere else, rolls out the same way, and the image can be in
//! GitHub's registry (ghcr.io) or any other the namespace can pull
//! from.
//!
//! The webhook is on the repository, one for each application, at
//! an address of the application's own (`/hooks/<path>`, five random
//! words; see ../hook_path/mod.rs), signed with the application's
//! own secret. It asks for three events, and each only means "look
//! now" (../webhook.rs):
//! - `registry_package` and `package`, which GitHub sends when a
//!   package linked to the repository is published. An image pushed
//!   by the repository's own workflow is linked to it; one pushed
//!   from elsewhere is only when its
//!   `org.opencontainers.image.source` label names the repository;
//! - `workflow_run`, for when a workflow finishes, which covers an
//!   image pushed to another registry, or one that isn't linked.
//!
//! What the events say is never trusted for what to run. Cirrus asks
//! GitHub for the branch's commits and the registry for the image
//! itself, as the poll does, so a hook that says too little, or one
//! of an event not listed here, costs nothing but the question.
//!
//! The API is at api.github.com for github.com, at
//! `api.<host>` for GitHub Enterprise Cloud with data residency
//! (`<name>.ghe.com`), and under `/api/v3` on a GitHub Enterprise
//! Server.
//!
//! Only the handful of endpoints Cirrus needs are here, through
//! reqwest, as for the other forges.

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

// The version of the REST API these calls were written against, which
// GitHub keeps answering as it was while it's supported
const API_VERSION: &str = "2022-11-28";

// GitHub refuses a request with no User-Agent
const USER_AGENT: &str = concat!("cirrus/", env!("CARGO_PKG_VERSION"));

// The most GitHub lists on one page. Tags come in no useful order, so
// as many as one request gives are read, and sorted here.
const PAGE: u8 = 100;

/// The events a Cirrus hook asks for.
pub const HOOK_EVENTS: [&str; 3] = ["registry_package", "package", "workflow_run"];

/// A GitHub instance, as the token's user.
#[derive(Clone)]
pub struct GitHub {
    http: reqwest::Client,
    api: String,
    token: String,
}

#[derive(Debug, Deserialize)]
struct Commit {
    sha: String,
}

#[derive(Debug, Deserialize)]
struct Tag {
    name: String,
    commit: Commit,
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

/// Where a GitHub's REST API is, from the address people use for it.
pub fn api_url(url: &str) -> String {
    let base = url.trim().trim_end_matches('/');
    let (scheme, host) = base.split_once("://").unwrap_or(("https", base));
    let host = host.to_ascii_lowercase();
    if host == "github.com" || host == "www.github.com" {
        "https://api.github.com".to_string()
    } else if host.ends_with(".ghe.com") {
        format!("{scheme}://api.{host}")
    } else {
        format!("{scheme}://{host}/api/v3")
    }
}

impl GitHub {
    /// `url` is the address people use: https://github.com, or a
    /// GitHub Enterprise's own.
    pub fn new(url: &str, token: &str) -> Self {
        Self::at(&api_url(url), token)
    }

    /// With the API's own address, for anything that isn't a real
    /// GitHub.
    pub fn at(api: &str, token: &str) -> Self {
        crate::install_crypto_provider();
        Self {
            // The GitHub is whatever the application's source names
            http: crate::outbound::client()
                .connect_timeout(CONNECT_TIMEOUT)
                .timeout(TIMEOUT)
                .user_agent(USER_AGENT)
                .build()
                .expect("a reqwest client builds"),
            api: api.trim_end_matches('/').to_string(),
            token: token.to_string(),
        }
    }

    // A repository's path, owner/name, as it goes in a URL
    fn repo_url(&self, repository: &str, rest: &str) -> String {
        let path: Vec<String> = repository
            .split('/')
            .map(|part| urlencoding::encode(part).into_owned())
            .collect();
        format!("{}/repos/{}{rest}", self.api, path.join("/"))
    }

    /// Send a request; Ok(None) for a 404, an error that says what was
    /// being done for anything else that isn't success.
    async fn send(&self, request: reqwest::RequestBuilder, what: &str) -> Result<Option<reqwest::Response>> {
        let request = request
            .bearer_auth(&self.token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", API_VERSION);
        let response = crate::outbound::send(request)
            .await
            .map_err(|error| Error::Forge(format!("{what}: GitHub couldn't be reached: {error}")))?;
        let status = response.status();
        if status.is_success() {
            return Ok(Some(response));
        }
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let limited = response
            .headers()
            .get("x-ratelimit-remaining")
            .is_some_and(|left| left == "0")
            || response.headers().contains_key("retry-after");
        let body = response.text().await.unwrap_or_default();
        Err(refusal(what, status, limited, &body))
    }

    async fn get<T: DeserializeOwned>(&self, url: String, what: &str) -> Result<Option<T>> {
        match self.send(self.http.get(url), what).await? {
            Some(response) => Ok(Some(response.json().await?)),
            None => Ok(None),
        }
    }

    /// The newest commits on a branch, newest first.
    pub async fn commits(&self, repository: &str, git_ref: &str, limit: u8) -> Result<Vec<String>> {
        let url = format!(
            "{}?sha={}&per_page={limit}",
            self.repo_url(repository, "/commits"),
            urlencoding::encode(git_ref)
        );
        let what = format!("reading the commits on {repository}'s {git_ref}");
        let commits: Vec<Commit> = self.get(url, &what).await?.ok_or_else(|| missing(&what))?;
        Ok(commits.into_iter().map(|commit| commit.sha).collect())
    }

    /// A repository's tags, as (name, commit): the first hundred, in
    /// GitHub's order, which isn't by age.
    pub async fn tags(&self, repository: &str) -> Result<Vec<(String, String)>> {
        let url = format!("{}?per_page={PAGE}", self.repo_url(repository, "/tags"));
        let what = format!("reading the tags on {repository}");
        let tags: Vec<Tag> = self.get(url, &what).await?.ok_or_else(|| missing(&what))?;
        Ok(tags.into_iter().map(|tag| (tag.name, tag.commit.sha)).collect())
    }

    /// Make sure the repository has a hook at `url` for HOOK_EVENTS,
    /// signed with `secret`, and return its id. One already at the
    /// address is updated rather than duplicated, since GitHub never
    /// shows a hook's secret to check. So is the hook Cirrus made
    /// before, when its address has changed: it's moved, not left
    /// behind (super::hook_to_update).
    ///
    /// @param repository
    /// @param url
    /// @param secret
    /// @param previous
    /// @returns
    pub async fn ensure_hook(&self, repository: &str, url: &str, secret: &str, previous: &Previous) -> Result<u64> {
        let hooks = self.repo_url(repository, "/hooks");
        let what = format!("the webhook on {repository}");
        // A 404 here is how GitHub answers a token that can see the
        // repository but can't manage its hooks
        let listed: Vec<Hook> = self
            .get(format!("{hooks}?per_page={PAGE}"), &format!("listing {what}"))
            .await?
            .ok_or_else(|| {
                Error::Forge(format!(
                    "listing {what}: GitHub answered 404 Not Found. The token can't manage the repository's \
                     webhooks: a fine-grained token needs the Webhooks permission (read and write), a classic \
                     one the admin:repo_hook scope, and its user has to be an administrator of the repository"
                ))
            })?;
        let config = json!({ "url": url, "content_type": "json", "secret": secret, "insecure_ssl": "0" });
        let body = json!({ "active": true, "events": HOOK_EVENTS, "config": config });
        let existing = listed.iter().map(|hook| (hook.id, hook.config.url.as_str()));
        let request = match super::hook_to_update(existing, url, previous) {
            Some(id) => self.http.patch(format!("{hooks}/{id}")).json(&body),
            None => {
                let mut body = body;
                body["name"] = json!("web");
                self.http.post(&hooks).json(&body)
            }
        };
        let saving = format!("saving {what}");
        let response = self
            .send(request, &saving)
            .await?
            .ok_or_else(|| Error::Forge(format!("{saving}: GitHub answered 404 Not Found")))?;
        let hook: Hook = response.json().await?;
        Ok(hook.id)
    }

    /// Remove a repository's hook. One already gone counts as removed.
    pub async fn delete_hook(&self, repository: &str, id: u64) -> Result<()> {
        let url = self.repo_url(repository, &format!("/hooks/{id}"));
        self.send(
            self.http.delete(url),
            &format!("removing webhook {id} from {repository}"),
        )
        .await?;
        Ok(())
    }
}

// GitHub answers 404 for a private repository the token can't see, as
// for one that isn't there
fn missing(what: &str) -> Error {
    Error::Forge(format!(
        "{what}: there's no such repository or branch, or the token can't see it"
    ))
}

/// A refusal, with what GitHub said and what usually fixes it.
fn refusal(what: &str, status: StatusCode, limited: bool, body: &str) -> Error {
    let said = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|parsed| parsed["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| body.trim().chars().take(BODY_SHOWN).collect());
    let advice = match status {
        StatusCode::UNAUTHORIZED => ": the token is wrong, has expired or was revoked",
        // GitHub uses both for its rate limits, and says so in headers
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS if limited => {
            ": GitHub is limiting how often this token may ask, and it's tried again later"
        }
        StatusCode::FORBIDDEN => {
            ": the token's permissions don't allow it, or its organization hasn't approved the token"
        }
        _ => "",
    };
    Error::Forge(format!("{what} answered {status}{advice}. GitHub said: {said}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{body_partial_json, header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn the_api_is_found_from_the_address_people_use() {
        assert_eq!(api_url("https://github.com"), "https://api.github.com");
        assert_eq!(api_url("https://GitHub.com/"), "https://api.github.com");
        assert_eq!(api_url("https://acme.ghe.com"), "https://api.acme.ghe.com");
        assert_eq!(api_url("https://git.acme.example/"), "https://git.acme.example/api/v3");
        assert_eq!(api_url("http://ghes.internal:8080"), "http://ghes.internal:8080/api/v3");
    }

    #[tokio::test]
    async fn lists_commits_newest_first_as_github_wants_to_be_asked() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/shop/commits"))
            .and(query_param("sha", "release/2"))
            .and(query_param("per_page", "3"))
            .and(header("Authorization", "Bearer secret"))
            .and(header("Accept", "application/vnd.github+json"))
            .and(header("X-GitHub-Api-Version", API_VERSION))
            .and(header("User-Agent", USER_AGENT))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([{"sha": "bbb"}, {"sha": "aaa"}])))
            .mount(&server)
            .await;
        let github = GitHub::at(&server.uri(), "secret");
        assert_eq!(
            github.commits("acme/shop", "release/2", 3).await.unwrap(),
            vec!["bbb", "aaa"]
        );
    }

    #[tokio::test]
    async fn lists_tags_with_their_commits() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/shop/tags"))
            .and(query_param("per_page", "100"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"name": "v1.2.0", "commit": {"sha": "bbb", "url": "https://api.github.com/x"}},
                {"name": "v1.10.0", "commit": {"sha": "ccc"}},
            ])))
            .mount(&server)
            .await;
        let github = GitHub::at(&server.uri(), "secret");
        assert_eq!(
            github.tags("acme/shop").await.unwrap(),
            vec![
                ("v1.2.0".to_string(), "bbb".to_string()),
                ("v1.10.0".to_string(), "ccc".to_string())
            ]
        );
    }

    #[tokio::test]
    async fn a_missing_repository_says_so() {
        let server = MockServer::start().await;
        let github = GitHub::at(&server.uri(), "secret");
        let error = github.commits("acme/gone", "main", 3).await.unwrap_err().to_string();
        assert!(error.contains("no such repository"), "{error}");
    }

    #[tokio::test]
    async fn adds_a_hook_for_the_events_that_mean_look_now() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/shop/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": 2, "config": {"url": "https://ci.example/other"}}
            ])))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/repos/acme/shop/hooks"))
            .and(body_partial_json(json!({
                "name": "web",
                "active": true,
                "events": ["registry_package", "package", "workflow_run"],
                "config": {"url": "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut", "content_type": "json", "secret": "s"},
            })))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({"id": 9})))
            .expect(1)
            .mount(&server)
            .await;
        let github = GitHub::at(&server.uri(), "secret");
        let id = github
            .ensure_hook(
                "acme/shop",
                "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut",
                "s",
                &Previous::default(),
            )
            .await
            .unwrap();
        assert_eq!(id, 9);
    }

    #[tokio::test]
    async fn updates_a_hook_at_the_same_address_rather_than_adding_one() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/shop/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": 7, "config": {"url": "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut"}}
            ])))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/repos/acme/shop/hooks/7"))
            .and(body_partial_json(json!({"config": {"secret": "s"}})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": 7})))
            .expect(1)
            .mount(&server)
            .await;
        let github = GitHub::at(&server.uri(), "secret");
        let id = github
            .ensure_hook(
                "acme/shop",
                "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut",
                "s",
                &Previous::default(),
            )
            .await
            .unwrap();
        assert_eq!(id, 7);
    }

    // A hook made when addresses named the namespace and application,
    // which is where every hook was before they were random words
    const OLD_ADDRESS: &str = "https://cirrus/hooks/github/namespace-example/shop";

    async fn moves_hook_7(previous: Previous) {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/shop/hooks"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"id": 2, "config": {"url": "https://ci.example/other"}},
                {"id": 7, "config": {"url": OLD_ADDRESS}},
            ])))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/repos/acme/shop/hooks/7"))
            .and(body_partial_json(
                json!({"config": {"url": "https://cirrus/hooks/velvet-lantern-harbor-pebble-walnut", "secret": "s"}}),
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
        let github = GitHub::at(&server.uri(), "secret");
        let id = github
            .ensure_hook(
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
    async fn moves_the_hook_it_made_to_a_new_address_rather_than_adding_one() {
        moves_hook_7(Previous {
            id: Some(7),
            url: Some(OLD_ADDRESS.to_string()),
        })
        .await;
    }

    #[tokio::test]
    async fn finds_the_hook_to_move_by_its_old_address_when_its_id_isn_t_there() {
        moves_hook_7(Previous {
            id: Some(99),
            url: Some(OLD_ADDRESS.to_string()),
        })
        .await;
    }

    #[tokio::test]
    async fn a_token_that_can_t_manage_hooks_is_told_what_it_needs() {
        let server = MockServer::start().await;
        let github = GitHub::at(&server.uri(), "secret");
        let error = github
            .ensure_hook("acme/shop", "https://cirrus/x", "s", &Previous::default())
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("Webhooks permission"), "{error}");
        assert!(error.contains("admin:repo_hook"), "{error}");
    }

    #[tokio::test]
    async fn a_refusal_keeps_what_github_said_and_tells_a_rate_limit_apart() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/shop/commits"))
            .respond_with(
                ResponseTemplate::new(403)
                    .insert_header("x-ratelimit-remaining", "0")
                    .set_body_json(json!({"message": "API rate limit exceeded"})),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/repos/acme/closed/commits"))
            .respond_with(
                ResponseTemplate::new(403).set_body_json(json!({"message": "Resource not accessible by token"})),
            )
            .mount(&server)
            .await;
        let github = GitHub::at(&server.uri(), "secret");
        let limited = github.commits("acme/shop", "main", 3).await.unwrap_err().to_string();
        assert!(limited.contains("limiting how often"), "{limited}");
        assert!(limited.contains("API rate limit exceeded"), "{limited}");
        let refused = github.commits("acme/closed", "main", 3).await.unwrap_err().to_string();
        assert!(refused.contains("permissions don't allow it"), "{refused}");
        assert!(refused.contains("Resource not accessible"), "{refused}");
    }

    #[tokio::test]
    async fn a_hook_already_gone_counts_as_removed() {
        let server = MockServer::start().await;
        let github = GitHub::at(&server.uri(), "secret");
        github.delete_hook("acme/shop", 7).await.unwrap();
    }
}
