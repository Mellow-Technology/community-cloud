//! @file
//! Handing an email to the mail server.
//!
//! A connection for each one. They're few and far between, and a kept
//! connection is mostly one the server has since closed.

use std::fs;
use std::path::Path;
use std::time::Duration;

use lettre::message::header::{self, ContentType, HeaderName, HeaderValue};
use lettre::message::{Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::transport::smtp::extension::ClientId;
use lettre::{Address, AsyncSmtpTransport, AsyncTransport, Message as Email, Tokio1Executor};

use super::settings::{Security, Settings};
use super::templates::Rendered;

// For each step of talking to the server. Some hold the first answer
// back for several seconds to put off spammers; client.rs waits longer
// than the whole of it is likely to take.
const TIMEOUT: Duration = Duration::from_secs(15);

// How much of the mail server's answer to pass on
const SHOWN: usize = 300;

/// Why an email wasn't taken.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The address isn't one
    Address,
    /// The server's answer to this one
    Server(String),
    /// No server to ask, so no other would go either
    Down(String),
}

/// The login, or nothing for a server that takes mail without one.
fn login(directory: &Path) -> Result<Option<Credentials>, Refusal> {
    let read = |name: &str| match fs::read_to_string(directory.join(name)) {
        Ok(text) => Ok(text.trim_end_matches(['\r', '\n']).to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(Refusal::Down(format!(
            "the mail server's {name} can't be read: {error}"
        ))),
    };
    let username = read("username")?;
    Ok(if username.is_empty() {
        None
    } else {
        Some(Credentials::new(username, read("password")?))
    })
}

/// An error's causes, the last of which usually says what's wrong.
fn explain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut cause = error.source();
    while let Some(next) = cause {
        let next_text = next.to_string();
        if !text.contains(&next_text) {
            text.push_str(&format!(": {next_text}"));
        }
        cause = next.source();
    }
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(SHOWN)
        .collect()
}

fn transport(settings: &Settings) -> Result<AsyncSmtpTransport<Tokio1Executor>, Refusal> {
    let tls = match settings.security {
        Security::Nothing => Tls::None,
        secured => {
            let parameters = TlsParameters::new(settings.host.clone())
                .map_err(|error| Refusal::Down(format!("a secure connection can't be made: {}", explain(&error))))?;
            match secured {
                Security::Tls => Tls::Wrapper(parameters),
                // Required, or a server between here and there could
                // answer that it has no TLS and be given the password
                _ => Tls::Required(parameters),
            }
        }
    };
    // Called dangerous for having no TLS until it's told, which it is
    let mut builder = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&settings.host)
        .port(settings.port)
        .tls(tls)
        // Who's calling: without it, the pod's loopback address, which
        // is how a good deal of spam introduces itself
        .hello_name(ClientId::Domain(domain(settings).to_string()))
        .timeout(Some(TIMEOUT));
    if let Some(login) = login(&settings.credentials)? {
        builder = builder.credentials(login);
    }
    Ok(builder.build())
}

/// The domain emails are from.
fn domain(settings: &Settings) -> &str {
    settings.from.rsplit('@').next().unwrap_or_default()
}

/// The email itself, with its text and its HTML.
fn write(settings: &Settings, to: &str, email: Rendered) -> Result<Email, Refusal> {
    let to: Address = to.parse().map_err(|_| Refusal::Address)?;
    let from: Address = settings
        .from
        .parse()
        .map_err(|_| Refusal::Down(format!("\"{}\" isn't an address to send from", settings.from)))?;
    Email::builder()
        .from(Mailbox::new(Some(settings.brand.title.clone()), from))
        .to(Mailbox::new(None, to))
        .subject(email.subject)
        // lettre's own would end in the pod's idea of its hostname
        .message_id(Some(format!("<{:032x}@{}>", rand::random::<u128>(), domain(settings))))
        // So that nobody's "I'm on holiday" comes back
        .raw_header(HeaderValue::new(
            HeaderName::new_from_ascii_str("Auto-Submitted"),
            "auto-generated".to_string(),
        ))
        .multipart(
            MultiPart::alternative()
                .singlepart(SinglePart::plain(email.text))
                .singlepart(
                    SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .header(header::ContentTransferEncoding::QuotedPrintable)
                        .body(email.html),
                ),
        )
        .map_err(|error| Refusal::Server(format!("the email couldn't be put together: {error}")))
}

/// Send one, answering once the server has it.
pub async fn send(settings: &Settings, to: &str, email: Rendered) -> Result<(), Refusal> {
    let email = write(settings, to, email)?;
    transport(settings)?.send(email).await.map(drop).map_err(|error| {
        let why = explain(&error);
        match error.status().map(u16::from) {
            // Its login was refused, or the server is closing. The
            // next would hear the same, and enough wrong logins in
            // a row get an account locked
            None | Some(421 | 454 | 530 | 534 | 535 | 538) => Refusal::Down(why),
            Some(_) => Refusal::Server(why),
        }
    })
}

#[cfg(test)]
pub mod tests {
    use super::super::settings::tests::settings;
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;

    /// A mail server that takes one email, or answers `refusal` to the
    /// address it's for. Gives its port, and then what it was told.
    pub async fn server(refusal: Option<&'static str>) -> (u16, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let told = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            let mut told = String::new();
            let mut data = false;
            write.write_all(b"220 mail.example.test\r\n").await.unwrap();
            while let Ok(Some(line)) = lines.next_line().await {
                told.push_str(&line);
                told.push('\n');
                let answer = match line.as_str() {
                    "." => {
                        data = false;
                        "250 taken"
                    }
                    _ if data => continue,
                    "DATA" => {
                        data = true;
                        "354 go on"
                    }
                    line if line.starts_with("RCPT") => refusal.unwrap_or("250 ok"),
                    "QUIT" => "221 bye",
                    _ => "250 ok",
                };
                write.write_all(format!("{answer}\r\n").as_bytes()).await.unwrap();
            }
            told
        });
        (port, told)
    }

    fn email() -> Rendered {
        Rendered {
            subject: "Hello — Ana".into(),
            text: "In words".into(),
            html: "<p>In HTML</p>".into(),
        }
    }

    #[tokio::test]
    async fn both_kinds_are_sent_from_the_brand() {
        let (port, told) = server(None).await;
        let settings = Settings {
            port,
            security: Security::Nothing,
            ..settings()
        };
        send(&settings, "ana@acme.example", email()).await.unwrap();
        let told = told.await.unwrap();
        for said in [
            "MAIL FROM:<no-reply@example.test>",
            "RCPT TO:<ana@acme.example>",
            "From: \"Community Cloud\" <no-reply@example.test>",
            "Auto-Submitted: auto-generated",
            "EHLO example.test",
            "Message-ID: <",
            "multipart/alternative",
            "In words",
            "<p>In HTML</p>",
        ] {
            assert!(told.contains(said), "{said} in {told}");
        }
        let id = told.lines().find(|line| line.starts_with("Message-ID")).unwrap();
        assert!(id.ends_with("@example.test>"), "{id}");
    }

    #[tokio::test]
    async fn what_the_server_said_is_passed_on() {
        let (port, _told) = server(Some("550 5.1.1 nobody by that name")).await;
        let settings = Settings {
            port,
            security: Security::Nothing,
            ..settings()
        };
        let Err(Refusal::Server(why)) = send(&settings, "ana@acme.example", email()).await else {
            panic!("it was taken");
        };
        assert!(why.contains("nobody by that name"), "{why}");

        // Not about this one: the next would be told the same
        let (port, _told) = server(Some("535 5.7.8 wrong password")).await;
        let settings = Settings { port, ..settings };
        let sent = send(&settings, "ana@acme.example", email()).await;
        assert!(matches!(sent, Err(Refusal::Down(_))), "{sent:?}");
    }

    #[tokio::test]
    async fn a_server_without_tls_is_not_spoken_to_when_it_was_asked_for() {
        crate::install_crypto_provider();
        let (port, told) = server(None).await;
        let settings = Settings {
            port,
            security: Security::StartTls,
            ..settings()
        };
        assert!(send(&settings, "ana@acme.example", email()).await.is_err());
        assert!(!told.await.unwrap().contains("MAIL FROM"));
    }

    #[tokio::test]
    async fn an_address_that_is_not_one_is_told_apart() {
        let sent = send(&settings(), "ana", email()).await;
        assert_eq!(sent, Err(Refusal::Address));
    }
}
