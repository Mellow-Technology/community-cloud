//! @file
//! What has to be removed by hand when a WebApplication is deleted.
//!
//! Everything in the application's own namespace is owned by the
//! WebApplication and goes with it, its Postgres role and database
//! included. (CloudNativePG keeps the database itself when its
//! Database resource goes, and the namespace's Postgres isn't owned by
//! any application, so no data goes.) What's in cc-office for RabbitMQ
//! can't be — an owner reference can't cross namespaces — and neither
//! can the webhook on the GitLab project. Those are removed here,
//! before the finalizer lets the WebApplication go. Only those labelled
//! as this application's: under the old names, another application
//! could have had the same one.
//!
//! A webhook that can't be removed — the token revoked, GitLab down —
//! is logged and left, rather than holding the deletion up forever.

use super::Context;
use crate::crd::WebApplication;
use crate::error::Result;
use crate::forge;
use crate::naming::{legacy_shared_name, shared_name};
use crate::resources::{self, PERMISSION, RABBITMQ_USER, VHOST};

pub async fn run(ctx: &Context, app: &WebApplication) -> Result<()> {
    let (namespace, name) = super::identity(app);
    let services = &ctx.settings.services_namespace;

    // Whatever the spec says now, since a block removed earlier may
    // have left these behind, and under either name
    for shared in [shared_name(&namespace, &name), legacy_shared_name(&namespace, &name)] {
        for kind in [&PERMISSION, &RABBITMQ_USER, &VHOST] {
            let existing = resources::get_dynamic(&ctx.client, kind, services, &shared).await?;
            if existing.is_some_and(|object| super::shared::labelled_for(&object, &namespace, &name)) {
                resources::delete_dynamic(&ctx.client, kind, services, &shared).await?;
            }
        }
    }

    // Its namespace's sign-in, when this was the last environment
    // behind it, and the address Authentik sent its people back to.
    // Not worth holding the deletion up for
    if super::gate::wanted(app)
        && let Err(error) = super::gate::sync(ctx, &namespace, Some(&name)).await
    {
        tracing::warn!(%namespace, %name, %error, "couldn't tidy the namespace's sign-in away; leaving it");
    }

    let hook = app.status.as_ref().and_then(|status| status.webhook.clone());
    if let (Some(hook), Some(source)) = (hook, app.gitlab()) {
        let removed = async {
            let gitlab = forge::gitlab_client(&ctx.client, app, source).await?;
            gitlab.delete_hook(&source.project, hook.hook_id).await
        };
        if let Err(error) = removed.await {
            tracing::warn!(%namespace, %name, %error, "couldn't remove the GitLab webhook; leaving it");
        }
    }
    // A hook on its repository, on a Forgejo other than the cluster's
    // own. The cluster's own has the namespace's organization hook,
    // which outlives any one application.
    let hook = app.status.as_ref().and_then(|status| status.webhook.clone());
    if let (Some(hook), Some(source)) = (hook, app.forgejo()) {
        let removed = async {
            let access = forge::forgejo_client(&ctx.client, app, source).await?;
            if access.builtin {
                return Ok(());
            }
            access.forgejo.delete_repo_hook(&source.repository, hook.hook_id).await
        };
        if let Err(error) = removed.await {
            tracing::warn!(%namespace, %name, %error, "couldn't remove the Forgejo webhook; leaving it");
        }
    }
    let hook = app.status.as_ref().and_then(|status| status.webhook.clone());
    if let (Some(hook), Some(source)) = (hook, app.github()) {
        let removed = async {
            let github = forge::github_client(&ctx.client, app, source).await?;
            github.delete_hook(&source.repository, hook.hook_id).await
        };
        if let Err(error) = removed.await {
            tracing::warn!(%namespace, %name, %error, "couldn't remove the GitHub webhook; leaving it");
        }
    }
    Ok(())
}
