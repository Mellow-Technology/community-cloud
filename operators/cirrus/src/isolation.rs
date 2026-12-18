//! @file
//! The CiliumNetworkPolicy that closes a namespace to the rest of the
//! cluster (CC-50).
//!
//! A namespace is a tenant, but nothing on the network said so: any pod
//! could connect to any other, so a namespace's Postgres, its internal
//! tools and every application that hadn't offered itself were one
//! guessed address away from everyone else's code. An offering's policy
//! (offerings/policy.rs) only ever covered the pods behind it.
//!
//! So each namespace gets one policy, `cirrus-namespace`, selecting
//! its pods, that lets in only:
//!
//! - the namespace's own pods, on any port: a namespace is one tenant;
//! - the Gateway (Cilium's `ingress` identity), so a routed application
//!   stays reachable from outside. A route can only name a Service in
//!   its own namespace, so this opens nothing between tenants;
//! - the nodes: the pod's own (`host`), for the kubelet's probes, and
//!   the others (`remote-node`, `kube-apiserver`), which is how the API
//!   server arrives when it calls a namespace's admission webhook or
//!   proxies to a pod. From another node that traffic carries the
//!   node's identity and not the API server's (seen with Cilium 1.20 in
//!   tunnel mode: it leaves from the node's Cilium address, which only
//!   `remote-node` covers), so naming the API server alone lets it in
//!   on one node and not the next. Whoever is root on a node reaches
//!   its pods whatever a policy says, so this gives nothing away;
//! - the namespaces that look after workloads everywhere, where nobody
//!   but the cluster's administrators has a role: Prometheus and the
//!   platform's operators, CloudNativePG's operator, RabbitMQ's, and
//!   Tailscale's proxies, which carry a Service someone asked to have
//!   on the tailnet (`Settings::trusted_namespaces`), and any
//!   namespace labelled as trusted.
//!
//! Policies add up, and that cuts both ways. Anything opened on
//! purpose stays open: an offering's `shareWith` still lets those
//! namespaces in on its port. But a policy that's tighter than this one
//! is loosened by it, for the same reason: pods meant to be reached by
//! one neighbour alone (an offering's backends, an agent behind its
//! sign in) would be let in to by their whole namespace again. So pods
//! labelled `network.community-cloud.technology/policy: own` are left
//! out of this policy, to be closed by their own. The label on a pod
//! with no policy of its own leaves it open to the cluster, which is
//! its namespace's own to decide: only someone with a role in the
//! namespace can label its pods.
//!
//! Only ingress is limited. What a namespace's pods reach out to is
//! left alone, apart from what the destination itself refuses.
//!
//! Which namespaces are closed is said with a label, on the namespace:
//! `network.community-cloud.technology/isolation`, "on" or "off".
//! Meteorologist puts "on" on each namespace it makes, and the
//! installer on cc-office. One without the label is left as it is,
//! unless the cluster is set to close every namespace
//! (`Settings::namespace_policies`).
//!
//! It's a label rather than every namespace because Cirrus can't know
//! what a namespace is for. Software installed beside the platform
//! often takes a namespace of its own, and is reached from everywhere:
//! closing a storage system's namespace on sight would take its
//! clients' storage away. So what's closed is what someone said is a
//! tenant's, and the installer's doctor lists the namespaces nobody has
//! said anything about. Only someone who can change the Namespace
//! itself can set either label, which nobody with a role inside one
//! can.
//!
//! The cluster's own namespaces are never closed this way, whatever the
//! setting: Kubernetes's, the ones labelled
//! `community-cloud.technology/platform: "true"`, which the installer
//! puts on each namespace it installs the platform into, and wherever
//! the settings say the Gateway, Prometheus, SeaweedFS and ExternalDNS
//! are. What reaches them differs for each — admission webhooks, S3 and
//! models for everyone — and the ones that need closing have policies
//! of their own from the installer (k8s/networking/policies). A
//! builder's namespace has its own too (forge/builder.rs).
//!
//! Other software that has to reach into closed namespaces, as an
//! operator does the workloads it runs, is let in by a label on its
//! own namespace: `network.community-cloud.technology/trusted: "true"`.
//!
//! What this doesn't cover is traffic that arrives from outside the
//! cluster without the Gateway. A Service of type LoadBalancer or
//! NodePort in a closed namespace is reached as `world` and is refused,
//! unless a node forwards it as its own: such a namespace needs a
//! policy of its own for that port, or the label.

use std::collections::BTreeMap;
use std::time::Duration;

use kube::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::Error;
use crate::offerings::policy::{CILIUM_NETWORK_POLICY, enforced};
use crate::resources;
use crate::settings::{NamespacePolicies, Settings};

/// The policy's name, the same in every namespace.
pub const POLICY: &str = "cirrus-namespace";

/// The label that says whether a namespace is closed to the others.
pub const ISOLATION_LABEL: &str = "network.community-cloud.technology/isolation";
pub const ISOLATION_ON: &str = "on";
pub const ISOLATION_OFF: &str = "off";

/// The label on the cluster's own namespaces, from the installer.
pub const PLATFORM_LABEL: &str = "community-cloud.technology/platform";

/// The label on a namespace whose pods are let in to every closed one.
pub const TRUSTED_LABEL: &str = "network.community-cloud.technology/trusted";

// Cilium answers a policy a moment after it's written, in its status.
// Waiting that moment says how it went the first time, where reporting
// straight away would call every namespace just closed a failure.
const ANSWER_POLLS: usize = 6;
const ANSWER_INTERVAL: Duration = Duration::from_millis(500);

// How Cilium names a label of a pod's namespace, on the pod
const NAMESPACE_LABELS: &str = "k8s:io.cilium.k8s.namespace.labels.";

/// The label a pod is left out of its namespace's policy with, for one
/// that has a tighter policy of its own.
pub const OWN_POLICY_LABEL: &str = "network.community-cloud.technology/policy";
pub const OWN_POLICY: &str = "own";

// The label Cilium gives every endpoint for its namespace
const NAMESPACE_LABEL: &str = "k8s:io.kubernetes.pod.namespace";

/// Whether a namespace is closed to the others, as its capabilities
/// say it. The state comes first: the installer's doctor looks for
/// `"isolation":{"state":"failed"` in what's written, with the white
/// space taken out (installer/src/cli/commands/Cilium.ts).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Isolation {
    pub state: IsolationState,
    /// Why it's open, or what's in the way of closing it
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum IsolationState {
    /// The policy is there and Cilium has taken it
    Closed,
    /// Left open on purpose, or there's no Cilium to close it with
    Open,
    /// Meant to be closed, and isn't yet, or meant to be open and its
    /// policy couldn't be taken away
    Failed,
}

impl Isolation {
    fn new(state: IsolationState, reason: Option<String>) -> Self {
        Self { state, reason }
    }
}

/// Whether a namespace is one of the cluster's own.
pub fn is_platform(name: &str, labels: &BTreeMap<String, String>, settings: &Settings) -> bool {
    crate::capabilities::controller::is_system(name)
        || labels.get(PLATFORM_LABEL).map(String::as_str) == Some("true")
        || settings.platform_namespaces().iter().any(|platform| platform == name)
}

/// Why a namespace is left open, or nothing when it's to be closed.
pub fn left_open(name: &str, labels: &BTreeMap<String, String>, settings: &Settings) -> Option<String> {
    if settings.namespace_policies == NamespacePolicies::Off {
        return Some(
            "Namespaces aren't closed to each other on this cluster (CIRRUS_NAMESPACE_POLICIES is false).".to_string(),
        );
    }
    if is_platform(name, labels, settings) {
        return Some(
            "It's one of the cluster's own namespaces, which have policies of their own where they need them."
                .to_string(),
        );
    }
    match labels.get(ISOLATION_LABEL).map(String::as_str) {
        Some(ISOLATION_ON) => None,
        Some(ISOLATION_OFF) => Some(format!(
            "The namespace is labelled {ISOLATION_LABEL}=\"{ISOLATION_OFF}\", so any pod in the cluster can reach it."
        )),
        _ if settings.namespace_policies == NamespacePolicies::All => None,
        _ => Some(format!(
            "The namespace isn't labelled {ISOLATION_LABEL}=\"{ISOLATION_ON}\", so any pod in the cluster can reach it."
        )),
    }
}

fn in_namespace(namespace: &str) -> Value {
    json!({ "matchLabels": { NAMESPACE_LABEL: namespace } })
}

/// The policy for a namespace, as the object to apply.
pub fn policy(namespace: &str, trusted: &[String]) -> Value {
    let mut trusted: Vec<&str> = trusted
        .iter()
        .map(|other| other.trim())
        .filter(|other| !other.is_empty() && *other != namespace)
        .collect();
    trusted.sort_unstable();
    trusted.dedup();

    let mut ingress = vec![
        json!({ "fromEndpoints": [in_namespace(namespace)] }),
        json!({ "fromEntities": ["ingress", "host", "remote-node", "kube-apiserver"] }),
    ];
    // By name, and then whatever is labelled as trusted
    let mut from: Vec<Value> = trusted.iter().map(|other| in_namespace(other)).collect();
    from.push(json!({ "matchLabels": { format!("{NAMESPACE_LABELS}{TRUSTED_LABEL}"): "true" } }));
    ingress.push(json!({ "fromEndpoints": from }));

    json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": POLICY,
            "namespace": namespace,
            "labels": { "app.kubernetes.io/managed-by": "cirrus" },
        },
        "spec": {
            "description": format!(
                "Who may reach the pods in {namespace}: the namespace itself, the Gateway, the nodes and the API server, and the cluster's operators and monitoring. Written by Cirrus."
            ),
            "endpointSelector": {
                "matchExpressions": [{
                    "key": OWN_POLICY_LABEL,
                    "operator": "NotIn",
                    "values": [OWN_POLICY],
                }],
            },
            "ingress": ingress,
        },
    })
}

/// Whether a policy by our name is one Cirrus wrote, so one a person
/// made under the same name is never deleted.
fn ours(object: &kube::api::DynamicObject) -> bool {
    object
        .metadata
        .labels
        .as_ref()
        .and_then(|labels| labels.get("app.kubernetes.io/managed-by"))
        .map(String::as_str)
        == Some("cirrus")
}

/// What Cilium says of a policy just written: whether it has taken it,
/// or why it won't. Not yet, when it hasn't said within the wait, or
/// the policy can't be read to find out.
///
/// @param client
/// @param namespace
/// @param policy the policy's name
/// @param applied the policy as it came back from being written
/// @returns
pub async fn answer(
    client: &Client,
    namespace: &str,
    policy: &str,
    applied: kube::api::DynamicObject,
) -> Result<bool, String> {
    let mut taken = enforced(&applied.data["status"]);
    for _ in 0..ANSWER_POLLS {
        if taken != Ok(false) {
            break;
        }
        tokio::time::sleep(ANSWER_INTERVAL).await;
        if let Ok(Some(found)) = resources::get_dynamic(client, &CILIUM_NETWORK_POLICY, namespace, policy).await {
            taken = enforced(&found.data["status"]);
        }
    }
    taken
}

/// Close a namespace, or take the policy away from one that's to be
/// left open, and say which it is.
///
/// A cluster without Cilium has no such policy to write: the namespace
/// is reported open, and nothing fails.
///
/// @param client
/// @param settings
/// @param name
/// @param labels
/// @returns
pub async fn ensure(client: &Client, settings: &Settings, name: &str, labels: &BTreeMap<String, String>) -> Isolation {
    if let Some(reason) = left_open(name, labels, settings) {
        let removed = match resources::get_dynamic(client, &CILIUM_NETWORK_POLICY, name, POLICY).await {
            Ok(Some(found)) if ours(&found) => {
                resources::delete_dynamic(client, &CILIUM_NETWORK_POLICY, name, POLICY).await
            }
            // None of ours there, or no Cilium to have one
            Ok(_) => Ok(()),
            Err(error) => Err(error),
        };
        return match removed {
            Ok(()) => Isolation::new(IsolationState::Open, Some(reason)),
            Err(error) => {
                tracing::warn!(namespace = %name, %error, "couldn't take the namespace's network policy away");
                Isolation::new(
                    IsolationState::Failed,
                    Some(format!(
                        "It's meant to be open, but its policy couldn't be taken away: {error}"
                    )),
                )
            }
        };
    }

    let object = policy(name, &settings.trusted_namespaces);
    match resources::apply_dynamic(client, &CILIUM_NETWORK_POLICY, object).await {
        Ok(applied) => match answer(client, name, POLICY, applied).await {
            Ok(true) => Isolation::new(IsolationState::Closed, None),
            Ok(false) => Isolation::new(
                IsolationState::Failed,
                Some("Its policy is written, and Cilium hasn't taken it yet.".to_string()),
            ),
            Err(refused) => Isolation::new(IsolationState::Failed, Some(refused)),
        },
        // No Cilium: nothing to close it with, and nothing to fix here
        Err(Error::MissingService(missing)) => Isolation::new(IsolationState::Open, Some(missing)),
        Err(error) => {
            tracing::warn!(namespace = %name, %error, "couldn't write the namespace's network policy");
            Isolation::new(
                IsolationState::Failed,
                Some(format!("Its policy couldn't be written: {error}")),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn a_namespace_lets_in_itself_the_gateway_the_nodes_and_the_api_server() {
        let made = policy("shop", &[]);
        assert_eq!(made["kind"], "CiliumNetworkPolicy");
        assert_eq!(made["metadata"]["name"], POLICY);
        assert_eq!(made["metadata"]["namespace"], "shop");
        assert_eq!(made["metadata"]["labels"]["app.kubernetes.io/managed-by"], "cirrus");
        // Every pod in it but those with a policy of their own
        assert_eq!(
            made["spec"]["endpointSelector"],
            json!({ "matchExpressions": [{
                "key": "network.community-cloud.technology/policy",
                "operator": "NotIn",
                "values": ["own"],
            }] })
        );
        let ingress = made["spec"]["ingress"].as_array().unwrap();
        assert_eq!(ingress.len(), 3);
        assert_eq!(
            ingress[0]["fromEndpoints"],
            json!([{ "matchLabels": { "k8s:io.kubernetes.pod.namespace": "shop" } }])
        );
        assert_eq!(
            ingress[1]["fromEntities"],
            json!(["ingress", "host", "remote-node", "kube-apiserver"])
        );
        // Nothing about what its pods reach out to
        assert!(made["spec"].get("egress").is_none());
        // And no port anywhere: who, not what
        assert!(ingress.iter().all(|rule| rule.get("toPorts").is_none()));
    }

    #[test]
    fn the_trusted_namespaces_are_let_in_by_name_and_by_label_and_never_the_world() {
        let trusted = vec![
            "community-cloud".to_string(),
            " cnpg-system ".to_string(),
            "community-cloud".to_string(),
            String::new(),
            "shop".to_string(),
        ];
        let made = policy("shop", &trusted);
        let ingress = made["spec"]["ingress"].as_array().unwrap();
        assert_eq!(
            ingress[2]["fromEndpoints"],
            json!([
                { "matchLabels": { "k8s:io.kubernetes.pod.namespace": "cnpg-system" } },
                { "matchLabels": { "k8s:io.kubernetes.pod.namespace": "community-cloud" } },
                { "matchLabels": {
                    "k8s:io.cilium.k8s.namespace.labels.network.community-cloud.technology/trusted": "true",
                } },
            ])
        );
        // The label alone still lets its namespaces in
        let bare = policy("shop", &[]);
        assert_eq!(bare["spec"]["ingress"][2]["fromEndpoints"].as_array().unwrap().len(), 1);
        let text = made.to_string();
        for entity in ["world", "cluster", "all"] {
            assert!(!text.contains(&format!("\"{entity}\"")), "{entity} is let in");
        }
    }

    #[test]
    fn only_a_namespace_labelled_for_it_is_closed_by_default() {
        let settings = Settings::default();
        let on = labels(&[(ISOLATION_LABEL, "on")]);
        assert_eq!(left_open("shop", &on, &settings), None);
        assert_eq!(left_open("cc-office", &on, &settings), None);
        // Nobody has said what these are for, so they're left alone:
        // another system's namespace, or a tenant's made by hand
        let unsaid = left_open("rook-ceph", &labels(&[]), &settings).unwrap();
        assert!(unsaid.contains("isn't labelled"), "{unsaid}");
        assert!(left_open("default", &labels(&[]), &settings).is_some());
        // Only "on" closes one
        assert!(left_open("shop", &labels(&[(ISOLATION_LABEL, "true")]), &settings).is_some());
        assert!(left_open("shop", &labels(&[(ISOLATION_LABEL, "off")]), &settings).is_some());
    }

    #[test]
    fn a_cluster_set_to_close_them_all_closes_what_isn_t_its_own_or_labelled_open() {
        let settings = Settings {
            namespace_policies: NamespacePolicies::All,
            ..Settings::default()
        };
        assert_eq!(left_open("shop", &labels(&[]), &settings), None);
        assert_eq!(left_open("default", &labels(&[]), &settings), None);
        let off = labels(&[(ISOLATION_LABEL, "off")]);
        assert!(left_open("shop", &off, &settings).unwrap().contains(ISOLATION_LABEL));
        let platform = labels(&[(PLATFORM_LABEL, "true")]);
        assert!(left_open("rook-ceph", &platform, &settings).is_some());
    }

    #[test]
    fn the_cluster_s_own_namespaces_are_never_closed() {
        for settings in [
            Settings::default(),
            Settings {
                namespace_policies: NamespacePolicies::All,
                ..Settings::default()
            },
        ] {
            // Kubernetes's, by name; the settings' own; and the labelled.
            // Not even when labelled to be closed, which would take the
            // cluster's own services away from everyone
            let on = labels(&[(ISOLATION_LABEL, "on")]);
            for platform in ["kube-system", "community-cloud", "seaweedfs", "external-dns"] {
                assert!(left_open(platform, &on, &settings).is_some(), "{platform}");
            }
            let labelled = labels(&[(PLATFORM_LABEL, "true"), (ISOLATION_LABEL, "on")]);
            assert!(left_open("cert-manager", &labelled, &settings).is_some());
            // Only "true" makes one the platform's
            let wrong = labels(&[(PLATFORM_LABEL, "false"), (ISOLATION_LABEL, "on")]);
            assert_eq!(left_open("shop", &wrong, &settings), None);
        }
        let moved = Settings {
            prometheus_namespace: "monitoring".to_string(),
            seaweed_namespace: "objects".to_string(),
            ..Settings::default()
        };
        let on = labels(&[(ISOLATION_LABEL, "on")]);
        assert!(left_open("monitoring", &on, &moved).is_some());
        assert!(left_open("objects", &on, &moved).is_some());
    }

    #[test]
    fn the_cluster_s_setting_reads_as_off_labelled_or_all() {
        assert_eq!(NamespacePolicies::parse("false"), NamespacePolicies::Off);
        assert_eq!(NamespacePolicies::parse(" OFF "), NamespacePolicies::Off);
        assert_eq!(NamespacePolicies::parse("all"), NamespacePolicies::All);
        assert_eq!(NamespacePolicies::parse("labelled"), NamespacePolicies::Labelled);
        // Anything else is the careful one
        assert_eq!(NamespacePolicies::parse("true"), NamespacePolicies::Labelled);
        assert_eq!(NamespacePolicies::parse(""), NamespacePolicies::Labelled);
        let off = Settings {
            namespace_policies: NamespacePolicies::Off,
            ..Settings::default()
        };
        assert!(left_open("shop", &labels(&[(ISOLATION_LABEL, "on")]), &off).is_some());
    }

    #[test]
    fn the_state_is_written_first_where_the_doctor_looks_for_it() {
        // As the capabilities are written: the struct itself, pretty,
        // which the doctor reads with the white space taken out
        let failed = Isolation::new(IsolationState::Failed, Some("why".to_string()));
        let written: String = serde_json::to_string_pretty(&failed)
            .unwrap()
            .split_whitespace()
            .collect();
        assert_eq!(written, r#"{"state":"failed","reason":"why"}"#);
        let closed = Isolation::new(IsolationState::Closed, None);
        assert_eq!(serde_json::to_string(&closed).unwrap(), r#"{"state":"closed"}"#);
    }
}
