//! @file
//! An organization's agents: ServiceAccounts whose tokens manage the
//! applications in its namespaces, over Meteorologist's MCP endpoint,
//! and the namespace its owners keep them in.
//!
//! An agent made on a namespace's Agents tab is a ServiceAccount in
//! that namespace, and its token works there alone. One for several of
//! an organization's namespaces can't be made the same way: whoever
//! can make a ServiceAccount in one namespace would be giving
//! themselves the others. Nor can it be a list in the Organization,
//! which only the cluster's administrators may change, when it's the
//! organization's owners who are to look after their agents. So:
//!
//! - **A namespace of the organization's own**, `cirrus-org-<name>`,
//!   as a builder has `cirrus-builds-<namespace>`. Cirrus makes it for
//!   every organization. Nothing runs there. It's owned by the
//!   Organization and goes with it.
//! - **Its owners are let in to it**, and none of its other people: a
//!   RoleBinding of the owners' group to `cirrus-organization-owner`,
//!   which lets them write OrganizationAgents there, ask for a token
//!   for a ServiceAccount there, and read the ConfigMap below. Not
//!   ServiceAccounts, RoleBindings, Secrets or anything else: an owner
//!   says which agents there are, and Cirrus makes them.
//! - **An OrganizationAgent for each agent** (mod.rs), which is all an
//!   owner writes: a name, and the namespaces it works in, or none for
//!   every one the organization has.
//! - **A ServiceAccount for each**, of its name, made by Cirrus beside
//!   it and owned by it. A token is asked of the API server for it (a
//!   TokenRequest) by an owner; Cirrus never holds one, and can't make
//!   one. Deleting the OrganizationAgent deletes the ServiceAccount,
//!   which ends every token made for it.
//! - **A RoleBinding in each of the organization's namespaces**, of
//!   the ServiceAccounts that work there to
//!   `cirrus-webapplications-edit`: what a namespace's own agent has,
//!   and less than a member of the organization. Only ever that role,
//!   and only ever in a namespace that's the organization's and open
//!   to its people: an agent's list is cut down to those, and what's
//!   left over is refused in its status. The binding carries the
//!   organization's label and is owned by it, as its people's are, so
//!   it's taken out of a namespace that leaves the organization by the
//!   same sweep (controller.rs, revoke_access), whatever agents list.
//! - **Each agent's status** says which organization it's of and the
//!   namespaces it's let in to, and its ServiceAccount may read it.
//!   That's how Meteorologist, which has no access of its own, learns
//!   from a token alone where the token works. Only Cirrus writes a
//!   status: an owner's write to the agent leaves it as it was. It
//!   grants nothing either way: the RoleBindings do, and a namespace
//!   listed in error is still refused by the API server.
//! - **A ConfigMap, `cirrus-organization`,** with the organization's
//!   name, title and namespaces, for its owners to read: they can't
//!   read the Organization, and need to know what an agent can be
//!   given.
//!
//! The role for owners isn't limited to the agents' ServiceAccounts by
//! name. That would take a Role of the namespace's own, rewritten as
//! agents come and go, and Cirrus could only write one by being able
//! to ask for tokens itself, or to write roles broader than its own.
//! The only ServiceAccount there that isn't an agent's is the
//! namespace's `default`, which is bound to nothing.
//!
//! The namespace isn't labelled as the organization's
//! (`community-cloud.technology/organization`), which would count it
//! among the namespaces its people work in. It and what Cirrus puts in
//! it carry a label of their own instead.
//!
//! Taking an agent out of a namespace, or away altogether, is done
//! whatever else is wrong with the Organization, as taking a person
//! out is. Making one waits for a spec that can be read.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::{ConfigMap, Namespace, ServiceAccount};
use k8s_openapi::api::rbac::v1::{RoleBinding, RoleRef, Subject};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::Condition;
use kube::api::{Api, DeleteParams, ListParams, ObjectMeta, Patch, PatchParams, PostParams};
use kube::{Client, Resource, ResourceExt};
use serde_json::json;

use super::objects::{self, GROUP_PREFIX};
use super::{ORGANIZATION_LABEL, Organization, OrganizationAgent, OrganizationAgentStatus, RefusedNamespace, Role};
use crate::conditions::{self, READY};
use crate::error::Result;
use crate::naming::organization_namespace;
use crate::resources::{self, FIELD_MANAGER, is_not_found};

/// On the namespace an organization's agents are in, and on what
/// Cirrus puts there: whose it is. Not the organization's own label,
/// which would make it one of the namespaces its people work in.
pub const AGENTS_LABEL: &str = "community-cloud.technology/organization-agents";

/// On each agent's ServiceAccount, as on a namespace's own agent's
/// (AGENT_LABEL in ui/meteorologist/src/lib/agents/tokens.ts).
pub const AGENT_LABEL: &str = "community-cloud.technology/agent";

/// The ConfigMap saying which organization the namespace is for and
/// which namespaces it has. Meteorologist reads it by this name.
pub const SCOPE_NAME: &str = "cirrus-organization";

/// The RoleBinding in each of the organization's namespaces, and the
/// one beside the agents that lets each read its own status. Not named
/// for a role, as its people's are: there's only ever the one.
pub const BINDING_NAME: &str = "cirrus-organization-agents";

/// The RoleBinding that lets the organization's owners in beside its
/// agents.
pub const OWNERS_BINDING: &str = "cirrus-organization-owners";

/// What an agent may do in each namespace: what a namespace's own agent
/// is bound to (AGENT_ROLE in ui/meteorologist/src/lib/agents/tokens.ts).
/// Cirrus is allowed to bind it by name
/// (k8s/operators/cirrus/Cirrus.rbac.yaml).
pub const AGENT_ROLE: &str = "cirrus-webapplications-edit";

/// What lets an agent read OrganizationAgents where it lives, and
/// nothing else, in the same file.
pub const SCOPE_ROLE: &str = "cirrus-organization-agent";

/// What an organization's owners may do beside its agents, in the same
/// file. Cirrus is allowed to bind it by name.
pub const OWNER_ROLE: &str = "cirrus-organization-owner";

/// Who looks after an organization's agents. Its admins aren't told
/// apart from its members anywhere else yet (objects.rs, ROLES), so
/// for now it's the owners alone.
pub const MANAGERS: [Role; 1] = [Role::Owner];

// The keys of the ConfigMap
pub const ORGANIZATION_KEY: &str = "organization";
pub const TITLE_KEY: &str = "title";
pub const NAMESPACES_KEY: &str = "namespaces";

const RBAC: &str = "rbac.authorization.k8s.io";

/// Whether a name can be an agent's: its ServiceAccount's too. Every
/// namespace has a ServiceAccount called default, which isn't Cirrus's
/// to hand out.
pub fn is_name(name: &str) -> bool {
    super::is_label(name) && name != "default"
}

/// Whether a namespace is one Cirrus made for an organization's agents.
pub fn is_agents_namespace(labels: Option<&BTreeMap<String, String>>) -> bool {
    labels.is_some_and(|labels| labels.contains_key(AGENTS_LABEL))
}

fn labels(organization: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
        (AGENTS_LABEL.to_string(), organization.to_string()),
    ])
}

/// The metadata of something in the agents' namespace.
fn at_home(organization: &str, name: &str) -> ObjectMeta {
    ObjectMeta {
        name: Some(name.to_string()),
        namespace: Some(organization_namespace(organization)),
        labels: Some(labels(organization)),
        ..Default::default()
    }
}

/// The namespace an organization's agents are in: owned by the
/// Organization, so it goes when that does, and held to Pod Security's
/// tightest, since nothing is meant to run there.
pub fn namespace(organization: &Organization) -> Namespace {
    let name = organization.name_any();
    let mut labels = labels(&name);
    labels.insert(
        "pod-security.kubernetes.io/enforce".to_string(),
        "restricted".to_string(),
    );
    Namespace {
        metadata: ObjectMeta {
            name: Some(organization_namespace(&name)),
            labels: Some(labels),
            owner_references: organization.controller_owner_ref(&()).map(|owner| vec![owner]),
            ..Default::default()
        },
        ..Default::default()
    }
}

/// An agent's ServiceAccount: owned by the agent, so it never outlasts
/// it. Its token is for the API, never for a pod to mount.
pub fn service_account(organization: &str, agent: &OrganizationAgent) -> ServiceAccount {
    let mut metadata = at_home(organization, &agent.name_any());
    metadata
        .labels
        .get_or_insert_default()
        .insert(AGENT_LABEL.to_string(), "true".to_string());
    metadata.owner_references = agent.controller_owner_ref(&()).map(|owner| vec![owner]);
    ServiceAccount {
        metadata,
        automount_service_account_token: Some(false),
        ..Default::default()
    }
}

/// Which organization the agents' namespace is for, and the namespaces
/// an agent can be given, as a JSON list.
pub fn scope(organization: &Organization, open: &[&str]) -> ConfigMap {
    let name = organization.name_any();
    let mut open: Vec<&str> = open.to_vec();
    open.sort_unstable();
    let mut data = BTreeMap::from([
        (ORGANIZATION_KEY.to_string(), name.clone()),
        (
            NAMESPACES_KEY.to_string(),
            serde_json::to_string(&open).unwrap_or_else(|_| "[]".to_string()),
        ),
    ]);
    if let Some(title) = organization.spec.title.as_deref().map(str::trim)
        && !title.is_empty()
    {
        data.insert(TITLE_KEY.to_string(), title.to_string());
    }
    ConfigMap {
        metadata: at_home(&name, SCOPE_NAME),
        data: Some(data),
        ..Default::default()
    }
}

fn cluster_role(name: &str) -> RoleRef {
    RoleRef {
        api_group: RBAC.to_string(),
        kind: "ClusterRole".to_string(),
        name: name.to_string(),
    }
}

/// Agents' ServiceAccounts, as a RoleBinding names them: always the
/// ones in the organization's own agents' namespace, whatever else has
/// the name elsewhere.
fn subjects(organization: &str, agents: &[&str]) -> Vec<Subject> {
    let home = organization_namespace(organization);
    agents
        .iter()
        .map(|agent| Subject {
            kind: "ServiceAccount".to_string(),
            name: agent.to_string(),
            namespace: Some(home.clone()),
            ..Default::default()
        })
        .collect()
}

/// What lets the organization's owners look after its agents, in the
/// agents' namespace alone.
pub fn owners_binding(organization: &str) -> RoleBinding {
    RoleBinding {
        metadata: at_home(organization, OWNERS_BINDING),
        role_ref: cluster_role(OWNER_ROLE),
        subjects: Some(
            MANAGERS
                .iter()
                .map(|role| Subject {
                    api_group: Some(RBAC.to_string()),
                    kind: "Group".to_string(),
                    name: format!("{GROUP_PREFIX}{}", objects::group(organization, *role)),
                    ..Default::default()
                })
                .collect(),
        ),
    }
}

/// What lets the agents read their own status, where they live.
pub fn scope_binding(organization: &str, agents: &[&str]) -> RoleBinding {
    RoleBinding {
        metadata: at_home(organization, BINDING_NAME),
        role_ref: cluster_role(SCOPE_ROLE),
        subjects: Some(subjects(organization, agents)),
    }
}

/// What lets agents manage the applications in one of the
/// organization's namespaces. Labelled and owned as its people's
/// bindings there are, so whatever ends their access ends this.
pub fn access_binding(organization: &Organization, namespace: &str, agents: &[&str]) -> RoleBinding {
    let name = organization.name_any();
    RoleBinding {
        metadata: ObjectMeta {
            name: Some(BINDING_NAME.to_string()),
            namespace: Some(namespace.to_string()),
            labels: Some(BTreeMap::from([
                ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
                (ORGANIZATION_LABEL.to_string(), name.clone()),
            ])),
            owner_references: organization.controller_owner_ref(&()).map(|owner| vec![owner]),
            ..Default::default()
        },
        role_ref: cluster_role(AGENT_ROLE),
        subjects: Some(subjects(&name, agents)),
    }
}

/// Where an agent works, of the namespaces its organization's people
/// are let in to, and what it lists that it's refused.
///
/// Whatever it lists, it only ever gets a namespace that's among
/// `open`: one of another organization's, the cluster's own, or one the
/// organization has since given up, is refused and never bound.
pub fn placed(agent: &OrganizationAgent, open: &[&str]) -> (Vec<String>, Vec<RefusedNamespace>) {
    let mut listed: Vec<&str> = agent.spec.namespaces.iter().map(String::as_str).collect();
    listed.sort_unstable();
    listed.dedup();
    let mut all: Vec<&str> = open.to_vec();
    all.sort_unstable();
    if listed.is_empty() {
        return (all.into_iter().map(String::from).collect(), Vec::new());
    }
    let (given, refused): (Vec<&str>, Vec<&str>) = listed.into_iter().partition(|each| all.contains(each));
    (
        given.into_iter().map(String::from).collect(),
        refused
            .into_iter()
            .map(|name| RefusedNamespace {
                name: name.to_string(),
                message: "it isn't one of the organization's namespaces that its people are let in to".to_string(),
            })
            .collect(),
    )
}

/// The agents let in to a namespace, by name.
pub fn working_in<'a>(placements: &'a [(String, Vec<String>)], namespace: &str) -> Vec<&'a str> {
    placements
        .iter()
        .filter(|(_, namespaces)| namespaces.iter().any(|each| each == namespace))
        .map(|(agent, _)| agent.as_str())
        .collect()
}

/// Of the ServiceAccounts in the agents' namespace, the ones with no
/// agent any more, which are deleted. Only ever Cirrus's own: the
/// namespace's default ServiceAccount is Kubernetes's.
pub fn stale<'a>(found: &'a [ServiceAccount], agents: &[&str]) -> Vec<&'a str> {
    found
        .iter()
        .filter(|account| account.labels().contains_key(AGENTS_LABEL))
        .filter_map(|account| account.metadata.name.as_deref())
        .filter(|name| !agents.contains(name))
        .collect()
}

/// An agent's status: where it works, what it's refused, and whether
/// that's all it asked for.
pub fn status(
    organization: &str,
    agent: &OrganizationAgent,
    made: bool,
    namespaces: Vec<String>,
    refused: Vec<RefusedNamespace>,
) -> OrganizationAgentStatus {
    let name = agent.name_any();
    let generation = agent.metadata.generation;
    let mut conditions: Vec<Condition> = agent
        .status
        .as_ref()
        .map(|status| status.conditions.clone())
        .unwrap_or_default();
    let (ok, reason, message) = if !is_name(&name) {
        (
            false,
            "InvalidName",
            format!(
                "\"{name}\" can't be an agent's name, which is lower-case letters, digits and hyphens, 63 at most, and not \"default\""
            ),
        )
    } else if !made {
        (
            false,
            "Waiting",
            "its ServiceAccount is made once its organization can be read".to_string(),
        )
    } else if !refused.is_empty() {
        let names: Vec<&str> = refused.iter().map(|each| each.name.as_str()).collect();
        (
            false,
            "NamespacesRefused",
            format!(
                "not let in to {}: only the organization's own namespaces can be given",
                names.join(", ")
            ),
        )
    } else {
        (true, "Done", String::new())
    };
    conditions::set(&mut conditions, READY, ok, reason, message, generation);
    OrganizationAgentStatus {
        observed_generation: generation,
        conditions,
        organization: Some(organization.to_string()),
        service_account: made.then_some(name),
        namespaces,
        refused,
    }
}

/// What became of an organization's agents' namespace.
pub enum Agents {
    /// It has none, and nothing to make one from yet
    Unused,
    /// It's there, by this name, with every agent in it settled
    Ready(String),
    /// A condition's reason and message
    Problem(&'static str, String),
}

async fn delete<K>(api: &Api<K>, name: &str) -> Result<()>
where
    K: Clone + serde::de::DeserializeOwned + std::fmt::Debug,
{
    match api.delete(name, &DeleteParams::default()).await {
        Ok(_) => Ok(()),
        Err(error) if is_not_found(&error) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// Put a RoleBinding in place, or take it away when nobody is left to
/// be bound: one with no subjects reads as access that isn't there.
async fn bind(client: &Client, binding: RoleBinding) -> Result<()> {
    let api = Api::<RoleBinding>::namespaced(client.clone(), &binding.namespace().unwrap_or_default());
    if binding.subjects.as_ref().is_none_or(Vec::is_empty) {
        delete(&api, &binding.name_any()).await
    } else {
        resources::apply(&api, &binding.name_any(), &binding).await.map(|_| ())
    }
}

/// Write an agent's status, when it isn't what's there already.
async fn write_status(
    api: &Api<OrganizationAgent>,
    agent: &OrganizationAgent,
    status: &OrganizationAgentStatus,
) -> Result<()> {
    if agent.status.as_ref() == Some(status) {
        return Ok(());
    }
    api.patch_status(
        &agent.name_any(),
        &PatchParams::apply(FIELD_MANAGER).force(),
        &Patch::Apply(json!({
            "apiVersion": OrganizationAgent::api_version(&()),
            "kind": OrganizationAgent::kind(&()),
            "metadata": { "name": agent.name_any() },
            "status": status,
        })),
    )
    .await?;
    Ok(())
}

/// Make an organization's agents' namespace, and its agents what the
/// OrganizationAgents there say, in the namespaces its people are let
/// in to.
///
/// `make` is whether anything new may be made: false while the
/// organization's spec can't be read, when agents are still taken out
/// of namespaces and away, and the ones that remain keep what they had
/// in the namespaces still open.
pub async fn settle(client: &Client, organization: &Organization, open: &[&str], make: bool) -> Result<Agents> {
    let name = organization.name_any();
    let home = organization_namespace(&name);
    let namespaces = Api::<Namespace>::all(client.clone());

    let existing = match namespaces.get_opt(&home).await? {
        Some(found) => found,
        None if make => match namespaces
            .create(&PostParams::default(), &namespace(organization))
            .await
        {
            Ok(made) => {
                tracing::info!(organization = %name, namespace = %home, "made a namespace for agents");
                made
            }
            // Someone else made it in between, and it may be theirs
            Err(kube::Error::Api(response)) if response.code == 409 => namespaces.get(&home).await?,
            Err(error) => return Err(error.into()),
        },
        None => return Ok(Agents::Unused),
    };
    // Never taken over: a namespace of that name made by someone else
    // may have people in it already, who could write agents there
    if existing.labels().get(AGENTS_LABEL) != Some(&name) {
        return Ok(Agents::Problem(
            "NamespaceTaken",
            format!("the namespace {home} is there already and isn't one Cirrus made for this organization's agents"),
        ));
    }
    if existing.metadata.deletion_timestamp.is_some() {
        return Ok(Agents::Problem(
            "NamespaceTerminating",
            format!("the namespace {home} is being deleted"),
        ));
    }

    let api = Api::<OrganizationAgent>::namespaced(client.clone(), &home);
    let agents: Vec<OrganizationAgent> = api
        .list(&ListParams::default())
        .await?
        .items
        .into_iter()
        .filter(|agent| agent.metadata.deletion_timestamp.is_none())
        .collect();
    let valid: Vec<&str> = agents
        .iter()
        .filter_map(|agent| agent.metadata.name.as_deref())
        .filter(|name| is_name(name))
        .collect();

    let accounts = Api::<ServiceAccount>::namespaced(client.clone(), &home);
    let found = accounts.list(&ListParams::default()).await?.items;
    for gone in stale(&found, &valid) {
        tracing::info!(organization = %name, agent = %gone, "removing an organization's agent");
        delete(&accounts, gone).await?;
    }

    // Each agent that has a ServiceAccount, and where it works
    let mut placements: Vec<(String, Vec<String>)> = Vec::new();
    let mut statuses = Vec::new();
    for agent in &agents {
        let own = agent.name_any();
        let there = found.iter().any(|account| account.name_any() == own);
        let made = is_name(&own) && (make || there);
        if made && make {
            resources::apply(&accounts, &own, &service_account(&name, agent)).await?;
        }
        let (given, refused) = if made {
            placed(agent, open)
        } else {
            (Vec::new(), Vec::new())
        };
        if made {
            placements.push((own, given.clone()));
        }
        statuses.push((agent, status(&name, agent, made, given, refused)));
    }

    resources::apply(
        &Api::<ConfigMap>::namespaced(client.clone(), &home),
        SCOPE_NAME,
        &scope(organization, open),
    )
    .await?;
    if make {
        bind(client, owners_binding(&name)).await?;
    }
    let everyone: Vec<&str> = placements.iter().map(|(agent, _)| agent.as_str()).collect();
    bind(client, scope_binding(&name, &everyone)).await?;
    for namespace in open {
        bind(
            client,
            access_binding(organization, namespace, &working_in(&placements, namespace)),
        )
        .await?;
    }
    // Last, so an agent is never said to work where it isn't yet bound
    for (agent, status) in statuses {
        write_status(&api, agent, &status).await?;
    }

    Ok(Agents::Ready(home))
}

/// End every agent of an organization that's being deleted, at once:
/// the namespace goes with the Organization, but only when that's
/// gone, which may wait on Authentik.
pub async fn remove(client: &Client, organization: &str) -> Result<()> {
    let home = organization_namespace(organization);
    let owned = Api::<Namespace>::all(client.clone())
        .get_opt(&home)
        .await?
        .is_some_and(|found| found.labels().get(AGENTS_LABEL).map(String::as_str) == Some(organization));
    if !owned {
        return Ok(());
    }
    let accounts = Api::<ServiceAccount>::namespaced(client.clone(), &home);
    let found = accounts.list(&ListParams::default()).await?.items;
    for gone in stale(&found, &[]) {
        delete(&accounts, gone).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::organizations::{OrganizationAgentSpec, OrganizationSpec};

    fn organization() -> Organization {
        let mut made = Organization::new(
            "acme",
            OrganizationSpec {
                title: Some("Acme Ltd".into()),
                ..Default::default()
            },
        );
        made.metadata.uid = Some("org-uid".into());
        made
    }

    fn agent(name: &str, namespaces: &[&str]) -> OrganizationAgent {
        let mut made = OrganizationAgent::new(
            name,
            OrganizationAgentSpec {
                namespaces: namespaces.iter().map(|each| each.to_string()).collect(),
            },
        );
        made.metadata.namespace = Some("cirrus-org-acme".into());
        made.metadata.uid = Some(format!("{name}-uid"));
        made
    }

    fn names(binding: &RoleBinding) -> Vec<(String, String, String)> {
        binding
            .subjects
            .iter()
            .flatten()
            .map(|subject| {
                (
                    subject.kind.clone(),
                    subject.namespace.clone().unwrap_or_default(),
                    subject.name.clone(),
                )
            })
            .collect()
    }

    #[test]
    fn its_namespace_is_cirruss_own_and_goes_with_the_organization() {
        let made = namespace(&organization());
        assert_eq!(made.metadata.name.as_deref(), Some("cirrus-org-acme"));
        let labels = made.metadata.labels.clone().unwrap();
        assert_eq!(labels[AGENTS_LABEL], "acme");
        // Or it would be one of the namespaces its people are let in to
        assert!(!labels.contains_key(ORGANIZATION_LABEL));
        assert!(is_agents_namespace(Some(&labels)));
        let owner = &made.metadata.owner_references.unwrap()[0];
        assert_eq!((owner.kind.as_str(), owner.uid.as_str()), ("Organization", "org-uid"));
    }

    #[test]
    fn an_organization_can_never_ask_for_an_agents_namespace() {
        let settings = crate::settings::Settings::default();
        assert!(super::super::is_reserved(&organization_namespace("acme"), &settings));
    }

    #[test]
    fn only_its_owners_are_let_in_beside_its_agents() {
        let binding = owners_binding("acme");
        assert_eq!(binding.metadata.namespace.as_deref(), Some("cirrus-org-acme"));
        assert_eq!(binding.role_ref.name, "cirrus-organization-owner");
        assert_eq!(
            names(&binding),
            [(
                "Group".to_string(),
                String::new(),
                "authentik:k8s-org-acme-owner".to_string()
            )]
        );
    }

    #[test]
    fn an_agent_is_a_service_account_that_goes_with_it() {
        let made = service_account("acme", &agent("claude", &[]));
        assert_eq!(made.metadata.namespace.as_deref(), Some("cirrus-org-acme"));
        assert_eq!(made.metadata.name.as_deref(), Some("claude"));
        let labels = made.metadata.labels.unwrap();
        assert_eq!(labels[AGENT_LABEL], "true");
        assert_eq!(labels[AGENTS_LABEL], "acme");
        assert_eq!(made.automount_service_account_token, Some(false));
        let owner = &made.metadata.owner_references.unwrap()[0];
        assert_eq!(
            (owner.kind.as_str(), owner.uid.as_str()),
            ("OrganizationAgent", "claude-uid")
        );
    }

    #[test]
    fn the_default_service_account_is_never_an_agent() {
        assert!(is_name("claude") && is_name("deploy-bot"));
        for name in ["default", "Claude", "a.b", ""] {
            assert!(!is_name(name), "{name}");
        }
        let refused = status("acme", &agent("default", &[]), false, Vec::new(), Vec::new());
        assert_eq!(refused.conditions[0].reason, "InvalidName");
        assert_eq!(refused.service_account, None);
        assert!(refused.namespaces.is_empty());
    }

    #[test]
    fn an_agent_that_lists_none_works_in_every_namespace_the_organization_has() {
        let (given, refused) = placed(&agent("claude", &[]), &["acme-staging", "acme"]);
        assert_eq!(given, ["acme", "acme-staging"]);
        assert!(refused.is_empty());
        // And follows it as it changes
        assert_eq!(placed(&agent("claude", &[]), &["acme"]).0, ["acme"]);
        assert!(placed(&agent("claude", &[]), &[]).0.is_empty());
    }

    #[test]
    fn an_agent_that_lists_some_works_in_those_and_never_outside_the_organization() {
        let open = ["acme", "acme-staging", "acme-tools"];
        let (given, refused) = placed(&agent("claude", &["acme-staging", "acme", "acme"]), &open);
        assert_eq!(given, ["acme", "acme-staging"]);
        assert!(refused.is_empty());

        // Another organization's, the cluster's own, and one that isn't
        // there: none is ever among what it's given
        let (given, refused) = placed(
            &agent("claude", &["acme", "globex", "kube-system", "cirrus-org-acme"]),
            &open,
        );
        assert_eq!(given, ["acme"]);
        let refused: Vec<&str> = refused.iter().map(|each| each.name.as_str()).collect();
        assert_eq!(refused, ["cirrus-org-acme", "globex", "kube-system"]);

        // Listing only what it can't have gives it nothing, not everything
        let (given, refused) = placed(&agent("claude", &["globex"]), &open);
        assert!(given.is_empty());
        assert_eq!(refused.len(), 1);
    }

    #[test]
    fn a_namespace_that_leaves_the_organization_is_lost_whatever_an_agent_lists() {
        let listed = agent("claude", &["acme", "acme-staging"]);
        let (given, refused) = placed(&listed, &["acme"]);
        assert_eq!(given, ["acme"]);
        assert_eq!(refused[0].name, "acme-staging");
    }

    #[test]
    fn each_namespace_binds_the_agents_that_work_there_to_the_applications_role() {
        let placements = vec![
            (
                "claude".to_string(),
                vec!["acme".to_string(), "acme-staging".to_string()],
            ),
            ("staging-bot".to_string(), vec!["acme-staging".to_string()]),
        ];
        assert_eq!(working_in(&placements, "acme"), ["claude"]);
        assert_eq!(working_in(&placements, "acme-staging"), ["claude", "staging-bot"]);
        assert!(working_in(&placements, "globex").is_empty());

        let binding = access_binding(
            &organization(),
            "acme-staging",
            &working_in(&placements, "acme-staging"),
        );
        assert_eq!(binding.metadata.namespace.as_deref(), Some("acme-staging"));
        assert_eq!(binding.metadata.name.as_deref(), Some(BINDING_NAME));
        assert_eq!(
            (binding.role_ref.kind.as_str(), binding.role_ref.name.as_str()),
            ("ClusterRole", "cirrus-webapplications-edit")
        );
        // Only ever the ServiceAccounts beside the agents: one of the
        // same name in a namespace someone works in is someone else's
        assert_eq!(
            names(&binding),
            [
                (
                    "ServiceAccount".to_string(),
                    "cirrus-org-acme".to_string(),
                    "claude".to_string()
                ),
                (
                    "ServiceAccount".to_string(),
                    "cirrus-org-acme".to_string(),
                    "staging-bot".to_string()
                ),
            ]
        );
    }

    #[test]
    fn a_namespaces_binding_goes_the_way_its_peoples_do() {
        // revoke_access finds what to take out of a namespace that's
        // left the list by these labels, and deleting the Organization
        // by the owner
        let binding = access_binding(&organization(), "acme", &["claude"]);
        let labels = binding.metadata.labels.unwrap();
        assert_eq!(labels["app.kubernetes.io/managed-by"], "cirrus");
        assert_eq!(labels[ORGANIZATION_LABEL], "acme");
        assert_eq!(binding.metadata.owner_references.unwrap()[0].kind, "Organization");
    }

    #[test]
    fn what_stays_in_the_agents_namespace_is_not_swept_out_of_it() {
        // The sweep takes every binding labelled as the organization's
        // out of a namespace that isn't on its list, which the agents'
        // own never is
        for labels in [
            scope_binding("acme", &["claude"]).metadata.labels,
            owners_binding("acme").metadata.labels,
            scope(&organization(), &["acme"]).metadata.labels,
        ] {
            let labels = labels.unwrap();
            assert!(!labels.contains_key(ORGANIZATION_LABEL));
            assert_eq!(labels[AGENTS_LABEL], "acme");
        }
    }

    #[test]
    fn agents_may_read_their_status_and_that_is_all_they_have_at_home() {
        let binding = scope_binding("acme", &["claude"]);
        assert_eq!(binding.metadata.namespace.as_deref(), Some("cirrus-org-acme"));
        assert_eq!(binding.role_ref.name, SCOPE_ROLE);
        assert_eq!(names(&binding)[0].2, "claude");
    }

    #[test]
    fn the_scope_names_the_organization_and_its_namespaces_in_order() {
        let data = scope(&organization(), &["acme-staging", "acme"]).data.unwrap();
        assert_eq!(data[ORGANIZATION_KEY], "acme");
        assert_eq!(data[TITLE_KEY], "Acme Ltd");
        assert_eq!(data[NAMESPACES_KEY], r#"["acme","acme-staging"]"#);
        // A namespace that leaves the list leaves this too
        let fewer = scope(&organization(), &["acme"]).data.unwrap();
        assert_eq!(fewer[NAMESPACES_KEY], r#"["acme"]"#);
        assert_eq!(scope(&organization(), &[]).data.unwrap()[NAMESPACES_KEY], "[]");
    }

    #[test]
    fn an_agent_that_is_gone_loses_its_service_account_and_the_default_one_stays() {
        let mut default = ServiceAccount::default();
        default.metadata.name = Some("default".into());
        let found = vec![
            service_account("acme", &agent("claude", &[])),
            service_account("acme", &agent("zed", &[])),
            default,
        ];
        assert_eq!(stale(&found, &["claude"]), ["zed"]);
        assert!(stale(&found, &["claude", "zed"]).is_empty());
        // Every one, when the organization is deleted
        assert_eq!(stale(&found, &[]), ["claude", "zed"]);
    }

    #[test]
    fn a_status_says_where_it_works_and_what_it_was_refused() {
        let listed = agent("claude", &["acme", "globex"]);
        let (given, refused) = placed(&listed, &["acme", "acme-staging"]);
        let made = status("acme", &listed, true, given, refused);
        assert_eq!(made.organization.as_deref(), Some("acme"));
        assert_eq!(made.service_account.as_deref(), Some("claude"));
        assert_eq!(made.namespaces, ["acme"]);
        assert_eq!(made.refused[0].name, "globex");
        let ready = &made.conditions[0];
        assert_eq!(
            (ready.status.as_str(), ready.reason.as_str()),
            ("False", "NamespacesRefused")
        );
        assert!(ready.message.contains("globex"));

        let fine = status("acme", &agent("claude", &[]), true, vec!["acme".into()], Vec::new());
        assert_eq!(fine.conditions[0].status, "True");
    }
}
