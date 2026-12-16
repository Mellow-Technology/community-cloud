//! @file
//! The ways a reconcile or a webhook can fail.
//!
//! Most failures are worth retrying and say nothing to the person who
//! wrote the WebApplication. A few are about their cluster or their
//! resource — a service that isn't installed, a namespace not let in
//! to the Gateway — and those are kept apart so they can be written
//! into a condition, where `kubectl describe` shows them.

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Kubernetes API: {0}")]
    Kube(#[from] kube::Error),

    #[error("{0}")]
    MissingService(String),

    #[error("{0}")]
    NotPermitted(String),

    #[error("{0}")]
    Config(String),

    #[error("forge: {0}")]
    Forge(String),

    /// GitLab answered, but not with success. The status is kept apart
    /// from the message so a caller can treat a 404 as "not there"
    /// rather than as a failure.
    #[error("forge: {message}")]
    GitLab {
        status: reqwest::StatusCode,
        message: String,
    },

    /// Reading an image from its registry. Usually something a person
    /// has to fix — a missing pull Secret, a tag that isn't there — so
    /// it's shown in a condition rather than only retried.
    #[error("{0}")]
    Registry(String),

    /// Authentik couldn't be reached, or wouldn't do something.
    #[error("Authentik: {0}")]
    Authentik(String),

    /// An email didn't go out, and why.
    #[error("{0}")]
    Mailer(String),

    /// No email would have: the mailer, or the mail server behind it,
    /// can't be used.
    #[error("{0}")]
    MailerDown(String),

    #[error("finalizer: {0}")]
    Finalizer(String),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

impl From<reqwest::Error> for Error {
    fn from(error: reqwest::Error) -> Self {
        Error::Forge(error.to_string())
    }
}
