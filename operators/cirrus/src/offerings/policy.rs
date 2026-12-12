//! @file
//! The CiliumNetworkPolicy that makes an offering's `shareWith` a rule
//! of the network as well as of who's handed its address (CC-49).
//!
//! Without it, the address is all `shareWith` controls: any pod in the
//! cluster that knows `search.catalogue.svc.cluster.local` can call it,
//! whatever the offering says. With it, the pods behind the offering's
//! Service take connections only from:
//!
//! - their own namespace, on any port: a namespace is one tenant, and
//!   its applications already talk to each other freely;
//! - the namespaces in `shareWith`, on the offering's port alone;
//! - the Gateway (Cilium's `ingress` identity), on any port, so an
//!   application that's routed publicly stays reachable from outside
//!   once it offers itself: a route can only name a Service in its own
//!   namespace, so this doesn't widen anything;
//! - the node itself (`host`), for the kubelet's probes;
//! - the API server, for its proxy: `kubectl get
//!   --raw .../services/<name>:<port>/proxy/...`, `kubectl proxy` and
//!   tools built on them, which need RBAC's services/proxy or
//!   pods/proxy anyway. From the control plane's own node that's
//!   `host`. From any other it's the node the API server is on, which
//!   `kube-apiserver` only sometimes names: in tunnel mode the traffic
//!   leaves from the node's Cilium address, and that's `remote-node`
//!   alone (seen with Cilium 1.20). So the other nodes are let in
//!   with it; whoever is root on a node reaches its pods regardless.
//!   `kubectl port-forward` needs nothing: it connects inside the
//!   pod's own network namespace, which no policy sees;
//! - the cluster's Prometheus, on any port, for scraping.
//!
//! A namespace's builder (`cirrus-builder`, see forge/builder.rs) runs
//! whatever a repository's Dockerfile says, so it's left out of both
//! namespace rules. Its own egress policy should stop it too; denying
//! it at both ends means one policy being wrong isn't enough.
//!
//! An offering's `backends` get a policy each, on their pods, that lets
//! in only the offering's own pods (any port), the node and Prometheus:
//! not their namespace and not the Gateway. A router's workers, say,
//! can then be reached only through the router. Several offerings
//! naming the same backend each add their own pods, so it's reachable
//! from each of them and nothing else. Policies only ever select pods
//! in their own namespace, so an offering can't close anyone else's.
//! The API server's proxy reaches backends as it does offerings.
//!
//! In a namespace Cirrus has closed to the others (../isolation.rs),
//! the namespace's own policy lets the whole namespace and the Gateway
//! in to every pod it selects, backends included, since policies add
//! up. A backend that's to stay reachable only through its offering
//! there needs its pods labelled
//! `network.community-cloud.technology/policy: own`, which leaves them
//! out of the namespace's policy and to this one.
//!
//! Anything that selects a pod closes it to everything the policies
//! don't list, so this is all-or-nothing for those pods: every port,
//! not only the offering's. Policies add up, so several offerings of
//! the same pods let in what any of them does. Only ingress is
//! limited; what the pods reach out to is left alone.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::{Service, ServicePort};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::OwnerReference;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use serde_json::{Value, json};

use crate::forge::builder::BUILDER;
use crate::naming::short_hash;
use crate::resources::Kind;

pub const CILIUM_NETWORK_POLICY: Kind = Kind {
    group: "cilium.io",
    version: "v2",
    kind: "CiliumNetworkPolicy",
    plural: "ciliumnetworkpolicies",
    service: "Cilium",
};

// The label Cilium gives every endpoint for its namespace
const NAMESPACE_LABEL: &str = "k8s:io.kubernetes.pod.namespace";

/// The policy's name, beside the offering's in its namespace.
pub fn policy_name(offering: &str) -> String {
    format!("cirrus-offering-{offering}")
}

/// A backend's policy's name: the offering's, and a hash of the pods it
/// covers, so the same backend named again keeps its policy and a
/// changed one gets a new one.
pub fn backend_policy_name(offering: &str, pods: &BTreeMap<String, String>) -> String {
    let key = pods
        .iter()
        .map(|(label, value)| format!("{label}={value}"))
        .collect::<Vec<_>>()
        .join(",");
    format!("cirrus-offering-{offering}-backend-{}", short_hash(&key, 8))
}

/// Where the cluster's Prometheus is, so the pods it scrapes stay
/// scraped. Its pods are labelled app.kubernetes.io/name=prometheus by
/// the prometheus-operator.
#[derive(Clone, Debug, PartialEq)]
pub struct Scraper {
    pub namespace: String,
}

/// The port on the pods that a Service's port sends to, as Cilium
/// wants it (a number or a container port's name), and its protocol.
pub fn target_port(service: &Service, port: i32) -> Option<(String, String)> {
    let found: &ServicePort = service
        .spec
        .as_ref()?
        .ports
        .as_ref()?
        .iter()
        .find(|candidate| candidate.port == port)?;
    let target = match &found.target_port {
        Some(IntOrString::Int(number)) => number.to_string(),
        Some(IntOrString::String(name)) if !name.is_empty() => name.clone(),
        _ => port.to_string(),
    };
    Some((target, found.protocol.clone().unwrap_or_else(|| "TCP".to_string())))
}

/// The labels a Service picks its pods by. None for a Service without
/// a selector, whose endpoints are written by hand and whose pods, if
/// any, can't be found from it.
pub fn selector(service: &Service) -> Option<BTreeMap<String, String>> {
    service
        .spec
        .as_ref()?
        .selector
        .clone()
        .filter(|selector| !selector.is_empty())
}

// Every pod in a namespace but its builder
fn namespace_endpoints(namespace: &str) -> Value {
    json!({
        "matchLabels": { NAMESPACE_LABEL: namespace },
        "matchExpressions": [{
            "key": "app.kubernetes.io/name",
            "operator": "NotIn",
            "values": [BUILDER],
        }],
    })
}

// Prometheus, wherever the cluster runs it
fn scraper_endpoints(scraper: &Scraper) -> Value {
    json!({
        "matchLabels": {
            NAMESPACE_LABEL: scraper.namespace,
            "app.kubernetes.io/name": "prometheus",
        },
    })
}

/// The policy for one of an offering's backends: its pods let in only
/// the offering's own (`parent`, the labels its Service picks them by),
/// on any port, and the node and Prometheus.
pub fn backend_policy(
    name: &str,
    namespace: &str,
    owner: OwnerReference,
    parent: &BTreeMap<String, String>,
    pods: &BTreeMap<String, String>,
    scraper: &Scraper,
) -> Value {
    let mut from_parent: serde_json::Map<String, Value> = parent
        .iter()
        .map(|(label, value)| (label.clone(), json!(value)))
        .collect();
    from_parent.insert(NAMESPACE_LABEL.to_string(), json!(namespace));
    json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": backend_policy_name(name, pods),
            "namespace": namespace,
            "ownerReferences": [owner],
            "labels": { "app.kubernetes.io/managed-by": "cirrus" },
        },
        "spec": {
            "description": format!(
                "A backend of the ServiceOffering {name}: only its pods, the kubelet, the API server's proxy and Prometheus may reach it. Written by Cirrus."
            ),
            "endpointSelector": { "matchLabels": pods },
            "ingress": [
                { "fromEndpoints": [{ "matchLabels": from_parent }] },
                { "fromEntities": ["host", "remote-node", "kube-apiserver"] },
                { "fromEndpoints": [scraper_endpoints(scraper)] },
            ],
        },
    })
}

/// The policy for an offering, as the object to apply.
#[allow(clippy::too_many_arguments)]
pub fn policy(
    name: &str,
    namespace: &str,
    owner: OwnerReference,
    pods: &BTreeMap<String, String>,
    port: &str,
    protocol: &str,
    share_with: &[String],
    scraper: &Scraper,
) -> Value {
    let mut ingress = vec![
        json!({ "fromEndpoints": [namespace_endpoints(namespace)] }),
        json!({ "fromEntities": ["ingress", "host", "remote-node", "kube-apiserver"] }),
        json!({ "fromEndpoints": [scraper_endpoints(scraper)] }),
    ];

    let mut shared: Vec<&str> = share_with
        .iter()
        .map(|other| other.trim())
        .filter(|other| !other.is_empty() && *other != namespace)
        .collect();
    shared.sort_unstable();
    shared.dedup();
    if !shared.is_empty() {
        ingress.push(json!({
            "fromEndpoints": shared.iter().map(|other| namespace_endpoints(other)).collect::<Vec<_>>(),
            "toPorts": [{ "ports": [{ "port": port, "protocol": protocol }] }],
        }));
    }

    json!({
        "apiVersion": CILIUM_NETWORK_POLICY.api_version(),
        "kind": CILIUM_NETWORK_POLICY.kind,
        "metadata": {
            "name": policy_name(name),
            "namespace": namespace,
            "ownerReferences": [owner],
            "labels": { "app.kubernetes.io/managed-by": "cirrus" },
        },
        "spec": {
            "description": format!(
                "Who may reach the ServiceOffering {name}: its namespace, the namespaces it's shared with on its port, the Gateway, the kubelet, the API server's proxy and Prometheus. Written by Cirrus."
            ),
            "endpointSelector": { "matchLabels": pods },
            "ingress": ingress,
        },
    })
}

/// Whether Cilium has taken a policy, from the Valid condition it
/// sets on it: Ok(false) until it has, and why when it won't.
pub fn enforced(status: &Value) -> Result<bool, String> {
    let valid = status
        .get("conditions")
        .and_then(Value::as_array)
        .and_then(|conditions| {
            conditions
                .iter()
                .find(|c| c.get("type").and_then(Value::as_str) == Some("Valid"))
        });
    match valid.and_then(|c| c.get("status")).and_then(Value::as_str) {
        Some("True") => Ok(true),
        Some("False") => Err(format!(
            "Cilium refused it: {}",
            valid
                .and_then(|c| c.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("no reason given")
        )),
        _ => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use k8s_openapi::api::core::v1::ServiceSpec;

    fn owner() -> OwnerReference {
        OwnerReference {
            api_version: "community-cloud.technology/v1alpha1".into(),
            kind: "ServiceOffering".into(),
            name: "search".into(),
            uid: "1".into(),
            controller: Some(true),
            ..Default::default()
        }
    }

    fn scraper() -> Scraper {
        Scraper {
            namespace: "community-cloud".into(),
        }
    }

    fn service(ports: Vec<ServicePort>, selector: Option<BTreeMap<String, String>>) -> Service {
        Service {
            spec: Some(ServiceSpec {
                ports: Some(ports),
                selector,
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[test]
    fn the_port_is_where_the_service_sends_it() {
        let named = ServicePort {
            port: 80,
            target_port: Some(IntOrString::String("http".into())),
            ..Default::default()
        };
        let numbered = ServicePort {
            port: 8080,
            target_port: Some(IntOrString::Int(3000)),
            protocol: Some("TCP".into()),
            ..Default::default()
        };
        let same = ServicePort {
            port: 5432,
            ..Default::default()
        };
        let service = service(vec![named, numbered, same], None);
        assert_eq!(target_port(&service, 80), Some(("http".into(), "TCP".into())));
        assert_eq!(target_port(&service, 8080), Some(("3000".into(), "TCP".into())));
        assert_eq!(target_port(&service, 5432), Some(("5432".into(), "TCP".into())));
        assert_eq!(target_port(&service, 9), None);
    }

    #[test]
    fn a_service_without_a_selector_has_no_pods_to_protect() {
        let labels = BTreeMap::from([("app".to_string(), "search".to_string())]);
        assert_eq!(selector(&service(vec![], Some(labels.clone()))), Some(labels));
        assert_eq!(selector(&service(vec![], Some(BTreeMap::new()))), None);
        assert_eq!(selector(&service(vec![], None)), None);
    }

    #[test]
    fn its_own_namespace_the_gateway_the_kubelet_and_prometheus_reach_any_port() {
        let pods = BTreeMap::from([("app.kubernetes.io/name".to_string(), "search".to_string())]);
        let made = policy("search", "catalogue", owner(), &pods, "http", "TCP", &[], &scraper());
        assert_eq!(made["apiVersion"], "cilium.io/v2");
        assert_eq!(made["kind"], "CiliumNetworkPolicy");
        assert_eq!(made["metadata"]["name"], "cirrus-offering-search");
        assert_eq!(made["metadata"]["namespace"], "catalogue");
        assert_eq!(made["metadata"]["ownerReferences"][0]["kind"], "ServiceOffering");
        assert_eq!(
            made["spec"]["endpointSelector"],
            json!({ "matchLabels": { "app.kubernetes.io/name": "search" } })
        );

        let ingress = made["spec"]["ingress"].as_array().unwrap();
        assert_eq!(ingress.len(), 3, "nothing shared, so no rule for others");
        for rule in ingress {
            assert!(rule.get("toPorts").is_none(), "{rule}");
        }
        assert_eq!(
            ingress[0]["fromEndpoints"][0]["matchLabels"],
            json!({ "k8s:io.kubernetes.pod.namespace": "catalogue" })
        );
        assert_eq!(
            ingress[1]["fromEntities"],
            json!(["ingress", "host", "remote-node", "kube-apiserver"])
        );
        assert_eq!(
            ingress[2]["fromEndpoints"][0]["matchLabels"],
            json!({
                "k8s:io.kubernetes.pod.namespace": "community-cloud",
                "app.kubernetes.io/name": "prometheus",
            })
        );
    }

    #[test]
    fn namespaces_it_is_shared_with_reach_its_port_alone() {
        let pods = BTreeMap::from([("app".to_string(), "models-router".to_string())]);
        let share_with = vec![
            "shop".to_string(),
            "cc-office".to_string(),
            "shop".to_string(),
            " ".to_string(),
            "catalogue".to_string(),
        ];
        let made = policy(
            "models",
            "catalogue",
            owner(),
            &pods,
            "http",
            "TCP",
            &share_with,
            &scraper(),
        );
        let ingress = made["spec"]["ingress"].as_array().unwrap();
        assert_eq!(ingress.len(), 4);
        let shared = &ingress[3];
        let namespaces: Vec<&str> = shared["fromEndpoints"]
            .as_array()
            .unwrap()
            .iter()
            .map(|from| from["matchLabels"]["k8s:io.kubernetes.pod.namespace"].as_str().unwrap())
            .collect();
        // Once each, sorted, and not its own, which the first rule has
        assert_eq!(namespaces, vec!["cc-office", "shop"]);
        assert_eq!(
            shared["toPorts"],
            json!([{ "ports": [{ "port": "http", "protocol": "TCP" }] }])
        );
    }

    #[test]
    fn builders_are_left_out_of_every_namespace_rule() {
        let pods = BTreeMap::from([("app".to_string(), "search".to_string())]);
        let made = policy(
            "search",
            "catalogue",
            owner(),
            &pods,
            "8080",
            "TCP",
            &["shop".to_string()],
            &scraper(),
        );
        let ingress = made["spec"]["ingress"].as_array().unwrap();
        for rule in [&ingress[0], &ingress[3]] {
            assert_eq!(
                rule["fromEndpoints"][0]["matchExpressions"],
                json!([{ "key": "app.kubernetes.io/name", "operator": "NotIn", "values": ["cirrus-builder"] }])
            );
        }
    }

    #[test]
    fn a_backend_lets_in_only_its_offerings_pods_the_kubelet_and_prometheus() {
        let parent = BTreeMap::from([("app".to_string(), "models-router".to_string())]);
        let pods = BTreeMap::from([("app".to_string(), "models-node".to_string())]);
        let made = backend_policy("models", "cc-ai", owner(), &parent, &pods, &scraper());
        assert_eq!(made["metadata"]["name"], backend_policy_name("models", &pods));
        assert_eq!(made["metadata"]["namespace"], "cc-ai");
        assert_eq!(made["metadata"]["ownerReferences"][0]["kind"], "ServiceOffering");
        assert_eq!(
            made["spec"]["endpointSelector"],
            json!({ "matchLabels": { "app": "models-node" } })
        );
        assert_eq!(
            made["spec"]["ingress"],
            json!([
                { "fromEndpoints": [{ "matchLabels": {
                    "app": "models-router",
                    "k8s:io.kubernetes.pod.namespace": "cc-ai",
                } }] },
                { "fromEntities": ["host", "remote-node", "kube-apiserver"] },
                { "fromEndpoints": [{ "matchLabels": {
                    "k8s:io.kubernetes.pod.namespace": "community-cloud",
                    "app.kubernetes.io/name": "prometheus",
                } }] },
            ])
        );
    }

    #[test]
    fn a_backends_policy_is_named_for_its_offering_and_its_pods() {
        let nodes = BTreeMap::from([("app".to_string(), "models-node".to_string())]);
        let one = BTreeMap::from([
            ("app".to_string(), "models-node".to_string()),
            ("node".to_string(), "a".to_string()),
        ]);
        let name = backend_policy_name("models", &nodes);
        assert!(name.starts_with("cirrus-offering-models-backend-"), "{name}");
        assert_eq!(name, backend_policy_name("models", &nodes.clone()));
        assert_ne!(name, backend_policy_name("models", &one));
        assert_ne!(name, backend_policy_name("other", &nodes));
    }

    #[test]
    fn in_force_once_cilium_says_it_is_valid() {
        assert_eq!(enforced(&json!({})), Ok(false));
        assert_eq!(enforced(&json!({ "conditions": [] })), Ok(false));
        assert_eq!(
            enforced(&json!({ "conditions": [{ "type": "Valid", "status": "True", "reason": "Valid" }] })),
            Ok(true)
        );
        assert_eq!(
            enforced(&json!({ "conditions": [{ "type": "Valid", "status": "False", "message": "bad port" }] })),
            Err("Cilium refused it: bad port".to_string())
        );
        assert_eq!(
            enforced(&json!({ "conditions": [{ "type": "Valid", "status": "Unknown" }] })),
            Ok(false)
        );
    }
}
