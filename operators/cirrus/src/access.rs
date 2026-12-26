//! @file
//! Who asked Cirrus for what: a log line for each request to any of
//! its three listeners.
//!
//! Cirrus logged what came of a request, such as a new release, and
//! never who made it, so there was no saying afterwards what had been
//! talking to a pod that can write to most of the cluster. The network
//! only remembers for a minute or so (Hubble keeps flows in memory),
//! and the Gateway sees the webhooks alone.
//!
//! A line has the listener, the address that connected, who the
//! Gateway says it was for, the method, the route, the status and how
//! long it took. Never the query, a header's value other than those,
//! or a body: a webhook's token is in a header, and the admission
//! webhook's secret is its path, which is why the route is written as
//! it was declared ("/{secret}") and not as it was asked for.
//!
//! The kubelet's probes and Prometheus's scrapes would be most of the
//! log and say nothing, so those are written at debug when they
//! succeed. One that fails, or anything else on those ports, is
//! written like the rest.
//!
//! A layer of our own over tower-http's TraceLayer: it's thirty lines,
//! and what's left out matters more here than what's put in.

use std::net::SocketAddr;
use std::time::Instant;

use axum::Router;
use axum::extract::connect_info::Connected;
use axum::extract::{ConnectInfo, MatchedPath, Request};
use axum::http::StatusCode;
use axum::http::header::{HeaderMap, HeaderName, USER_AGENT};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::serve::IncomingStream;
use tokio::net::TcpListener;

// Long enough for any path Cirrus serves and for a scanner's to be
// recognised, short enough that one request can't fill the log
const LONGEST_PATH: usize = 120;

// As above, for what a client calls itself and a proxy's list of who
// it's forwarding for
const LONGEST_HEADER: usize = 120;

const FORWARDED_FOR: HeaderName = HeaderName::from_static("x-forwarded-for");

// What's asked every few seconds by the node and by Prometheus
const ROUTINE: [&str; 3] = ["/healthz", "/readyz", "/metrics"];

/// The address a connection came from. A type of our own, since axum
/// only knows how to ask a plain TCP listener, and the admission
/// webhook's speaks TLS (organizations/admission.rs).
#[derive(Clone, Copy, Debug)]
pub struct Peer(pub SocketAddr);

impl Connected<IncomingStream<'_, TcpListener>> for Peer {
    fn connect_info(stream: IncomingStream<'_, TcpListener>) -> Self {
        Self(*stream.remote_addr())
    }
}

/// What to write for a path nothing is served at.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Unmatched {
    /// The path as asked for, cut short.
    Shown,
    /// Only that there was one: for a listener whose path is a secret,
    /// where a near miss would be most of it.
    Hidden,
}

/// A router that writes a line for each request it's given, served or
/// not.
///
/// @param router
/// @param listener which of Cirrus's ports, for the line
/// @param unmatched
/// @returns
pub fn logged(router: Router, listener: &'static str, unmatched: Unmatched) -> Router {
    router.layer(middleware::from_fn(move |request: Request, next: Next| {
        log(listener, unmatched, request, next)
    }))
}

/// A string no longer than a limit, cut between characters.
fn short(text: &str, limit: usize) -> &str {
    match text.char_indices().nth(limit) {
        Some((end, _)) => &text[..end],
        None => text,
    }
}

/// The route to write: as declared when one matched, so what fills a
/// placeholder is never logged.
///
/// @param matched the route's own pattern
/// @param path what was asked for, without its query
/// @param unmatched
/// @returns
pub fn route(matched: Option<&str>, path: &str, unmatched: Unmatched) -> String {
    match (matched, unmatched) {
        (Some(pattern), _) => pattern.to_string(),
        (None, Unmatched::Shown) => short(path, LONGEST_PATH).to_string(),
        (None, Unmatched::Hidden) => "(no such path)".to_string(),
    }
}

/// Whether a request is one of the routine ones answered as expected,
/// which aren't worth a line each.
///
/// @param route
/// @param status
/// @returns
pub fn routine(route: &str, status: StatusCode) -> bool {
    ROUTINE.contains(&route) && status.is_success()
}

fn header(headers: &HeaderMap, name: &HeaderName) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|value| short(value, LONGEST_HEADER).to_string())
        .unwrap_or_default()
}

async fn log(listener: &'static str, unmatched: Unmatched, request: Request, next: Next) -> Response {
    let started = Instant::now();
    let method = request.method().clone();
    let route = route(
        request.extensions().get::<MatchedPath>().map(MatchedPath::as_str),
        request.uri().path(),
        unmatched,
    );
    // Absent only when served without connection information, which
    // none of the listeners are
    let peer = request
        .extensions()
        .get::<ConnectInfo<Peer>>()
        .map(|ConnectInfo(Peer(address))| address.ip().to_string())
        .unwrap_or_default();
    let forwarded = header(request.headers(), &FORWARDED_FOR);
    let agent = header(request.headers(), &USER_AGENT);

    let response = next.run(request).await;

    let status = response.status();
    let ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    if routine(&route, status) {
        tracing::debug!(listener, %peer, %forwarded, %method, %route, status = status.as_u16(), ms, %agent, "request");
    } else {
        tracing::info!(listener, %peer, %forwarded, %method, %route, status = status.as_u16(), ms, %agent, "request");
    }
    response
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    use axum::routing::{get, post};

    use super::*;

    #[derive(Clone, Default)]
    struct Lines(Arc<Mutex<Vec<u8>>>);

    impl Write for Lines {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Lines {
        fn read(&self) -> Vec<serde_json::Value> {
            String::from_utf8(self.0.lock().unwrap().clone())
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }
    }

    /// Serve a router as Cirrus does, and collect what it logs at info.
    async fn serve(router: Router) -> (String, Lines, tracing::subscriber::DefaultGuard) {
        // The client below needs one, and no other test is sure to
        // have run first
        crate::install_crypto_provider();
        let lines = Lines::default();
        let writer = lines.clone();
        let guard = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .json()
                .with_max_level(tracing::Level::INFO)
                .with_writer(move || writer.clone())
                .finish(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(listener, router.into_make_service_with_connect_info::<Peer>())
                .await
                .unwrap();
        });
        (address, lines, guard)
    }

    #[test]
    fn a_route_is_written_as_declared_and_a_stray_path_cut_short() {
        assert_eq!(
            route(
                Some("/hooks/gitlab/{namespace}/{name}"),
                "/hooks/gitlab/team/shop",
                Unmatched::Shown
            ),
            "/hooks/gitlab/{namespace}/{name}"
        );
        assert_eq!(route(None, "/.env", Unmatched::Shown), "/.env");
        assert_eq!(
            route(None, &"é".repeat(500), Unmatched::Shown),
            "é".repeat(LONGEST_PATH)
        );
        // A guess at the admission webhook's secret isn't kept
        assert_eq!(route(Some("/{secret}"), "/0123abcd", Unmatched::Hidden), "/{secret}");
        assert_eq!(route(None, "/0123abcd/again", Unmatched::Hidden), "(no such path)");
    }

    #[test]
    fn only_routine_requests_that_succeed_are_quiet() {
        assert!(routine("/healthz", StatusCode::OK));
        assert!(routine("/metrics", StatusCode::OK));
        assert!(!routine("/metrics", StatusCode::INTERNAL_SERVER_ERROR));
        assert!(!routine("/hooks/gitlab/{namespace}/{name}", StatusCode::OK));
        assert!(!routine("/.env", StatusCode::NOT_FOUND));
    }

    #[tokio::test]
    async fn says_who_asked_for_what_and_nothing_secret() {
        let router = Router::new().route("/healthz", get(|| async { "ok" })).route(
            "/hooks/gitlab/{namespace}/{name}",
            post(|| async { StatusCode::UNAUTHORIZED }),
        );
        let (address, lines, _guard) = serve(logged(router, "hooks", Unmatched::Shown)).await;
        let client = reqwest::Client::new();

        let health = client.get(format!("{address}/healthz")).send().await.unwrap();
        assert_eq!(health.text().await.unwrap(), "ok");
        let hook = client
            .post(format!("{address}/hooks/gitlab/team-shop/shop?token=in-the-query"))
            .header("X-Gitlab-Token", "in-a-header")
            .header("X-Forwarded-For", "203.0.113.7")
            .header("User-Agent", "GitLab/19.0")
            .body("in-the-body")
            .send()
            .await
            .unwrap();
        assert_eq!(hook.status(), StatusCode::UNAUTHORIZED);
        let stray = client
            .get(format!("{address}/.env?x=in-the-query"))
            .send()
            .await
            .unwrap();
        assert_eq!(stray.status(), StatusCode::NOT_FOUND);

        let logged = lines.read();
        // The probe succeeded, so it isn't among them
        assert_eq!(logged.len(), 2, "{logged:?}");
        let fields = &logged[0]["fields"];
        assert_eq!(fields["message"], "request");
        assert_eq!(fields["listener"], "hooks");
        assert_eq!(fields["peer"], "127.0.0.1");
        assert_eq!(fields["forwarded"], "203.0.113.7");
        assert_eq!(fields["method"], "POST");
        assert_eq!(fields["route"], "/hooks/gitlab/{namespace}/{name}");
        assert_eq!(fields["status"], 401);
        assert_eq!(fields["agent"], "GitLab/19.0");
        assert_eq!(logged[1]["fields"]["route"], "/.env");
        assert_eq!(logged[1]["fields"]["status"], 404);
        let everything = serde_json::to_string(&logged).unwrap();
        for secret in ["in-the-query", "in-a-header", "in-the-body", "team-shop"] {
            assert!(!everything.contains(secret), "{secret} was logged");
        }
    }

    #[tokio::test]
    async fn the_admission_webhooks_path_is_never_written() {
        let router = Router::new().route("/{secret}", post(|| async { StatusCode::NOT_FOUND }));
        let (address, lines, _guard) = serve(logged(router, "admission", Unmatched::Hidden)).await;
        let client = reqwest::Client::new();
        client.post(format!("{address}/a-wrong-guess")).send().await.unwrap();
        client
            .post(format!("{address}/a-wrong-guess/twice"))
            .send()
            .await
            .unwrap();

        let logged = lines.read();
        assert_eq!(logged.len(), 2, "{logged:?}");
        assert_eq!(logged[0]["fields"]["route"], "/{secret}");
        assert_eq!(logged[1]["fields"]["route"], "(no such path)");
        assert!(!serde_json::to_string(&logged).unwrap().contains("a-wrong-guess"));
    }
}
