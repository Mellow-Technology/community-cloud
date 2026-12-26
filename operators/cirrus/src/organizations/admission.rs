//! @file
//! The admission webhook that holds an organization to its limits when
//! several of its namespaces ask at once.
//!
//! Before the API server lets in a pod or a claim that a quota covers,
//! it writes what the namespace will then use to the quota's status.
//! That write is what's checked here, rather than the pod: the sums are
//! already done, for everything a quota counts, and it only happens for
//! something that a quota would count.
//!
//! Someone starting a pod waits for the answer, so it's kept quick:
//!
//! - it's only asked about an organization with more than one
//!   namespace. With one, its quota is the limit, and exact;
//! - it's only asked about that write, by the API server itself, and
//!   not each time Kubernetes counts a quota up again;
//! - the answer comes from memory (ledger.rs), over a connection the
//!   API server keeps open;
//! - Cirrus is put beside a server when it can be
//!   (k8s/operators/cirrus/Cirrus.yaml). On a cluster spread over
//!   continents the distance is nearly all of the time taken;
//! - and the API server gives up after a second, and carries on as if
//!   it had been allowed. So without Cirrus pods still start, and the
//!   limits are kept the way pool.rs alone keeps them.
//!
//! The API server only calls a webhook over TLS, with a certificate
//! it's told to trust. Cirrus makes one each time it starts and writes
//! it in the configuration itself, so there's no key to keep anywhere
//! and nothing to renew. Beside it goes a path nobody could guess: any
//! pod can reach this port, and one that could pass for the API server
//! could claim an organization's room had been taken. Only
//! administrators can read the configuration.

use crate::access::{self, Peer, Unmatched};
use axum::extract::connect_info::Connected;
use axum::serve::IncomingStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine;
use k8s_openapi::api::admissionregistration::v1::ValidatingWebhookConfiguration;
use k8s_openapi::api::core::v1::ResourceQuota;
use kube::api::{Api, Patch, PatchParams};
use kube::{Client, ResourceExt};
use rand::Rng;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;

use super::ORGANIZATION_LABEL;
use super::controller::used;
use super::ledger::Ledger;
use crate::error::{Error, Result};
use crate::resources::is_not_found;
use crate::settings::Settings;

/// The configuration the installer makes, and the webhook in it
/// (k8s/operators/cirrus/Cirrus.yaml), which its tests hold this to.
pub const CONFIGURATION: &str = "cirrus-organization-limits";
const WEBHOOK: &str = "organization-limits.community-cloud.technology";

// The Service the API server reaches it by, which the certificate has
// to be for
const SERVICE_HOST: &str = "cirrus.community-cloud.svc";

// How often the certificate is written in the configuration again, for
// when the installer has applied its own over it
const REGISTER_EVERY: Duration = Duration::from_secs(60);

// How long a connection may take to say hello. The API server takes
// milliseconds; this is for something that only means to hold it open
const HANDSHAKE: Duration = Duration::from_secs(5);

// How many connections may be waiting to be served. Each API server
// keeps one or two open.
const BACKLOG: usize = 64;

/// What a review asks, of which only this much is needed.
#[derive(Deserialize)]
struct Review {
    request: Request,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    uid: String,
    #[serde(default)]
    dry_run: Option<bool>,
    object: ResourceQuota,
    #[serde(default)]
    old_object: Option<ResourceQuota>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    api_version: &'static str,
    kind: &'static str,
    response: serde_json::Value,
}

struct Server {
    ledger: Arc<Ledger>,
    secret: String,
}

fn decide(ledger: &Ledger, request: &Request) -> std::result::Result<(), String> {
    let quota = &request.object;
    let Some(organization) = quota.labels().get(ORGANIZATION_LABEL) else {
        return Ok(());
    };
    ledger.ask(
        organization,
        &quota.namespace().unwrap_or_default(),
        request.old_object.as_ref().map(used).unwrap_or_default(),
        used(quota),
        request.dry_run != Some(true),
        Instant::now(),
    )
}

async fn review(
    State(server): State<Arc<Server>>,
    Path(secret): Path<String>,
    Json(review): Json<Review>,
) -> std::result::Result<Json<Answer>, StatusCode> {
    if !bool::from(secret.as_bytes().ct_eq(server.secret.as_bytes())) {
        return Err(StatusCode::NOT_FOUND);
    }
    let decision = decide(&server.ledger, &review.request);
    let mut response = json!({ "uid": review.request.uid, "allowed": decision.is_ok() });
    if let Err(message) = decision {
        tracing::info!(message, "refused");
        response["status"] = json!({ "code": 403, "reason": "Forbidden", "message": message });
    }
    Ok(Json(Answer {
        api_version: "admission.k8s.io/v1",
        kind: "AdmissionReview",
        response,
    }))
}

/// Connections once they've said hello, each in its own time, so a slow
/// one doesn't hold up the API server's.
struct TlsListener {
    ready: mpsc::Receiver<(TlsStream<TcpStream>, std::net::SocketAddr)>,
    address: std::net::SocketAddr,
}

impl TlsListener {
    fn new(listener: TcpListener, acceptor: TlsAcceptor) -> std::io::Result<Self> {
        let address = listener.local_addr()?;
        let (sender, ready) = mpsc::channel(BACKLOG);
        tokio::spawn(async move {
            loop {
                let (stream, peer) = match listener.accept().await {
                    Ok(accepted) => accepted,
                    Err(error) => {
                        tracing::warn!(%error, "couldn't accept a connection");
                        // Out of file descriptors, usually: trying again
                        // at once would only spin
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                // An answer is one small write, which would otherwise
                // wait for the last one to be acknowledged
                let _ = stream.set_nodelay(true);
                let (sender, acceptor) = (sender.clone(), acceptor.clone());
                tokio::spawn(async move {
                    if let Ok(Ok(stream)) = tokio::time::timeout(HANDSHAKE, acceptor.accept(stream)).await {
                        let _ = sender.send((stream, peer)).await;
                    }
                });
            }
        });
        Ok(Self { ready, address })
    }
}

impl Connected<IncomingStream<'_, TlsListener>> for Peer {
    fn connect_info(stream: IncomingStream<'_, TlsListener>) -> Self {
        Self(*stream.remote_addr())
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.ready.recv().await {
            Some(ready) => ready,
            // The task above never ends while the process runs
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(self.address)
    }
}

/// A certificate for the Service, trusted by itself: what to serve
/// with, and what to tell the API server to trust.
fn certificate() -> Result<(TlsAcceptor, String)> {
    let wrong = |error: &dyn std::fmt::Display| Error::Config(format!("making the webhook's certificate: {error}"));
    let made = rcgen::generate_simple_self_signed(vec![SERVICE_HOST.to_string()]).map_err(|error| wrong(&error))?;
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(made.signing_key.serialize_der()));
    let config = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![made.cert.der().clone()], key)
        .map_err(|error| wrong(&error))?;
    Ok((TlsAcceptor::from(Arc::new(config)), made.cert.pem()))
}

/// Tell the API server where the webhook is and what to trust, now and
/// whenever the configuration stops saying so.
async fn register(client: Client, secret: String, pem: String) {
    let configurations = Api::<ValidatingWebhookConfiguration>::all(client);
    let bundle = base64::engine::general_purpose::STANDARD.encode(pem);
    // Merged by name: the rest of the webhook is the installer's
    let patch = json!({
        "webhooks": [{
            "name": WEBHOOK,
            "clientConfig": { "caBundle": bundle, "service": { "path": format!("/{secret}") } },
        }],
    });
    loop {
        match configurations
            .patch(CONFIGURATION, &PatchParams::default(), &Patch::Strategic(&patch))
            .await
        {
            Ok(_) => {}
            Err(error) if is_not_found(&error) => tracing::warn!(
                "there's no ValidatingWebhookConfiguration {CONFIGURATION}, so an organization can pass its limits by asking from several namespaces at once; the installer's cirrus package makes it"
            ),
            Err(error) => tracing::warn!(%error, "couldn't register the webhook for organizations' limits"),
        }
        tokio::time::sleep(REGISTER_EVERY).await;
    }
}

/// Serve the webhook, and keep it registered.
pub async fn run(client: Client, settings: Settings, ledger: Arc<Ledger>) -> Result<()> {
    let (acceptor, pem) = certificate()?;
    let secret: String = rand::rng()
        .random::<[u8; 32]>()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let failed = |error: std::io::Error| Error::Config(format!("serving the admission webhook: {error}"));
    let listener = TcpListener::bind(&settings.admission_address).await.map_err(failed)?;
    tracing::info!(address = %settings.admission_address, "listening for admission reviews");
    let listener = TlsListener::new(listener, acceptor).map_err(failed)?;
    let router = Router::new()
        .route("/{secret}", post(review))
        .with_state(Arc::new(Server {
            ledger,
            secret: secret.clone(),
        }));
    // The path is the secret, so only its shape is logged
    let router = access::logged(router, "admission", Unmatched::Hidden);
    tokio::select! {
        result = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<Peer>(),
        ) => result.map_err(failed),
        () = register(client, secret, pem) => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::organizations::pool::{Amounts, CPU};
    use std::collections::BTreeMap;

    fn request(namespace: &str, before: &str, after: &str) -> Request {
        let quota = |used: &str| {
            json!({
                "metadata": {
                    "name": "cirrus-organization", "namespace": namespace,
                    "labels": { ORGANIZATION_LABEL: "acme" },
                },
                "spec": { "hard": { CPU: "4" } },
                "status": { "hard": { CPU: "4" }, "used": { CPU: used } },
            })
        };
        let review: Review = serde_json::from_value(json!({
            "apiVersion": "admission.k8s.io/v1",
            "kind": "AdmissionReview",
            "request": {
                "uid": "one", "operation": "UPDATE", "subResource": "status", "dryRun": false,
                "object": quota(after), "oldObject": quota(before),
            },
        }))
        .unwrap();
        review.request
    }

    #[test]
    fn a_quota_write_is_read_as_one_namespace_asking() {
        let ledger = Ledger::default();
        ledger.record(
            "acme",
            &Amounts::from([(CPU.to_string(), 4000)]),
            &BTreeMap::new(),
            Instant::now(),
        );
        assert!(decide(&ledger, &request("acme", "0", "3")).is_ok());
        assert!(decide(&ledger, &request("acme-staging", "500m", "1500m")).is_err());
        assert!(decide(&ledger, &request("acme-staging", "500m", "1")).is_ok());
    }

    #[test]
    fn a_certificate_is_made_for_the_service() {
        crate::install_crypto_provider();
        let (_, pem) = certificate().unwrap();
        assert!(pem.starts_with("-----BEGIN CERTIFICATE-----"));
    }
}
