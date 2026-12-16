//! @file
//! Who may ask for an email, and what they're told.
//!
//! Every request carries the caller's own service account token, made
//! for the mailer and nobody else, and the API server is asked whose it
//! is. The network policy beside the Deployment says the same thing a
//! second time, for a cluster with Cilium.
//!
//! The log says which email was sent for whom among the callers, never
//! the address or the link: whoever reads the cluster's logs could
//! otherwise take up somebody else's invitation.

use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use k8s_openapi::api::authentication::v1::{TokenReview, TokenReviewSpec, TokenReviewStatus};
use kube::Client;
use kube::api::{Api, PostParams};
use serde_json::{Value, json};

use super::message::Request;
use super::post::{self, Refusal};
use super::settings::Settings;
use super::templates::Templates;
use super::{AUDIENCE, MESSAGES};

// Many times the size of any request there is
const MAX_BODY: usize = 16 * 1024;

pub struct Mailer {
    pub client: Client,
    pub settings: Settings,
    pub templates: Templates,
}

type Answer = (StatusCode, Json<Value>);

fn no(status: StatusCode, why: impl Into<String>) -> Answer {
    (status, Json(json!({ "error": why.into() })))
}

pub fn router(mailer: Arc<Mailer>) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route(MESSAGES, post(send))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(mailer)
}

fn token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?.trim();
    (!token.is_empty()).then_some(token)
}

/// Which of the callers a token is for, as "namespace/name", if it's
/// for one.
fn caller(status: Option<TokenReviewStatus>, callers: &[String]) -> Option<String> {
    let status = status?;
    // Said by the API server only when it knows about audiences. One
    // that doesn't would take a token meant for anything
    if status.authenticated != Some(true) || !status.audiences?.iter().any(|each| each == AUDIENCE) {
        return None;
    }
    let name = status.user?.username?;
    let name = name.strip_prefix("system:serviceaccount:")?.replacen(':', "/", 1);
    callers.contains(&name).then_some(name)
}

async fn send(
    State(mailer): State<Arc<Mailer>>,
    headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>,
) -> Answer {
    let Some(token) = token(&headers) else {
        return no(StatusCode::UNAUTHORIZED, "there's no token");
    };
    let review = TokenReview {
        spec: TokenReviewSpec {
            token: Some(token.to_string()),
            audiences: Some(vec![AUDIENCE.to_string()]),
        },
        ..Default::default()
    };
    let review = Api::<TokenReview>::all(mailer.client.clone())
        .create(&PostParams::default(), &review)
        .await;
    let status = match review {
        Ok(review) => review.status,
        Err(error) => {
            tracing::warn!(%error, "the API server couldn't be asked whose a token is");
            return no(
                StatusCode::SERVICE_UNAVAILABLE,
                "the mailer couldn't ask the API server who's calling",
            );
        }
    };
    let Some(caller) = caller(status, &mailer.settings.callers) else {
        return no(
            StatusCode::FORBIDDEN,
            "this token isn't for anyone the mailer sends for",
        );
    };
    match request {
        Ok(Json(request)) => deliver(&mailer, &caller, &request).await,
        Err(error) => no(error.status(), error.body_text()),
    }
}

/// Send what a caller that's been let in asked for.
async fn deliver(mailer: &Mailer, caller: &str, request: &Request) -> Answer {
    let settings = &mailer.settings;
    let email = request.message.name();
    let problems = request.message.problems(settings.links_to.as_ref());
    if !problems.is_empty() {
        return no(StatusCode::UNPROCESSABLE_ENTITY, problems.join("; "));
    }
    let rendered = match mailer.templates.render(&request.message, &settings.brand, &request.to) {
        Ok(rendered) => rendered,
        Err(why) => return no(StatusCode::INTERNAL_SERVER_ERROR, why),
    };
    match post::send(settings, &request.to, rendered).await {
        Ok(()) => {
            tracing::info!(email, caller, "sent");
            (StatusCode::OK, Json(json!({})))
        }
        Err(Refusal::Address) => no(
            StatusCode::UNPROCESSABLE_ENTITY,
            "it isn't an address mail can be sent to",
        ),
        Err(Refusal::Server(why)) => {
            // Not why: a server's answer often has the address in it
            tracing::warn!(email, caller, "the mail server didn't take one");
            no(StatusCode::BAD_GATEWAY, why)
        }
        Err(Refusal::Down(why)) => {
            tracing::warn!(email, caller, why, "the mail server can't be used");
            no(
                StatusCode::SERVICE_UNAVAILABLE,
                format!("the mail server can't be used: {why}"),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::message::Message;
    use super::super::post::tests::server;
    use super::super::settings::Security;
    use super::super::settings::tests::settings;
    use super::*;
    use k8s_openapi::api::authentication::v1::UserInfo;

    fn review(username: &str, audiences: Option<&[&str]>) -> Option<TokenReviewStatus> {
        Some(TokenReviewStatus {
            authenticated: Some(true),
            audiences: audiences.map(|all| all.iter().map(|each| each.to_string()).collect()),
            user: Some(UserInfo {
                username: Some(username.into()),
                ..Default::default()
            }),
            ..Default::default()
        })
    }

    #[test]
    fn only_a_callers_own_token_for_the_mailer_will_do() {
        let callers = ["community-cloud/cirrus".to_string()];
        let cirrus = "system:serviceaccount:community-cloud:cirrus";
        assert_eq!(
            caller(review(cirrus, Some(&[AUDIENCE])), &callers).as_deref(),
            Some("community-cloud/cirrus")
        );
        for refused in [
            None,
            Some(TokenReviewStatus::default()),
            review(cirrus, None),
            review(cirrus, Some(&["https://kubernetes.default.svc"])),
            review("system:serviceaccount:community-cloud:grafana", Some(&[AUDIENCE])),
            review("community-cloud/cirrus", Some(&[AUDIENCE])),
        ] {
            assert_eq!(caller(refused, &callers), None);
        }
    }

    #[test]
    fn a_token_is_read_from_the_header_it_belongs_in() {
        let mut headers = HeaderMap::new();
        assert_eq!(token(&headers), None);
        headers.insert(header::AUTHORIZATION, "Basic abc".parse().unwrap());
        assert_eq!(token(&headers), None);
        headers.insert(header::AUTHORIZATION, "Bearer abc".parse().unwrap());
        assert_eq!(token(&headers), Some("abc"));
    }

    /// A mailer whose API server is never asked.
    fn mailer(port: u16) -> Mailer {
        crate::install_crypto_provider();
        let config = kube::Config::new("http://127.0.0.1:1".parse().unwrap());
        let mut settings = Settings {
            port,
            security: Security::Nothing,
            ..settings()
        };
        // Where the example's link leads
        settings.links_to = Some("https://auth.example.com".parse().unwrap());
        Mailer {
            client: Client::try_from(config).unwrap(),
            templates: Templates::new("/nowhere"),
            settings,
        }
    }

    fn request(to: &str) -> Request {
        Request {
            to: to.into(),
            message: Message::example("invitation").unwrap(),
        }
    }

    #[tokio::test]
    async fn the_answer_says_what_became_of_it() {
        let (port, told) = server(None).await;
        let (status, _) = deliver(&mailer(port), "a/b", &request("ana@acme.example")).await;
        assert_eq!(status, StatusCode::OK);
        assert!(told.await.unwrap().contains("Subject: You're invited to Acme Ltd"));

        let (port, _told) = server(Some("550 no such person")).await;
        let (status, Json(body)) = deliver(&mailer(port), "a/b", &request("ana@acme.example")).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(body["error"].as_str().unwrap().contains("no such person"));

        // Nothing listens there
        let (status, _) = deliver(&mailer(1), "a/b", &request("ana@acme.example")).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

        let (status, _) = deliver(&mailer(1), "a/b", &request("ana")).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn a_link_elsewhere_is_refused_before_anything_is_sent() {
        let mut mailer = mailer(1);
        mailer.settings.links_to = Some("https://auth.other.test".parse().unwrap());
        let (status, Json(body)) = deliver(&mailer, "a/b", &request("ana@acme.example")).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(body["error"].as_str().unwrap().contains("link"));
    }
}
