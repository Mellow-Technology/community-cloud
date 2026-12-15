//! @file
//! What the mailer is told by its Deployment
//! (k8s/operators/cirrus/Mailer.yaml).

use std::env;
use std::path::PathBuf;

use reqwest::Url;

/// How a connection to the mail server is secured, by the names the
/// installer's configuration has for them (installer/src/util/mail.ts).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Security {
    /// Upgraded, and given up on if it can't be
    StartTls,
    /// From the first byte
    Tls,
    /// None, for a relay on the same network
    Nothing,
}

impl Security {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "smtp+starttls" => Some(Self::StartTls),
            "smtps" => Some(Self::Tls),
            "smtp" => Some(Self::Nothing),
            _ => None,
        }
    }
}

/// Whose name is on an email.
#[derive(Clone, Debug)]
pub struct Brand {
    pub title: String,
    /// An image's address. Mail programs mostly won't show an SVG.
    pub logo: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub listen_address: String,
    pub host: String,
    pub port: u16,
    pub security: Security,
    /// The address emails are from. The name beside it is the brand's.
    pub from: String,
    /// A directory with "username" and "password" in it, read for every
    /// email so that new ones don't need a restart. Without a username
    /// the mailer doesn't log in.
    pub credentials: PathBuf,
    /// A directory of templates to use in place of the mailer's own
    /// (templates.rs).
    pub templates: PathBuf,
    pub brand: Brand,
    /// Where a link in an email may lead.
    pub links_to: Option<Url>,
    /// The service accounts that may ask, each "namespace/name".
    pub callers: Vec<String>,
}

impl Settings {
    /// From the environment, or what's wrong with it.
    pub fn from_env() -> Result<Self, String> {
        Self::read(|name| env::var(name).ok().filter(|value| !value.trim().is_empty()))
    }

    fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let need = |name: &str| get(name).ok_or_else(|| format!("{name} isn't set"));
        let port = need("MAILER_SMTP_PORT")?;
        let protocol = need("MAILER_SMTP_PROTOCOL")?;
        Ok(Self {
            listen_address: get("MAILER_LISTEN_ADDRESS").unwrap_or_else(|| "0.0.0.0:8080".to_string()),
            host: need("MAILER_SMTP_HOST")?,
            port: port
                .parse()
                .map_err(|_| format!("MAILER_SMTP_PORT is \"{port}\", which isn't a port"))?,
            security: Security::parse(&protocol).ok_or_else(|| {
                format!("MAILER_SMTP_PROTOCOL is \"{protocol}\", and has to be smtp+starttls, smtps or smtp")
            })?,
            from: need("MAILER_FROM")?,
            credentials: get("MAILER_CREDENTIALS")
                .unwrap_or_else(|| "/etc/mailer/smtp".to_string())
                .into(),
            templates: get("MAILER_TEMPLATES")
                .unwrap_or_else(|| "/etc/mailer/templates".to_string())
                .into(),
            brand: Brand {
                title: get("MAILER_BRAND_TITLE").unwrap_or_else(|| "Community Cloud".to_string()),
                logo: get("MAILER_BRAND_LOGO"),
            },
            links_to: match get("MAILER_LINKS_TO") {
                None => None,
                Some(url) => Some(
                    Url::parse(&url).map_err(|_| format!("MAILER_LINKS_TO is \"{url}\", which isn't an address"))?,
                ),
            },
            callers: get("MAILER_CALLERS")
                .map(|list| crate::settings::names(&list))
                .unwrap_or_else(|| vec!["community-cloud/cirrus".to_string()]),
        })
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Settings as the installer gives them, with no mail server behind
    /// them.
    pub fn settings() -> Settings {
        Settings::read(|name| {
            let value = match name {
                "MAILER_SMTP_HOST" => "127.0.0.1",
                "MAILER_SMTP_PORT" => "587",
                "MAILER_SMTP_PROTOCOL" => "smtp+starttls",
                "MAILER_FROM" => "no-reply@example.test",
                "MAILER_LINKS_TO" => "https://auth.example.test",
                "MAILER_TEMPLATES" | "MAILER_CREDENTIALS" => "/nowhere",
                _ => return None,
            };
            Some(value.to_string())
        })
        .unwrap()
    }

    #[test]
    fn what_is_missing_or_wrong_is_named() {
        let read = |port: &'static str, protocol: &'static str| {
            Settings::read(move |name| match name {
                "MAILER_SMTP_PORT" => Some(port.to_string()),
                "MAILER_SMTP_PROTOCOL" => Some(protocol.to_string()),
                "MAILER_SMTP_HOST" => Some("smtp.example.test".to_string()),
                _ => None,
            })
            .unwrap_err()
        };
        assert!(read("587", "smtps").contains("MAILER_FROM"));
        assert!(read("many", "smtps").contains("MAILER_SMTP_PORT"));
        // Never sent in the clear because of a typo
        assert!(read("587", "starttls").contains("MAILER_SMTP_PROTOCOL"));
        assert_eq!(settings().callers, ["community-cloud/cirrus"]);
    }
}
