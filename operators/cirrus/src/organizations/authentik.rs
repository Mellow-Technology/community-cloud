//! @file
//! Authentik's API, as far as organizations' people need it: groups,
//! who's in them, looking someone up by address, and invitations.
//!
//! Cirrus has an account of its own there, set up by the installer
//! (k8s/operators/cirrus/Cirrus.blueprint.yaml), that can change the
//! groups and invitations it made and no others. So a group this can't
//! see may well exist: making one is how that's found out.
//!
//! Two things about the API that shape this. A list of things the
//! account may see none of is refused with a 403, the same as a token
//! that's no good, so the token is checked first, by asking who it
//! belongs to. And an invitation's email links to whatever host the
//! request to send it named, so every request names the one people use,
//! though it's sent to the Service inside the cluster.

use std::time::Duration;

use k8s_openapi::api::core::v1::Secret;
use k8s_openapi::jiff::Timestamp;
use kube::{Api, Client};
use reqwest::header::{HOST, HeaderValue};
use reqwest::{Method, StatusCode, Url};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::error::{Error, Result};
use crate::settings::Settings;

// The Secret the installer keeps the token in, beside Cirrus, and the
// flow an invitation leads to: installer/src/cli/commands/CirrusAuthentik.ts
// and the blueprint, which the installer's tests hold these to
const SECRET_NAMESPACE: &str = "community-cloud";
const SECRET_NAME: &str = "cirrus-authentik";
const SECRET_KEY: &str = "password";
const JOIN_FLOW: &str = "community-cloud-join";

// Authentik's own, with the link and when it expires. The name the API
// documents as the default, "invitation", isn't one it can find
const INVITATION_TEMPLATE: &str = "email/invitation.html";

// Within what a person waiting on a change would put up with, and past
// what Authentik takes to answer anything here
const TIMEOUT: Duration = Duration::from_secs(20);

// The most Authentik gives in one page
const PAGE_SIZE: &str = "100";

/// Somebody with an account.
#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Person {
    pub pk: i64,
    #[serde(default)]
    pub email: String,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Group {
    pub pk: String,
    pub name: String,
    #[serde(default)]
    pub attributes: Value,
    #[serde(default, rename = "users_obj")]
    users: Option<Vec<Person>>,
}

impl Group {
    pub fn people(&self) -> &[Person] {
        self.users.as_deref().unwrap_or_default()
    }
}

#[derive(Deserialize, Clone, Debug)]
pub struct Invitation {
    pub pk: String,
    #[serde(default)]
    pub expires: Option<Timestamp>,
    #[serde(default)]
    pub fixed_data: Value,
}

impl Invitation {
    /// Something Cirrus wrote in it when making it.
    pub fn says(&self, key: &str) -> &str {
        self.fixed_data.get(key).and_then(Value::as_str).unwrap_or_default()
    }

    /// Whether it was sent, and not only made.
    pub fn is_sent(&self) -> bool {
        self.fixed_data.get("sent").and_then(Value::as_bool).unwrap_or(false)
    }
}

#[derive(Deserialize)]
struct Page<T> {
    pagination: Pagination,
    results: Vec<T>,
}

/// An OAuth2 provider, as far as its redirects go.
#[derive(Deserialize)]
struct Provider {
    pk: i64,
    name: String,
    #[serde(default)]
    redirect_uris: Vec<Redirect>,
}

#[derive(Deserialize)]
struct Redirect {
    #[serde(default)]
    matching_mode: String,
    url: String,
}

#[derive(Deserialize)]
struct Pagination {
    /// The next page's number, and 0 on the last
    next: f64,
}

pub struct Authentik {
    http: reqwest::Client,
    base: Url,
    token: String,
    /// The host and scheme people use
    public: Option<(HeaderValue, String)>,
}

fn unreachable(error: reqwest::Error) -> Error {
    // Its own words are only that sending failed; the last cause says
    // why. Not the URL, which has the address looked up in it
    let error = error.without_url();
    let mut cause: &dyn std::error::Error = &error;
    while let Some(next) = cause.source() {
        cause = next;
    }
    Error::Authentik(format!("couldn't be reached: {cause}"))
}

impl Authentik {
    /// Signed in with the account the installer made, or nothing when
    /// it hasn't made one.
    pub async fn connect(client: &Client, settings: &Settings) -> Result<Option<Self>> {
        let secret = Api::<Secret>::namespaced(client.clone(), SECRET_NAMESPACE)
            .get_opt(SECRET_NAME)
            .await?;
        let Some(secret) = secret else { return Ok(None) };
        let token = secret
            .data
            .and_then(|mut data| data.remove(SECRET_KEY))
            .and_then(|value| String::from_utf8(value.0).ok())
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty())
            .ok_or_else(|| {
                Error::Config(format!(
                    "the Secret {SECRET_NAMESPACE}/{SECRET_NAME} has no token in it"
                ))
            })?;
        let authentik = Self::new(
            &settings.authentik_url,
            settings.authentik_public_url.as_deref(),
            &token,
        )?;
        authentik.check().await?;
        Ok(Some(authentik))
    }

    pub fn new(url: &str, public: Option<&str>, token: &str) -> Result<Self> {
        // A client can't be built without one
        crate::install_crypto_provider();
        let bad = |what: &str| Error::Config(format!("Authentik's address, \"{what}\", can't be read"));
        let public = match public {
            None => None,
            Some(text) => {
                let parsed = Url::parse(text).map_err(|_| bad(text))?;
                let host = parsed.host_str().ok_or_else(|| bad(text))?;
                let host = match parsed.port() {
                    Some(port) => format!("{host}:{port}"),
                    None => host.to_string(),
                };
                let host = HeaderValue::from_str(&host).map_err(|_| bad(text))?;
                Some((host, parsed.scheme().to_string()))
            }
        };
        Ok(Self {
            http: reqwest::Client::builder()
                .timeout(TIMEOUT)
                // Its API sends nobody anywhere; following one would
                // take the token along
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(unreachable)?,
            base: Url::parse(url).map_err(|_| bad(url))?,
            token: token.to_string(),
            public,
        })
    }

    /// Whether an invitation could have a link in it that works.
    pub fn can_invite(&self) -> bool {
        self.public.is_some()
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<(StatusCode, String)> {
        let mut url = self
            .base
            .join(&format!("/api/v3{path}"))
            .map_err(|_| Error::Authentik(format!("{path} isn't a path")))?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let mut request = self.http.request(method, url).bearer_auth(&self.token);
        if let Some((host, scheme)) = &self.public {
            request = request.header(HOST, host).header("X-Forwarded-Proto", scheme);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(unreachable)?;
        let status = response.status();
        Ok((status, response.text().await.map_err(unreachable)?))
    }

    async fn ask(&self, method: Method, path: &str, body: Option<Value>) -> Result<String> {
        let (status, text) = self.send(method, path, &[], body).await?;
        if status.is_success() {
            Ok(text)
        } else {
            Err(refused(path, status, &text))
        }
    }

    /// Everything of a kind the account may see.
    async fn list<T: DeserializeOwned>(&self, path: &str, query: &[(&str, &str)]) -> Result<Vec<T>> {
        let mut found = Vec::new();
        let mut page = 1;
        loop {
            let number = page.to_string();
            let mut query = query.to_vec();
            query.extend([("page_size", PAGE_SIZE), ("page", number.as_str())]);
            let (status, text) = self.send(Method::GET, path, &query, None).await?;
            // None it may see; see the top of this file
            if status == StatusCode::FORBIDDEN {
                return Ok(found);
            }
            if !status.is_success() {
                return Err(refused(path, status, &text));
            }
            let Page { pagination, results } = read::<Page<T>>(path, &text)?;
            found.extend(results);
            if pagination.next as u64 <= page {
                return Ok(found);
            }
            page = pagination.next as u64;
        }
    }

    /// Whether the token is one Authentik takes.
    async fn check(&self) -> Result<()> {
        let (status, text) = self.send(Method::GET, "/core/users/me/", &[], None).await?;
        match status {
            status if status.is_success() => Ok(()),
            StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => Err(Error::Authentik(
                "it doesn't know Cirrus's token; run the installer's cirrus package again".to_string(),
            )),
            status => Err(refused("/core/users/me/", status, &text)),
        }
    }

    /// Tell Authentik the addresses the environments' client may send
    /// people back to, exactly these and no others. Nothing is sent
    /// when it has them already.
    ///
    /// @param name the provider's name
    /// @param wanted
    /// @returns
    pub async fn set_redirects(&self, name: &str, wanted: &std::collections::BTreeSet<String>) -> Result<()> {
        let path = "/providers/oauth2/";
        let found: Vec<Provider> = self.list(path, &[("name", name)]).await?;
        let Some(provider) = found.into_iter().find(|provider| provider.name == name) else {
            return Err(Error::Authentik(format!(
                "it has no provider called {name} that Cirrus may see; run the installer's cirrus package again"
            )));
        };
        let has: std::collections::BTreeSet<String> = provider
            .redirect_uris
            .iter()
            .map(|redirect| redirect.url.clone())
            .collect();
        let exact = provider
            .redirect_uris
            .iter()
            .all(|redirect| redirect.matching_mode == "strict");
        if &has == wanted && exact {
            return Ok(());
        }
        let redirects: Vec<Value> = wanted
            .iter()
            .map(|url| json!({ "matching_mode": "strict", "url": url }))
            .collect();
        self.ask(
            Method::PATCH,
            &format!("{path}{}/", provider.pk),
            Some(json!({ "redirect_uris": redirects })),
        )
        .await?;
        Ok(())
    }

    /// One of Cirrus's groups, with who's in it.
    pub async fn group(&self, name: &str) -> Result<Option<Group>> {
        Ok(self
            .list::<Group>("/core/groups/", &[("name", name), ("include_users", "true")])
            .await?
            .into_iter()
            .find(|group| group.name == name))
    }

    /// Make a group, or nothing when there's one by the name that isn't
    /// Cirrus's.
    pub async fn make_group(&self, name: &str, attributes: &Value) -> Result<Option<Group>> {
        let path = "/core/groups/";
        let body = json!({ "name": name, "attributes": attributes });
        let (status, text) = self.send(Method::POST, path, &[], Some(body)).await?;
        if status == StatusCode::BAD_REQUEST
            && serde_json::from_str::<Value>(&text).is_ok_and(|problems| problems.get("name").is_some())
        {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(refused(path, status, &text));
        }
        read(path, &text).map(Some)
    }

    pub async fn set_attributes(&self, group: &Group, attributes: &Value) -> Result<()> {
        let path = format!("/core/groups/{}/", group.pk);
        self.ask(Method::PATCH, &path, Some(json!({ "attributes": attributes })))
            .await
            .map(drop)
    }

    pub async fn delete_group(&self, group: &Group) -> Result<()> {
        self.delete(&format!("/core/groups/{}/", group.pk)).await
    }

    pub async fn add(&self, group: &Group, person: i64) -> Result<()> {
        let path = format!("/core/groups/{}/add_user/", group.pk);
        self.ask(Method::POST, &path, Some(json!({ "pk": person })))
            .await
            .map(drop)
    }

    pub async fn remove(&self, group: &Group, person: i64) -> Result<()> {
        let path = format!("/core/groups/{}/remove_user/", group.pk);
        self.ask(Method::POST, &path, Some(json!({ "pk": person })))
            .await
            .map(drop)
    }

    /// Everyone whose account has this address, which Authentik doesn't
    /// keep to one. Its own filter minds capitals, so this searches and
    /// compares.
    pub async fn people(&self, email: &str) -> Result<Vec<Person>> {
        let query = [
            ("search", email),
            ("type", "internal"),
            ("type", "external"),
            ("include_groups", "false"),
            ("include_roles", "false"),
        ];
        Ok(self
            .list::<Person>("/core/users/", &query)
            .await?
            .into_iter()
            .filter(|person| person.email.trim().to_lowercase() == email)
            .collect())
    }

    /// Every invitation Cirrus made for an organization.
    pub async fn invitations(&self, organization: &str) -> Result<Vec<Invitation>> {
        Ok(self
            .list::<Invitation>("/stages/invitation/invitations/", &[])
            .await?
            .into_iter()
            .filter(|invitation| invitation.says("organization") == organization)
            .collect())
    }

    pub async fn make_invitation(&self, name: &str, expires: Timestamp, says: &Value) -> Result<Invitation> {
        #[derive(Deserialize)]
        struct Flow {
            pk: String,
        }
        let flow = format!("/flows/instances/{JOIN_FLOW}/");
        let flow: Flow = read(&flow, &self.ask(Method::GET, &flow, None).await?)?;
        let path = "/stages/invitation/invitations/";
        let body = json!({
            "name": name,
            "flow": flow.pk,
            "expires": expires.to_string(),
            // Kept until Cirrus deletes it; the blueprint says why
            "single_use": false,
            "fixed_data": says,
        });
        read(path, &self.ask(Method::POST, path, Some(body)).await?)
    }

    pub async fn change_invitation(&self, invitation: &Invitation, says: &Value) -> Result<()> {
        let path = format!("/stages/invitation/invitations/{}/", invitation.pk);
        self.ask(Method::PATCH, &path, Some(json!({ "fixed_data": says })))
            .await
            .map(drop)
    }

    /// Where an invitation is accepted, when people can reach Authentik.
    pub fn join_link(&self, invitation: &Invitation) -> Option<String> {
        let (host, scheme) = self.public.as_ref()?;
        let host = host.to_str().ok()?;
        Some(format!(
            "{scheme}://{host}/if/flow/{JOIN_FLOW}/?itoken={}",
            invitation.pk
        ))
    }

    /// Have Authentik email an invitation, on a cluster without the
    /// mailer. It answers before it has
    /// sent anything, so a mail server that won't take it shows in
    /// Authentik's own log and not here.
    pub async fn email_invitation(&self, invitation: &Invitation, email: &str) -> Result<()> {
        let path = format!("/stages/invitation/invitations/{}/send_email/", invitation.pk);
        let body = json!({ "email_addresses": [email], "template": INVITATION_TEMPLATE });
        self.ask(Method::POST, &path, Some(body)).await.map(drop)
    }

    pub async fn delete_invitation(&self, invitation: &Invitation) -> Result<()> {
        self.delete(&format!("/stages/invitation/invitations/{}/", invitation.pk))
            .await
    }

    async fn delete(&self, path: &str) -> Result<()> {
        let (status, text) = self.send(Method::DELETE, path, &[], None).await?;
        if status.is_success() || status == StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(refused(path, status, &text))
        }
    }
}

// How much of an answer to show: enough for Authentik's own sentence,
// and not a whole error page in a condition
const SHOWN: usize = 200;

fn refused(path: &str, status: StatusCode, text: &str) -> Error {
    let shown: String = text.chars().take(SHOWN).collect();
    Error::Authentik(format!("{path} answered {status}: {shown}"))
}

fn read<T: DeserializeOwned>(path: &str, text: &str) -> Result<T> {
    serde_json::from_str(text)
        .map_err(|error| Error::Authentik(format!("{path} answered with something else: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    async fn authentik(server: &MockServer) -> Authentik {
        Authentik::new(&server.uri(), Some("https://auth.example.test"), "token").unwrap()
    }

    fn page(next: u64, results: Value) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(json!({ "pagination": { "next": next }, "results": results }))
    }

    #[tokio::test]
    async fn seeing_nothing_is_not_being_refused_but_a_bad_token_is() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "detail": "no" })))
            .mount(&server)
            .await;
        let authentik = authentik(&server).await;
        assert!(authentik.group("k8s-org-acme-member").await.unwrap().is_none());
        assert!(authentik.invitations("acme").await.unwrap().is_empty());
        assert!(authentik.check().await.unwrap_err().to_string().contains("token"));
    }

    #[tokio::test]
    async fn every_page_is_read_and_addresses_compared_without_capitals() {
        let server = MockServer::start().await;
        Mock::given(path("/api/v3/core/users/"))
            .and(query_param("page", "1"))
            .respond_with(page(2, json!([{ "pk": 1, "email": "joana@acme.example" }])))
            .mount(&server)
            .await;
        Mock::given(path("/api/v3/core/users/"))
            .and(query_param("page", "2"))
            .respond_with(page(0, json!([{ "pk": 2, "email": "Ana@Acme.example" }])))
            .mount(&server)
            .await;
        let found = authentik(&server).await.people("ana@acme.example").await.unwrap();
        assert_eq!(found.iter().map(|person| person.pk).collect::<Vec<_>>(), [2]);
    }

    #[tokio::test]
    async fn a_name_that_is_taken_is_told_from_a_failure() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(400).set_body_json(json!({ "name": ["already exists"] })))
            .mount(&server)
            .await;
        let authentik = authentik(&server).await;
        let made = authentik.make_group("k8s-org-acme-member", &json!({})).await;
        assert!(made.unwrap().is_none());
    }

    #[tokio::test]
    async fn an_invitation_is_sent_in_the_name_people_know() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("host", "auth.example.test"))
            .and(header("x-forwarded-proto", "https"))
            .and(header("authorization", "Bearer token"))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;
        let invitation: Invitation = serde_json::from_value(json!({ "pk": "one" })).unwrap();
        // The link Authentik would put in its own
        assert_eq!(
            authentik(&server).await.join_link(&invitation).as_deref(),
            Some("https://auth.example.test/if/flow/community-cloud-join/?itoken=one")
        );
        authentik(&server)
            .await
            .email_invitation(&invitation, "ana@acme.example")
            .await
            .unwrap();
    }
}
