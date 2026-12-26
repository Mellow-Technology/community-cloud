//! @file
//! What Cirrus makes for an organization: its namespaces, and in each
//! a quota, the defaults that quota needs, and who's let in.
//!
//! The RoleBindings are owned by the Organization, so deleting it ends
//! its people's access and nothing else. The namespaces and what limits
//! them aren't: they hold a customer's data, and a deletion that took
//! that along would be one slip from losing it. They stay labelled, so
//! an Organization made again under the name has them back.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::{
    LimitRange, LimitRangeItem, LimitRangeSpec, Namespace, ResourceQuota, ResourceQuotaSpec,
};
use k8s_openapi::api::rbac::v1::{RoleBinding, RoleRef, Subject};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use kube::api::ObjectMeta;
use kube::{Resource, ResourceExt};

use super::pool::{self, Amounts};
use super::{ContainerDefaults, ORGANIZATION_LABEL, Organization, POOLED_LABEL, Role};
use crate::isolation::{ISOLATION_LABEL, ISOLATION_ON};

/// The ResourceQuota and LimitRange in each namespace. Not the name
/// Meteorologist's go by, "community-cloud", so neither writes over
/// the other's: with both, the tighter holds.
pub const LIMITS_NAME: &str = "cirrus-organization";

const RBAC: &str = "rbac.authorization.k8s.io";

// What the API server puts before a group's name from Authentik, and
// what the name has to start with to be let in: AUTHENTIK_PREFIX and
// CLUSTER_GROUP_PREFIX in installer/src/cli/commands/ClusterSignIn.ts,
// which its tests hold this to
pub(super) const GROUP_PREFIX: &str = "authentik:";
pub const GROUP_START: &str = "k8s-org-";

/// The roles someone can have, and the ClusterRole each is bound to.
///
/// An owner and an admin get no more in a namespace than a member.
/// Kubernetes's "admin" would let them write RoleBindings, and so let
/// in anyone at all behind the Organization's back; what sets them
/// apart is looking after the organization's people, once that's
/// something they can do themselves.
pub const ROLES: [(Role, &str); 4] = [
    (Role::Owner, "edit"),
    (Role::Admin, "edit"),
    (Role::Member, "edit"),
    (Role::Viewer, "view"),
];

/// The ClusterRoles above, once each. What Cirrus's own role lets it
/// bind (k8s/operators/cirrus/Cirrus.rbac.yaml).
pub const CLUSTER_ROLES: [&str; 2] = ["edit", "view"];

/// The group for a role, as it's named in Authentik. A role has no
/// hyphen in it, so two organizations can't come to the same name.
pub fn group(organization: &str, role: Role) -> String {
    format!("{GROUP_START}{organization}-{}", role.as_str())
}

fn labels(organization: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
        (ORGANIZATION_LABEL.to_string(), organization.to_string()),
    ])
}

fn metadata(organization: &str, namespace: &str, name: &str) -> ObjectMeta {
    ObjectMeta {
        name: Some(name.to_string()),
        namespace: Some(namespace.to_string()),
        labels: Some(labels(organization)),
        ..Default::default()
    }
}

/// A namespace as it's first made: the organization's, and closed to
/// every other. Only ever created, never applied over one that's
/// there, so an administrator can open it afterwards.
pub fn namespace(organization: &str, name: &str) -> Namespace {
    Namespace {
        metadata: ObjectMeta {
            name: Some(name.to_string()),
            labels: Some(BTreeMap::from([
                ("app.kubernetes.io/created-by".to_string(), "cirrus".to_string()),
                (ORGANIZATION_LABEL.to_string(), organization.to_string()),
                (ISOLATION_LABEL.to_string(), ISOLATION_ON.to_string()),
            ])),
            ..Default::default()
        },
        ..Default::default()
    }
}

/// A namespace's quota, for its share of the limits, and labelled when
/// it shares them with others.
pub fn quota(organization: &str, namespace: &str, share: &Amounts, pooled: bool) -> ResourceQuota {
    let mut metadata = metadata(organization, namespace, LIMITS_NAME);
    if pooled {
        metadata
            .labels
            .get_or_insert_default()
            .insert(POOLED_LABEL.to_string(), "true".to_string());
    }
    ResourceQuota {
        metadata,
        spec: Some(ResourceQuotaSpec {
            hard: Some(
                pool::quantities(share)
                    .into_iter()
                    .map(|(key, quantity)| (key, Quantity(quantity)))
                    .collect(),
            ),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// What a container in a namespace gets when it doesn't say.
pub fn limit_range(organization: &str, namespace: &str, defaults: &ContainerDefaults) -> LimitRange {
    let both = |cpu: &Option<String>, memory: &Option<String>| {
        let given: BTreeMap<String, Quantity> = [("cpu", cpu), ("memory", memory)]
            .into_iter()
            .filter_map(|(name, value)| Some((name.to_string(), Quantity(value.clone()?))))
            .collect();
        (!given.is_empty()).then_some(given)
    };
    LimitRange {
        metadata: metadata(organization, namespace, LIMITS_NAME),
        spec: Some(LimitRangeSpec {
            limits: vec![LimitRangeItem {
                type_: "Container".to_string(),
                default: both(&defaults.cpu_limit, &defaults.memory_limit),
                default_request: both(&defaults.cpu_request, &defaults.memory_request),
                ..Default::default()
            }],
        }),
    }
}

/// The RoleBinding for one ClusterRole. Named for it, since what a
/// RoleBinding binds can't be changed once it's made.
pub fn binding_name(cluster_role: &str) -> String {
    format!("{LIMITS_NAME}-{cluster_role}")
}

/// Who's let in to a namespace: a RoleBinding for each ClusterRole.
pub fn role_bindings(organization: &Organization, namespace: &str) -> Vec<RoleBinding> {
    let name = organization.name_any();
    CLUSTER_ROLES
        .iter()
        .map(|cluster_role| RoleBinding {
            metadata: ObjectMeta {
                owner_references: organization.controller_owner_ref(&()).map(|owner| vec![owner]),
                ..metadata(&name, namespace, &binding_name(cluster_role))
            },
            role_ref: RoleRef {
                api_group: RBAC.to_string(),
                kind: "ClusterRole".to_string(),
                name: cluster_role.to_string(),
            },
            subjects: Some(
                ROLES
                    .iter()
                    .filter(|(_, bound)| bound == cluster_role)
                    .map(|(role, _)| Subject {
                        api_group: Some(RBAC.to_string()),
                        kind: "Group".to_string(),
                        name: format!("{GROUP_PREFIX}{}", group(&name, *role)),
                        ..Default::default()
                    })
                    .collect(),
            ),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::organizations::OrganizationSpec;

    fn organization() -> Organization {
        let mut made = Organization::new("acme", OrganizationSpec::default());
        made.metadata.uid = Some("org-uid".into());
        made
    }

    #[test]
    fn members_may_edit_and_viewers_only_look() {
        let bindings = role_bindings(&organization(), "acme-staging");
        let found: Vec<(&str, Vec<&str>)> = bindings
            .iter()
            .map(|binding| {
                (
                    binding.role_ref.name.as_str(),
                    binding
                        .subjects
                        .iter()
                        .flatten()
                        .map(|subject| subject.name.as_str())
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            found,
            [
                (
                    "edit",
                    vec![
                        "authentik:k8s-org-acme-owner",
                        "authentik:k8s-org-acme-admin",
                        "authentik:k8s-org-acme-member"
                    ]
                ),
                ("view", vec!["authentik:k8s-org-acme-viewer"]),
            ]
        );
    }

    #[test]
    fn every_role_is_bound_to_a_role_cirrus_may_bind() {
        for (role, cluster_role) in ROLES {
            assert!(CLUSTER_ROLES.contains(&cluster_role), "{role:?}");
            assert!(!role.as_str().contains('-'), "{role:?}");
        }
    }

    #[test]
    fn only_access_goes_with_the_organization() {
        let owner = &role_bindings(&organization(), "acme")[0]
            .metadata
            .owner_references
            .clone()
            .unwrap()[0];
        assert_eq!((owner.kind.as_str(), owner.uid.as_str()), ("Organization", "org-uid"));
        assert!(namespace("acme", "acme").metadata.owner_references.is_none());
        assert!(
            quota("acme", "acme", &Amounts::new(), false)
                .metadata
                .owner_references
                .is_none()
        );
    }

    #[test]
    fn only_a_shared_quota_is_asked_about() {
        let labels = |pooled| quota("acme", "acme", &Amounts::new(), pooled).metadata.labels.unwrap();
        assert_eq!(labels(true).get(POOLED_LABEL).map(String::as_str), Some("true"));
        assert!(!labels(false).contains_key(POOLED_LABEL));
    }

    #[test]
    fn a_namespace_starts_closed_and_labelled() {
        let labels = namespace("acme", "acme-staging").metadata.labels.unwrap();
        assert_eq!(labels[ORGANIZATION_LABEL], "acme");
        assert_eq!(labels[ISOLATION_LABEL], "on");
    }

    #[test]
    fn the_defaults_leave_out_what_is_not_set() {
        let defaults = pool::container_defaults(None).unwrap();
        let item = limit_range("acme", "acme", &defaults).spec.unwrap().limits.remove(0);
        assert_eq!(item.default.unwrap().keys().collect::<Vec<_>>(), ["memory"]);
        assert_eq!(
            item.default_request.unwrap().keys().collect::<Vec<_>>(),
            ["cpu", "memory"]
        );
    }
}
