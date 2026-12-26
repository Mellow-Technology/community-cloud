//! @file
//! Cirrus's entry point: the controllers — WebApplications,
//! DnsProviders, ServiceOfferings, Organizations and each namespace's
//! capabilities — and the webhook server, side by side in one process.
//!
//! They share a Kubernetes client and nothing else; the webhook only
//! writes a release into a WebApplication's status, and the controller
//! picks it up from there. If any of them stops, the process exits, so
//! the Deployment restarts the lot rather than leaving part of Cirrus
//! running.

use std::sync::Arc;

use cirrus::access::{self, Peer, Unmatched};
use cirrus::capabilities;
use cirrus::dns;
use cirrus::domains;
use cirrus::offerings;
use cirrus::organizations::{self, ledger::Ledger};
use cirrus::reconcile::{self, Context};
use cirrus::settings::Settings;
use cirrus::webhook;
use kube::Client;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .json()
        .init();

    cirrus::install_crypto_provider();
    let settings = Settings::from_env();
    cirrus::outbound::configure(settings.outbound_allow.clone());
    let client = Client::try_default().await?;
    if settings.webhook_base_url.is_none() {
        tracing::warn!(
            "CIRRUS_WEBHOOK_BASE_URL isn't set: no webhooks will be registered, and releases are found by polling"
        );
    }

    let listener = tokio::net::TcpListener::bind(&settings.listen_address).await?;
    tracing::info!(address = %settings.listen_address, "listening");
    let router = webhook::router(Arc::new(Context {
        client: client.clone(),
        settings: settings.clone(),
    }));
    // Every request is logged with the address it came from
    // (access.rs)
    let router = access::logged(router, "hooks", Unmatched::Shown);
    let server =
        axum::serve(listener, router.into_make_service_with_connect_info::<Peer>()).with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        });

    let metrics_listener = tokio::net::TcpListener::bind(&settings.metrics_address).await?;
    tracing::info!(address = %settings.metrics_address, "serving metrics");
    let metrics_router = access::logged(cirrus::metrics::router(), "metrics", Unmatched::Shown);
    let metrics = axum::serve(
        metrics_listener,
        metrics_router.into_make_service_with_connect_info::<Peer>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    });

    // What each organization uses, which its controller keeps and the
    // admission webhook answers from
    let ledger = Arc::new(Ledger::default());
    tokio::select! {
        result = server => result?,
        result = metrics => result?,
        () = reconcile::run(client.clone(), settings.clone()) => {}
        () = dns::controller::run(client.clone(), settings.clone()) => {}
        () = domains::controller::run(client.clone(), settings.clone()) => {}
        () = capabilities::controller::run(client.clone(), settings.clone()) => {}
        () = organizations::controller::run(client.clone(), settings.clone(), ledger.clone()) => {}
        result = organizations::admission::run(client.clone(), settings.clone(), ledger) => result?,
        () = offerings::controller::run(client, settings) => {}
    }
    Ok(())
}
