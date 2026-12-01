//! @file
//! The region an application's pods run in, when it says.
//!
//! A namespace can be placed in a region already: the installer's
//! placement labels it, and an admission policy gives every pod made
//! there a node affinity for the region (installer/src/util/placement.ts).
//! That suits a namespace whose applications belong together. This is
//! for one application that belongs somewhere else, or for a namespace
//! that isn't placed at all.
//!
//! The pods are given a node selector on the region. The policy leaves
//! a pod alone when its node selector already names a region, so the
//! application's region takes the place of the namespace's rather than
//! being added to it, which would leave a pod nowhere to go.
//!
//! What it can't do is overrule a namespace that requires its region.
//! That's a promise about every pod in the namespace, made by whoever
//! placed it, so an application asking for another region there isn't
//! rolled out, and Provisioned says why. Asking for the region the
//! namespace requires anyway changes nothing, so that's allowed.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::Namespace;
use kube::api::Api;

use super::Context;
use crate::crd::WebApplication;
use crate::error::{Error, Result};

// Kubernetes' own label for the region a node is in
pub const REGION_LABEL: &str = "topology.kubernetes.io/region";

// What the installer's placement puts on a namespace
pub const NAMESPACE_REGION_LABEL: &str = "placement.community-cloud.technology/region";
pub const NAMESPACE_AFFINITY_LABEL: &str = "placement.community-cloud.technology/affinity";

// The one affinity that lets an application choose; a namespace without
// the label requires its region
const PREFERRED: &str = "preferred";

// A label value: what a node's region label can be
const MAX_LABEL_VALUE: usize = 63;

/// The region the application asked for, if it asked.
pub fn of(app: &WebApplication) -> Option<&str> {
    app.spec
        .region
        .as_deref()
        .map(str::trim)
        .filter(|region| !region.is_empty())
}

/// The node selector placing the application's pods, if it has a
/// region.
pub fn node_selector(app: &WebApplication) -> Option<BTreeMap<String, String>> {
    of(app).map(|region| BTreeMap::from([(REGION_LABEL.to_string(), region.to_string())]))
}

/// Whether the application may run in the region it asked for, given
/// its namespace's labels: why not, when it can't.
pub fn check(app: &WebApplication, namespace: &str, labels: &BTreeMap<String, String>) -> Option<String> {
    let region = of(app)?;
    if !is_label_value(region) {
        return Some(format!(
            "spec.region {region:?} isn't a region: a node's {REGION_LABEL}, such as \"sea\""
        ));
    }
    let required = labels
        .get(NAMESPACE_REGION_LABEL)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .filter(|_| labels.get(NAMESPACE_AFFINITY_LABEL).map(String::as_str) != Some(PREFERRED))?;
    (required != region).then(|| {
        format!(
            "{namespace} requires its pods to run in {required}, so this application can't run in {region}: \
             take spec.region off, or have the namespace only prefer its region"
        )
    })
}

/// The region every pod in a namespace is held to, if it requires one.
pub fn required(labels: &BTreeMap<String, String>) -> Option<String> {
    labels
        .get(NAMESPACE_REGION_LABEL)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .filter(|_| labels.get(NAMESPACE_AFFINITY_LABEL).map(String::as_str) != Some(PREFERRED))
        .map(str::to_string)
}

/// The same check, reading the namespace. Nothing is read for an
/// application without a region.
pub async fn ensure(ctx: &Context, app: &WebApplication) -> Result<()> {
    if of(app).is_none() {
        return Ok(());
    }
    let (namespace, _) = super::identity(app);
    let ns = Api::<Namespace>::all(ctx.client.clone()).get(&namespace).await?;
    match check(app, &namespace, &ns.metadata.labels.unwrap_or_default()) {
        None => Ok(()),
        Some(problem) => Err(Error::NotPermitted(problem)),
    }
}

// An RFC 1123 label, which is what a label's value has to be to be
// matched against a node's
fn is_label_value(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_LABEL_VALUE
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(byte))
        && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reconcile::tests::app;

    fn placed(region: &str, affinity: Option<&str>) -> BTreeMap<String, String> {
        let mut labels = BTreeMap::from([(NAMESPACE_REGION_LABEL.to_string(), region.to_string())]);
        if let Some(affinity) = affinity {
            labels.insert(NAMESPACE_AFFINITY_LABEL.to_string(), affinity.to_string());
        }
        labels
    }

    fn in_region(region: &str) -> WebApplication {
        let mut app = app();
        app.spec.region = Some(region.to_string());
        app
    }

    #[test]
    fn leaves_an_application_without_a_region_alone() {
        assert_eq!(node_selector(&app()), None);
        assert_eq!(check(&app(), "team", &placed("sea", None)), None);

        let mut blank = app();
        blank.spec.region = Some("  ".into());
        assert_eq!(node_selector(&blank), None);
    }

    #[test]
    fn selects_nodes_in_its_region() {
        let selector = node_selector(&in_region("eur")).unwrap();
        assert_eq!(selector[REGION_LABEL], "eur");
    }

    #[test]
    fn may_choose_where_the_namespace_has_no_region() {
        assert_eq!(check(&in_region("eur"), "team", &BTreeMap::new()), None);
    }

    #[test]
    fn may_choose_where_the_namespace_only_prefers_one() {
        assert_eq!(
            check(&in_region("eur"), "team", &placed("sea", Some("preferred"))),
            None
        );
    }

    #[test]
    fn may_not_leave_a_region_the_namespace_requires() {
        for affinity in [None, Some("required")] {
            let problem = check(&in_region("eur"), "team", &placed("sea", affinity)).unwrap();
            assert!(problem.contains("team requires its pods to run in sea"), "{problem}");
        }
    }

    #[test]
    fn may_ask_for_the_region_the_namespace_requires() {
        assert_eq!(check(&in_region("sea"), "team", &placed("sea", None)), None);
    }

    #[test]
    fn refuses_what_cant_be_a_region() {
        let problem = check(&in_region("South East"), "team", &BTreeMap::new()).unwrap();
        assert!(problem.contains("isn't a region"), "{problem}");
    }
}
