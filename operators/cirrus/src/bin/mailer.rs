//! @file
//! The mailer's entry point (src/mailer). With no arguments it serves.
//! The rest is for writing templates, and is run in its pod:
//!
//!   cirrus-mailer template                        the names there are
//!   cirrus-mailer template invitation.html        the one in force
//!   cirrus-mailer template invitation.html --own  the mailer's own
//!   cirrus-mailer preview invitation [html|txt|subject]
//!
//! A preview is made with the templates, and the branding, an email
//! would have now, and fails where an email would have gone out with
//! the mailer's own instead.

use std::process::ExitCode;
use std::sync::Arc;

use cirrus::mailer::message::{Message, NAMES};
use cirrus::mailer::server::{self, Mailer};
use cirrus::mailer::settings::Settings;
use cirrus::mailer::templates::{self, Templates};
use kube::Client;
use tokio::signal::unix::{SignalKind, signal};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let result = match Settings::from_env() {
        Err(why) => Err(why),
        Ok(settings) => match arguments.as_slice() {
            [] => serve(settings).await.map_err(|error| error.to_string()),
            ["template"] => {
                for (name, _) in templates::OWN {
                    println!("{name}");
                }
                Ok(())
            }
            ["template", name] => Templates::new(&settings.templates)
                .text(name)
                .and_then(|text| show(name, text)),
            ["template", name, "--own"] => show(name, templates::own(name).map(str::to_string)),
            ["preview", name] => preview(&settings, name, "txt"),
            ["preview", name, kind] => preview(&settings, name, kind),
            _ => Err(
                "cirrus-mailer takes no arguments to serve, or: template [name] [--own], preview <email> [html|txt|subject]"
                    .to_string(),
            ),
        },
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("{why}");
            ExitCode::FAILURE
        }
    }
}

fn show(name: &str, text: Option<String>) -> Result<(), String> {
    print!("{}", text.ok_or_else(|| format!("there's no template called {name}"))?);
    Ok(())
}

fn preview(settings: &Settings, name: &str, kind: &str) -> Result<(), String> {
    let message =
        Message::example(name).ok_or_else(|| format!("there's no email called {name}, only {}", NAMES.join(", ")))?;
    let email = Templates::new(&settings.templates).strictly(&message, &settings.brand, "ana@example.com")?;
    match kind {
        "html" => println!("{}", email.html),
        "txt" => println!("Subject: {}\n\n{}", email.subject, email.text),
        "subject" => println!("{}", email.subject),
        _ => return Err(format!("there's no {kind} to an email: html, txt or subject")),
    }
    Ok(())
}

async fn serve(settings: Settings) -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .json()
        .init();
    cirrus::install_crypto_provider();

    let templates = Templates::new(&settings.templates);
    for name in templates.unknown() {
        tracing::warn!(
            name,
            "a template that replaces none of the mailer's own: is its name right?"
        );
    }
    for name in NAMES {
        let example = Message::example(name).ok_or("an email has no example")?;
        if let Err(why) = templates.strictly(&example, &settings.brand, "ana@example.com") {
            tracing::warn!(
                email = name,
                why,
                "a replaced template can't be used, so the mailer's own will go out"
            );
        }
    }

    let listener = tokio::net::TcpListener::bind(&settings.listen_address).await?;
    tracing::info!(address = %settings.listen_address, "listening");
    let mailer = Arc::new(Mailer {
        client: Client::try_default().await?,
        settings,
        templates,
    });
    // Kubernetes's way of asking. An email being sent is finished first
    let mut asked = signal(SignalKind::terminate())?;
    axum::serve(listener, server::router(mailer))
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = asked.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
        })
        .await?;
    Ok(())
}
