//! @file
//! Asking the mailer for an email, from Cirrus.

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use reqwest::StatusCode;
use serde_json::Value;

use super::MESSAGES;
use super::message::{Message, Request};
use crate::error::{Error, Result};
use crate::settings::Settings;

// Where the token made for the mailer is mounted
// (k8s/operators/cirrus/Cirrus.yaml). Kubernetes replaces it as it runs
// out, so it's read each time
const TOKEN: &str = "/var/run/secrets/cirrus-mailer/token";

// Longer than the mailer gives the mail server: giving up first would
// have an email that went out counted as one that didn't, and sent
// again
const TIMEOUT: Duration = Duration::from_secs(90);

pub struct Mailer {
    http: reqwest::Client,
    url: String,
    token: PathBuf,
}

impl Mailer {
    /// The cluster's mailer, or nothing when it has none.
    pub fn connect(settings: &Settings) -> Result<Option<Self>> {
        settings
            .mailer_url
            .as_deref()
            .map(|url| Self::new(url, TOKEN))
            .transpose()
    }

    pub fn new(url: &str, token: impl Into<PathBuf>) -> Result<Self> {
        crate::install_crypto_provider();
        Ok(Self {
            http: reqwest::Client::builder()
                .timeout(TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|error| Error::Mailer(error.to_string()))?,
            url: format!("{url}{MESSAGES}"),
            token: token.into(),
        })
    }

    /// Send an email. Once this returns the mail server has it. A
    /// `Mailer` error is about this one; with `MailerDown` another
    /// wouldn't go either.
    pub async fn send(&self, to: &str, message: Message) -> Result<()> {
        let token = fs::read_to_string(&self.token)
            .map_err(|error| Error::MailerDown(format!("Cirrus's token for the mailer can't be read: {error}")))?;
        let response = self
            .http
            .post(&self.url)
            .bearer_auth(token.trim())
            .json(&Request {
                to: to.to_string(),
                message,
            })
            .send()
            .await
            .map_err(|error| {
                let what = if error.is_timeout() {
                    "didn't answer in time"
                } else {
                    "couldn't be reached"
                };
                Error::MailerDown(format!("the mailer {what}"))
            })?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let why = response
            .json::<Value>()
            .await
            .ok()
            .and_then(|body| body["error"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("the mailer answered {status}"));
        Err(match status {
            StatusCode::BAD_GATEWAY | StatusCode::UNPROCESSABLE_ENTITY => Error::Mailer(why),
            _ => Error::MailerDown(why),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn it_asks_as_itself_and_passes_on_why_not() {
        let token = std::env::temp_dir().join(format!("cirrus-mailer-token-{}", std::process::id()));
        fs::write(&token, "mine\n").unwrap();
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .and(header("authorization", "Bearer mine"))
            .and(body_partial_json(
                json!({ "to": "ana@acme.example", "message": { "kind": "invitation", "role": "owner" } }),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(1)
            .mount(&server)
            .await;
        let mailer = Mailer::new(&server.uri(), &token).unwrap();
        let message = || Message::example("invitation").unwrap();
        mailer.send("ana@acme.example", message()).await.unwrap();

        server.reset().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(502).set_body_json(json!({ "error": "550 no such person" })))
            .mount(&server)
            .await;
        let why = mailer.send("ana@acme.example", message()).await.unwrap_err();
        assert!(matches!(why, Error::Mailer(why) if why.contains("no such person")));

        server.reset().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        let why = mailer.send("ana@acme.example", message()).await.unwrap_err();
        assert!(matches!(why, Error::MailerDown(_)));
        fs::remove_file(token).unwrap();
    }
}
