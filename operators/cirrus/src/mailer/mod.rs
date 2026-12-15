//! @file
//! The cluster's mailer: a program of its own, beside Cirrus, that
//! sends the emails Community Cloud itself has to send. An invitation
//! to an organization is the first.
//!
//! It's apart from Cirrus so that what decides who gets an email and
//! what can send one aren't the same thing. The mailer has the mail
//! server's credentials and next to no rights on the cluster; a caller
//! has an address to ask at and no credentials. (Cirrus's account can
//! read Secrets, since it makes applications theirs, so for now this
//! keeps it from needing the password, not from reaching it.)
//!
//! What a caller can ask for is kept to the emails listed here, by
//! their facts: who, which organization, which link. The words are the
//! mailer's (templates.rs), and a link has to lead to the cluster's own
//! sign in. So something that got hold of a caller's token could send
//! invitations, and not whatever it liked in the cluster's name.
//!
//! Over HTTP, and answered once the mail server has taken the email or
//! refused it. A resource or a queue would have kept links that let
//! someone in where others could read them, and would have had to find
//! a way to say what went wrong. Trying again is the caller's to do.
//!
//! Applications don't send through this. Each namespace has a mail
//! server and credentials of its own (installer/src/util/mail.ts), so
//! one that's broken in to has only its own to misuse.
//!
//! - `message`: the emails there are, and what each has to be told
//! - `templates`: what they say, and how a cluster says it otherwise
//! - `post`: handing one to the mail server
//! - `server`: who may ask, and the answer
//! - `client`: asking, from Cirrus

pub mod client;
pub mod message;
pub mod post;
pub mod server;
pub mod settings;
pub mod templates;

/// Who a caller's token has to be for. One for the API server is no
/// good here, and one for here is no good there.
pub const AUDIENCE: &str = "cirrus-mailer";

/// Where an email is asked for.
pub const MESSAGES: &str = "/v1/messages";
