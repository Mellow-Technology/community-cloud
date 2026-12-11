//! @file
//! Which user an application's image runs as, and so how far its pods
//! can be locked down.
//!
//! Every container Cirrus runs is kept from gaining privileges. One
//! whose image runs as a numbered user other than root also gets
//! runAsNonRoot and no capabilities at all. That's only done when the
//! image says so: plenty of images (nginx among them) start as root and
//! drop to another user themselves, and need root's capabilities to do
//! it. A user given by name rather than number can't be checked by the
//! kubelet, which refuses runAsNonRoot for it outright, so it's left
//! as it is too.
//!
//! The user comes from the image's config, read once per image and
//! kept in the status, the way the port is. A registry that can't be
//! asked leaves the pod as it would otherwise be rather than holding up
//! a rollout.

use super::Context;
use crate::crd::{ImageUser, WebApplication};
use crate::error::{Error, Result};
use crate::registry::{ImageReference, Registry};

/// The user `image` runs as, or None when it couldn't be found out.
pub async fn resolve(
    ctx: &Context,
    app: &WebApplication,
    image: &str,
    known: &mut Vec<ImageUser>,
) -> Result<Option<String>> {
    if let Some(user) = cached(known, image) {
        return Ok(Some(user));
    }
    let Ok(reference) = ImageReference::parse(image) else {
        return Ok(None);
    };
    let credentials = super::port::credentials(ctx, app, &reference.registry).await?;
    match Registry::new(reference, credentials).user().await {
        Ok(user) => {
            known.push(ImageUser {
                image: image.to_string(),
                user: user.clone(),
            });
            Ok(Some(user))
        }
        Err(Error::Registry(problem)) => {
            tracing::info!(%image, %problem, "couldn't read the image's user, so its pods aren't locked down further");
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// The user an earlier pass read for an image.
pub fn cached(known: &[ImageUser], image: &str) -> Option<String> {
    known
        .iter()
        .find(|entry| entry.image == image)
        .map(|entry| entry.user.clone())
}

/// Keep only the entries for images still in play.
pub fn prune(known: &mut Vec<ImageUser>, keep: &[Option<&str>]) {
    known.retain(|entry| keep.contains(&Some(entry.image.as_str())));
    known.dedup_by(|a, b| a.image == b.image);
}

/// The user's number, when it's given as one and isn't root: "1000"
/// or "1000:1000". A name, or root, is None.
pub fn non_root_uid(user: &str) -> Option<i64> {
    let uid = user.split(':').next()?.trim();
    uid.parse::<i64>().ok().filter(|uid| *uid > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_numbered_user_other_than_root_counts() {
        assert_eq!(non_root_uid("1000"), Some(1000));
        assert_eq!(non_root_uid("65532:65532"), Some(65532));
        assert_eq!(non_root_uid("0"), None);
        assert_eq!(non_root_uid("0:0"), None);
        assert_eq!(non_root_uid(""), None);
        assert_eq!(non_root_uid("node"), None);
        assert_eq!(non_root_uid("nginx:nginx"), None);
    }

    #[test]
    fn keeps_only_images_in_play() {
        let mut known = vec![
            ImageUser {
                image: "a".into(),
                user: "1000".into(),
            },
            ImageUser {
                image: "b".into(),
                user: String::new(),
            },
        ];
        assert_eq!(cached(&known, "b"), Some(String::new()));
        prune(&mut known, &[Some("b")]);
        assert_eq!(known.len(), 1);
        assert_eq!(cached(&known, "a"), None);
    }
}
