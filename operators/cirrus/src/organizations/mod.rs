//! @file
//! Organization: a customer, team or client of the cluster, with the
//! namespaces they work in, how much they may use, and who gets in.
//!
//! Taking someone on used to be a list of things done by hand in
//! several places: make a namespace, label it, work out a quota, write
//! a RoleBinding. Nothing said which namespaces were whose, so a limit
//! could only be put on each one alone. An Organization says it once,
//! and is the way an administrator does it through an API: the
//! Kubernetes one, with whatever rights RBAC gives them, and the audit
//! log saying who did.
//!
//! From one, Cirrus makes its namespaces, closed to everyone else's
//! (isolation.rs); keeps all of them together within one set of limits
//! (pool.rs); lets its people in, by role (objects.rs); and puts them
//! in the groups that say who they are, inviting the ones without an
//! account (people.rs); and gives its owners a namespace of the
//! organization's own to keep agents in, each an OrganizationAgent
//! whose token manages the applications in its namespaces (agents.rs).
//!
//! Its people are groups in the identity provider, one for each role,
//! named `k8s-org-<organization>-<role>`. The "k8s-" is what the API
//! server already asks of a group before letting anyone in
//! (installer/src/cli/commands/ClusterSignIn.ts), so nothing there
//! changes. Someone in several organizations is in a group of each.
//! Cirrus makes the groups and keeps them to the people listed, when
//! it's been given an account in Authentik (authentik.rs). Without one
//! they're made by hand, under the names `status.groups` lists.
//!
//! Limits come from an OrganizationPlan, so what "small" means is the
//! cluster's to define and is changed in one place for everyone on it.
//! An organization can set any of them itself instead.
//!
//! Both are cluster-scoped, and no role a tenant is given covers
//! either: an organization able to change its own would set its own
//! limits, or take in someone else's namespace.
//!
//! Which namespaces are an organization's is said by a label on each,
//! which only someone who can change a Namespace can set. Cirrus labels
//! the ones it makes and refuses one that exists without it, so a slip
//! in the list can't hand a running namespace to a customer.

pub mod admission;
pub mod agents;
pub mod amounts;
pub mod authentik;
pub mod controller;
pub mod ledger;
pub mod objects;
pub mod people;
pub mod pool;

use std::collections::BTreeMap;

use k8s_openapi::apimachinery::pkg::apis::meta::v1::{Condition, Time};
use kube::CustomResource;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::settings::Settings;

/// On a Namespace, and on what Cirrus puts in it: whose it is.
pub const ORGANIZATION_LABEL: &str = "community-cloud.technology/organization";

/// On an organization's quotas while it has several namespaces, when
/// the limit is more than any one quota can keep: what has the API
/// server ask Cirrus (admission.rs).
pub const POOLED_LABEL: &str = "community-cloud.technology/pooled";

// Beginnings that already mean something to the cluster: Kubernetes's
// own, the installer's, and the namespaces Cirrus makes for builders
const RESERVED_PREFIXES: [&str; 3] = ["kube-", "cc-", "cirrus-"];

// The longest a name may be: a Namespace's, and a label's value
const MAX_NAME: usize = 63;

/// A customer, team or client, and what they're given.
#[derive(CustomResource, Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[kube(
    group = "community-cloud.technology",
    version = "v1alpha1",
    kind = "Organization",
    plural = "organizations",
    shortname = "org",
    status = "OrganizationStatus",
    printcolumn = r#"{"name":"Title","type":"string","jsonPath":".spec.title"}"#,
    printcolumn = r#"{"name":"Plan","type":"string","jsonPath":".spec.plan"}"#,
    printcolumn = r#"{"name":"Namespaces","type":"string","jsonPath":".spec.namespaces"}"#,
    printcolumn = r#"{"name":"Ready","type":"string","jsonPath":".status.conditions[?(@.type==\"Ready\")].status"}"#,
    printcolumn = r#"{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp"}"#
)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationSpec {
    /// What people call it, when its name isn't enough.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,

    /// The OrganizationPlan its limits come from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,

    /// Limits of its own, each in place of the plan's. Without a plan,
    /// these are all it has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,

    /// The namespaces it works in. Each is made if it isn't there. One
    /// that is has to carry the label
    /// community-cloud.technology/organization with this organization's
    /// name. Taking one off the list takes its people's access away and
    /// leaves the namespace, and everything in it, where it is.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub namespaces: Vec<String>,

    /// Its people, by email address. Each is put in the group for their
    /// role in Authentik, and someone with no account there is emailed
    /// an invitation to make one. The groups hold who's listed here and
    /// nobody else: taking someone off the list ends their access, and
    /// leaves their account.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<OrganizationMember>,
}

/// An agent of an organization: something that manages applications
/// in its namespaces over Meteorologist's MCP endpoint, with a token
/// of its own.
///
/// It lives in the namespace Cirrus keeps for the organization,
/// `cirrus-org-<organization>`, where the organization's owners and
/// nobody else of its people may write one. Cirrus makes a
/// ServiceAccount of the same name beside it and lets that in to the
/// namespaces below. One in any other namespace is never looked at.
#[derive(CustomResource, Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[kube(
    group = "community-cloud.technology",
    version = "v1alpha1",
    kind = "OrganizationAgent",
    plural = "organizationagents",
    shortname = "orgagent",
    namespaced,
    status = "OrganizationAgentStatus",
    printcolumn = r#"{"name":"Organization","type":"string","jsonPath":".status.organization"}"#,
    printcolumn = r#"{"name":"Namespaces","type":"string","jsonPath":".status.namespaces"}"#,
    printcolumn = r#"{"name":"Ready","type":"string","jsonPath":".status.conditions[?(@.type==\"Ready\")].status"}"#,
    printcolumn = r#"{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp"}"#
)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationAgentSpec {
    /// The namespaces it works in. Left out or empty, every one of the
    /// organization's, whichever those come to be. Listed, only those,
    /// and of those only the ones that are the organization's at the
    /// time: any other is refused in the status, and never opened.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub namespaces: Vec<String>,
}

/// What Cirrus has made of an OrganizationAgent. Meteorologist takes
/// where a token works from here, so it's only ever Cirrus's to write.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationAgentStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<Condition>,
    /// The organization it's an agent of.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    /// Its ServiceAccount, in its own namespace, which a token is made
    /// for. Not there until Cirrus has made it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_account: Option<String>,
    /// The namespaces its ServiceAccount is let in to.
    #[serde(default)]
    pub namespaces: Vec<String>,
    /// The namespaces it lists that it isn't let in to, and why.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refused: Vec<RefusedNamespace>,
}

#[derive(Deserialize, Serialize, Clone, Debug, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RefusedNamespace {
    pub name: String,
    pub message: String,
}

/// One of an organization's people.
#[derive(Deserialize, Serialize, Clone, Debug, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationMember {
    /// The address of their account in Authentik, or the one to invite.
    /// Capitals make no difference.
    pub email: String,
    pub role: Role,
}

/// What someone is to an organization.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, JsonSchema, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Owner,
    Admin,
    Member,
    /// Sees what's in its namespaces, and changes nothing
    Viewer,
}

impl Role {
    pub const ALL: [Self; 4] = [Self::Owner, Self::Admin, Self::Member, Self::Viewer];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Member => "member",
            Self::Viewer => "viewer",
        }
    }
}

/// The most an organization may use, over all of its namespaces
/// together.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// CPUs its containers reserve, such as "4" or "500m". Left out,
    /// there's no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<String>,
    /// Memory its containers are limited to, such as "8Gi". Left out,
    /// there's no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<String>,
    /// The size of its volumes, databases' included, such as "50Gi".
    /// Left out, there's no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<String>,
    /// NVIDIA GPUs. Left out, it gets none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nvidia_gpu: Option<u32>,
    /// AMD GPUs. Left out, it gets none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amd_gpu: Option<u32>,
}

impl Limits {
    fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

/// A size organizations can be given: a set of limits, by name.
#[derive(CustomResource, Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[kube(
    group = "community-cloud.technology",
    version = "v1alpha1",
    kind = "OrganizationPlan",
    plural = "organizationplans",
    shortname = "orgplan",
    printcolumn = r#"{"name":"CPU","type":"string","jsonPath":".spec.limits.cpu"}"#,
    printcolumn = r#"{"name":"Memory","type":"string","jsonPath":".spec.limits.memory"}"#,
    printcolumn = r#"{"name":"Storage","type":"string","jsonPath":".spec.limits.storage"}"#,
    printcolumn = r#"{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp"}"#
)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationPlanSpec {
    /// What people call it, when its name isn't enough.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,

    /// The most an organization on it may use, over all of its
    /// namespaces together.
    pub limits: Limits,

    /// What each container gets when it doesn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container_defaults: Option<ContainerDefaults>,
}

/// What a container gets when it doesn't say. With a limit on CPU or
/// memory Kubernetes refuses a pod that states neither, so there always
/// are some.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerDefaults {
    /// CPU reserved: "100m" when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_request: Option<String>,
    /// The most CPU it may use. No limit when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_limit: Option<String>,
    /// Memory reserved: "128Mi" when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_request: Option<String>,
    /// The most memory it may use: "512Mi" when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_limit: Option<String>,
}

/// What Cirrus has made of an Organization.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<Condition>,
    /// The limits in force, as a ResourceQuota names them. Behind the
    /// spec while a smaller plan is refused for being below what's
    /// used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<BTreeMap<String, String>>,
    /// What its namespaces use of them together.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<BTreeMap<String, String>>,
    /// Every namespace that's the organization's, or that it asks for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub namespaces: Vec<OrganizationNamespaceStatus>,
    /// The group to put its people in for each role.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<OrganizationGroupStatus>,
    /// Where each of its people has got to.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<OrganizationMemberStatus>,
    /// The namespace its agents are kept in, where its owners make
    /// them. Not there until Cirrus has made it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents_namespace: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationMemberStatus {
    /// The address, in lower case.
    pub email: String,
    pub role: Role,
    pub state: MemberState,
    /// When their invitation stops working, or did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invited_until: Option<Time>,
    /// Why, when they aren't in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, JsonSchema, PartialEq, Eq)]
pub enum MemberState {
    /// Has an account, and is in the group for their role
    Joined,
    /// Has been emailed an invitation, and hasn't used it
    Invited,
    /// Didn't use it in time, or it was withdrawn in Authentik. Take
    /// them off the list and put them back to send another
    Lapsed,
    /// Was in, and has no account under this address any more
    Gone,
    /// Can't be let in as listed
    Refused,
    /// Has an invitation that couldn't be emailed. It's tried again
    Unsent,
}

#[derive(Deserialize, Serialize, Clone, Debug, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationNamespaceStatus {
    pub name: String,
    pub state: NamespaceState,
    /// Why, when it isn't ready.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, JsonSchema, PartialEq, Eq)]
pub enum NamespaceState {
    /// The organization's, and its people are let in
    Ready,
    /// Asked for, and not the organization's to have
    Refused,
    /// Being deleted
    Terminating,
    /// Off the list but still labelled as the organization's: nobody is
    /// let in, and what runs there still counts against its limits
    Detached,
}

#[derive(Deserialize, Serialize, Clone, Debug, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationGroupStatus {
    pub role: String,
    /// The group's name in the identity provider.
    pub group: String,
}

/// Whether a name can be a Namespace's, or a label's value.
fn is_label(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Whether a namespace's name is one an organization can't have,
/// whatever it's labelled.
pub fn is_reserved(name: &str, settings: &Settings) -> bool {
    name == "default"
        || RESERVED_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
        || name == settings.services_namespace
        || settings
            .platform_namespaces()
            .iter()
            .chain(&settings.trusted_namespaces)
            .any(|platform| platform == name)
}

impl Organization {
    /// The namespaces asked for, once each.
    pub fn namespaces(&self) -> Vec<&str> {
        let mut all: Vec<&str> = self.spec.namespaces.iter().map(String::as_str).collect();
        all.sort_unstable();
        all.dedup();
        all
    }

    /// The plan asked for, if one is.
    pub fn plan(&self) -> Option<&str> {
        self.spec.plan.as_deref().filter(|plan| !plan.is_empty())
    }

    /// What's wrong with the spec on its own, as sentences.
    pub fn problems(&self, settings: &Settings) -> Vec<String> {
        use kube::ResourceExt;
        let mut problems = Vec::new();
        let name = self.name_any();
        if !is_label(&name) {
            // A custom resource's own name may be longer, and have dots
            problems.push(format!(
                "\"{name}\" can't be an organization's name, which is lower-case letters, digits and hyphens, {MAX_NAME} at most"
            ));
        }
        if self.plan().is_none() && self.spec.limits.as_ref().is_none_or(Limits::is_empty) {
            // An organization that could use the whole cluster because
            // a line was left out is worse than one that doesn't start
            problems.push("it has no limits: name a plan, or set limits".to_string());
        }
        for namespace in self.namespaces() {
            if !is_label(namespace) {
                problems.push(format!("\"{namespace}\" isn't a name a namespace can have"));
            } else if is_reserved(namespace, settings) {
                problems.push(format!("the namespace {namespace} is the cluster's own"));
            }
        }
        problems
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn organization(name: &str, namespaces: &[&str]) -> Organization {
        Organization::new(
            name,
            OrganizationSpec {
                plan: Some("small".into()),
                namespaces: namespaces.iter().map(|name| name.to_string()).collect(),
                ..Default::default()
            },
        )
    }

    #[test]
    fn a_plain_one_is_fine() {
        let settings = Settings::default();
        assert!(
            organization("acme", &["acme", "acme-staging"])
                .problems(&settings)
                .is_empty()
        );
        assert!(organization("acme", &[]).problems(&settings).is_empty());
    }

    #[test]
    fn its_name_has_to_fit_a_label() {
        let settings = Settings::default();
        assert!(!organization("acme.example", &[]).problems(&settings).is_empty());
        assert!(!organization(&"a".repeat(64), &[]).problems(&settings).is_empty());
    }

    #[test]
    fn the_clusters_own_namespaces_are_never_an_organizations() {
        let settings = Settings::default();
        for name in [
            "default",
            "kube-system",
            "cc-office",
            "community-cloud",
            "external-dns",
            "seaweedfs",
            "cnpg-system",
            "cirrus-builds-acme",
            "cirrus-org-acme",
        ] {
            let problems = organization("acme", &[name]).problems(&settings);
            assert!(problems.iter().any(|problem| problem.contains(name)), "{name}");
        }
    }

    #[test]
    fn having_no_limits_has_to_be_meant() {
        let settings = Settings::default();
        let mut none = organization("acme", &["acme"]);
        none.spec.plan = None;
        assert!(none.problems(&settings)[0].contains("no limits"));
        // An empty block is no more meant than none
        none.spec.limits = Some(Limits::default());
        assert!(none.problems(&settings)[0].contains("no limits"));
        none.spec.limits = Some(Limits {
            cpu: Some("4".into()),
            ..Default::default()
        });
        assert!(none.problems(&settings).is_empty());
    }
}
