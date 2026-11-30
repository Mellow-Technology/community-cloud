//! @file
//! One ExternalDNS: a DnsProvider's account, watching one namespace.
//!
//! Built to match what the installer's Helm release of the ExternalDNS
//! chart makes (installer/src/util/dns.ts, buildExternalDnsValues), so
//! an instance Cirrus runs behaves like one the installer runs: the
//! same image, flags, probes and security settings. The differences are
//! the names, which start "cirrus-dns-" so neither can claim the
//! other's objects, and the ClusterRole: the chart makes one per
//! release, while every instance here shares cirrus-external-dns from
//! Cirrus.rbac.yaml, so Cirrus only ever binds it and never writes
//! RBAC rules of its own.
//!
//! A provider ExternalDNS no longer carries itself runs as a webhook,
//! a second container beside it, as the chart runs one: DigitalOcean,
//! since ExternalDNS 0.21. The list of them is DNS_WEBHOOKS in the
//! installer's dns.ts, and WEBHOOKS here, kept the same.

use std::collections::BTreeMap;

use k8s_openapi::api::apps::v1::{Deployment, DeploymentSpec, DeploymentStrategy};
use k8s_openapi::api::core::v1::{
    Capabilities, Container, ContainerPort, EnvFromSource, EnvVar, HTTPGetAction, PodSecurityContext, PodSpec,
    PodTemplateSpec, Probe, SeccompProfile, SecretEnvSource, SecurityContext, ServiceAccount,
};
use k8s_openapi::api::rbac::v1::{ClusterRoleBinding, RoleRef, Subject};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::LabelSelector;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use kube::api::ObjectMeta;
use kube::{Resource, ResourceExt};

use super::DnsProvider;
use crate::naming::{dns_instance_name, short_hash};
use crate::settings::Settings;

// The ExternalDNS the installer's pinned chart (1.24.0) runs. 0.23 was
// the first to follow routes through a ListenerSet to their Gateway.
pub const IMAGE: &str = "registry.k8s.io/external-dns/external-dns:v0.24.0";

// The ClusterRole every instance is bound to, in Cirrus.rbac.yaml
pub const CLUSTER_ROLE: &str = "cirrus-external-dns";

pub const PROVIDER_LABEL: &str = "cirrus.community-cloud.technology/dns-provider";
pub const NAMESPACE_LABEL: &str = "cirrus.community-cloud.technology/namespace";

// Routes are how everything here is reached; nothing is exposed
// through a Service or an Ingress
const SOURCE: &str = "gateway-httproute";

// The chart's port for ExternalDNS's health and metrics
const PORT: i32 = 7979;

// The chart's user: ExternalDNS's own image runs as it, and so do the
// webhooks', which are distroless's nonroot
const USER: i64 = 65532;

// The chart's port for a webhook's health checks. Its API is on 8888,
// where ExternalDNS looks for it unless told otherwise.
const WEBHOOK_HEALTH_PORT: i32 = 8080;

/// A provider run as a webhook.
pub struct Webhook {
    /// The name a DnsProvider gives as its provider
    pub provider: &'static str,
    pub image: &'static str,
    /// What puts its API and health checks where ExternalDNS and the
    /// chart expect them
    pub args: &'static [&'static str],
    /// Where it reads the domains it may touch, so it's held to them as
    /// well as ExternalDNS
    pub domain_filter_variable: Option<&'static str>,
}

// DigitalOcean's webhook carries on the in-tree provider's code and
// reads the same DO_TOKEN, so a Secret made for that one still works.
// Its own defaults have the API on 8080 and health on 8888, the other
// way round from the chart.
pub const WEBHOOKS: &[Webhook] = &[Webhook {
    provider: "digitalocean",
    image: "ghcr.io/amoniacou/external-dns-digitalocean-webhook:1.0.4",
    args: &["--port=8888", "--health-port=8080"],
    domain_filter_variable: Some("DO_DOMAIN_FILTER"),
}];

/// The webhook a provider runs as, if it's one ExternalDNS dropped.
pub fn webhook(provider: &str) -> Option<&'static Webhook> {
    WEBHOOKS.iter().find(|webhook| webhook.provider == provider)
}

/// The TXT owner ID an instance marks its records with. Unique among
/// everything that might write the same zone, other clusters included,
/// so the cluster's main domain is folded in, hashed so it stays short
/// and says nothing — as the installer does, with "cirrus-" in place of
/// its "cc-" so the two never take each other's records for their own.
pub fn owner_id(settings: &Settings, provider: &str, namespace: &str) -> String {
    let cluster = short_hash(&settings.cluster_domain, 6);
    format!("cirrus-{cluster}-{provider}-{namespace}")
}

pub fn labels(provider: &str, namespace: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/name".to_string(), "external-dns".to_string()),
        (
            "app.kubernetes.io/instance".to_string(),
            dns_instance_name(provider, namespace),
        ),
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
        (PROVIDER_LABEL.to_string(), provider.to_string()),
        (NAMESPACE_LABEL.to_string(), namespace.to_string()),
    ])
}

fn selector(provider: &str, namespace: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/name".to_string(), "external-dns".to_string()),
        (
            "app.kubernetes.io/instance".to_string(),
            dns_instance_name(provider, namespace),
        ),
    ])
}

fn metadata(dns: &DnsProvider, settings: &Settings, namespace: &str, namespaced: bool) -> ObjectMeta {
    let provider = dns.name_any();
    ObjectMeta {
        name: Some(dns_instance_name(&provider, namespace)),
        namespace: namespaced.then(|| settings.dns_namespace.clone()),
        labels: Some(labels(&provider, namespace)),
        owner_references: Some(vec![
            dns.controller_owner_ref(&())
                .expect("a DnsProvider from the API has a name and uid"),
        ]),
        ..Default::default()
    }
}

/// ExternalDNS's flags, in the order the chart gives them.
pub fn args(dns: &DnsProvider, settings: &Settings, namespace: &str) -> Vec<String> {
    let provider = dns.name_any();
    let mut args = vec![
        "--log-level=info".to_string(),
        "--log-format=text".to_string(),
        "--interval=1m".to_string(),
        // Act when a route changes, rather than at the next interval
        "--events".to_string(),
        format!("--source={SOURCE}"),
        format!("--policy={}", dns.policy()),
        "--registry=txt".to_string(),
        format!("--txt-owner-id={}", owner_id(settings, &provider, namespace)),
        // Every application is attached to the Gateway through a
        // ListenerSet, and ExternalDNS only follows them when told to
        "--gateway-listener-sets".to_string(),
    ];
    args.extend(
        dns.spec
            .domains
            .iter()
            .map(|domain| format!("--domain-filter={domain}")),
    );
    args.extend(
        dns.spec
            .exclude_domains
            .iter()
            .map(|domain| format!("--exclude-domains={domain}")),
    );
    let provider_name = match webhook(&dns.spec.provider) {
        Some(_) => "webhook",
        None => dns.spec.provider.as_str(),
    };
    args.push(format!("--provider={provider_name}"));
    args.push(format!("--namespace={namespace}"));
    // "--force-default-targets" is what makes the target apply when the
    // source has addresses of its own, which a Gateway always does
    if let Some(target) = dns.spec.target.as_ref().filter(|target| !target.is_empty()) {
        args.push(format!("--default-targets={target}"));
        args.push("--force-default-targets".to_string());
    }
    args.extend(dns.spec.args.iter().cloned());
    args
}

pub fn service_account(dns: &DnsProvider, settings: &Settings, namespace: &str) -> ServiceAccount {
    ServiceAccount {
        metadata: metadata(dns, settings, namespace, true),
        ..Default::default()
    }
}

pub fn cluster_role_binding(dns: &DnsProvider, settings: &Settings, namespace: &str) -> ClusterRoleBinding {
    let name = dns_instance_name(&dns.name_any(), namespace);
    ClusterRoleBinding {
        metadata: metadata(dns, settings, namespace, false),
        role_ref: RoleRef {
            api_group: "rbac.authorization.k8s.io".to_string(),
            kind: "ClusterRole".to_string(),
            name: CLUSTER_ROLE.to_string(),
        },
        subjects: Some(vec![Subject {
            kind: "ServiceAccount".to_string(),
            name,
            namespace: Some(settings.dns_namespace.clone()),
            ..Default::default()
        }]),
    }
}

fn health_probe(port: &str, initial_delay: i32, failure_threshold: i32) -> Probe {
    Probe {
        http_get: Some(HTTPGetAction {
            path: Some("/healthz".to_string()),
            port: IntOrString::String(port.to_string()),
            ..Default::default()
        }),
        initial_delay_seconds: Some(initial_delay),
        period_seconds: Some(10),
        timeout_seconds: Some(5),
        success_threshold: Some(1),
        failure_threshold: Some(failure_threshold),
        ..Default::default()
    }
}

fn security_context() -> SecurityContext {
    SecurityContext {
        allow_privilege_escalation: Some(false),
        capabilities: Some(Capabilities {
            drop: Some(vec!["ALL".to_string()]),
            ..Default::default()
        }),
        privileged: Some(false),
        read_only_root_filesystem: Some(true),
        run_as_group: Some(USER),
        run_as_non_root: Some(true),
        run_as_user: Some(USER),
        ..Default::default()
    }
}

pub fn deployment(dns: &DnsProvider, settings: &Settings, namespace: &str) -> Deployment {
    let provider = dns.name_any();
    let name = dns_instance_name(&provider, namespace);
    let credentials = vec![EnvFromSource {
        secret_ref: Some(SecretEnvSource {
            name: dns.credentials_secret(),
            optional: None,
        }),
        ..Default::default()
    }];
    let webhook = webhook(&dns.spec.provider);

    // With a webhook, the credentials go to it, and ExternalDNS itself
    // holds none
    let sidecar = webhook.map(|webhook| Container {
        name: "webhook".to_string(),
        image: Some(webhook.image.to_string()),
        args: Some(webhook.args.iter().map(|arg| arg.to_string()).collect()),
        env_from: Some(credentials.clone()),
        env: webhook.domain_filter_variable.map(|variable| {
            vec![EnvVar {
                name: variable.to_string(),
                value: Some(dns.spec.domains.join(",")),
                ..Default::default()
            }]
        }),
        ports: Some(vec![ContainerPort {
            name: Some("http-webhook".to_string()),
            container_port: WEBHOOK_HEALTH_PORT,
            protocol: Some("TCP".to_string()),
            ..Default::default()
        }]),
        liveness_probe: Some(health_probe("http-webhook", 10, 2)),
        readiness_probe: Some(health_probe("http-webhook", 5, 6)),
        security_context: Some(security_context()),
        ..Default::default()
    });

    let container = Container {
        name: "external-dns".to_string(),
        image: Some(IMAGE.to_string()),
        args: Some(args(dns, settings, namespace)),
        env_from: webhook.is_none().then_some(credentials),
        ports: Some(vec![ContainerPort {
            name: Some("http".to_string()),
            container_port: PORT,
            protocol: Some("TCP".to_string()),
            ..Default::default()
        }]),
        liveness_probe: Some(health_probe("http", 10, 2)),
        readiness_probe: Some(health_probe("http", 5, 6)),
        security_context: Some(security_context()),
        ..Default::default()
    };
    Deployment {
        metadata: metadata(dns, settings, namespace, true),
        spec: Some(DeploymentSpec {
            replicas: Some(1),
            selector: LabelSelector {
                match_labels: Some(selector(&provider, namespace)),
                ..Default::default()
            },
            // Two instances at once would both write the same records
            strategy: Some(DeploymentStrategy {
                type_: Some("Recreate".to_string()),
                ..Default::default()
            }),
            template: PodTemplateSpec {
                metadata: Some(ObjectMeta {
                    labels: Some(labels(&provider, namespace)),
                    ..Default::default()
                }),
                spec: Some(PodSpec {
                    service_account_name: Some(name),
                    containers: std::iter::once(container).chain(sidecar).collect(),
                    security_context: Some(PodSecurityContext {
                        fs_group: Some(65534),
                        run_as_non_root: Some(true),
                        seccomp_profile: Some(SeccompProfile {
                            type_: "RuntimeDefault".to_string(),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }),
                    // Where the installer's instances run too
                    node_selector: Some(BTreeMap::from([(
                        "node-role.kubernetes.io/worker".to_string(),
                        "worker".to_string(),
                    )])),
                    ..Default::default()
                }),
            },
            ..Default::default()
        }),
        ..Default::default()
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::dns::DnsProviderSpec;

    pub fn provider() -> DnsProvider {
        let mut dns = DnsProvider::new(
            "acme",
            DnsProviderSpec {
                provider: "cloudflare".into(),
                domains: vec!["acme.test".into(), "acme.example".into()],
                exclude_domains: vec!["internal.acme.test".into()],
                namespaces: vec!["acme".into()],
                target: Some("203.0.113.7".into()),
                args: vec!["--cloudflare-proxied".into()],
                ..Default::default()
            },
        );
        dns.metadata.uid = Some("2222-3333".into());
        dns
    }

    fn settings() -> Settings {
        Settings {
            cluster_domain: "example.org".into(),
            ..Default::default()
        }
    }

    #[test]
    fn flags_match_the_charts() {
        let args = args(&provider(), &settings(), "acme");
        let owner = owner_id(&settings(), "acme", "acme");
        assert_eq!(
            args,
            [
                "--log-level=info",
                "--log-format=text",
                "--interval=1m",
                "--events",
                "--source=gateway-httproute",
                "--policy=sync",
                "--registry=txt",
                &format!("--txt-owner-id={owner}"),
                "--gateway-listener-sets",
                "--domain-filter=acme.test",
                "--domain-filter=acme.example",
                "--exclude-domains=internal.acme.test",
                "--provider=cloudflare",
                "--namespace=acme",
                "--default-targets=203.0.113.7",
                "--force-default-targets",
                "--cloudflare-proxied",
            ]
        );
        assert!(owner.starts_with("cirrus-") && owner.ends_with("-acme-acme"));
        assert_ne!(owner, owner_id(&Settings::default(), "acme", "acme"));
    }

    #[test]
    fn runs_in_the_dns_namespace_with_the_accounts_credentials() {
        let made = deployment(&provider(), &settings(), "acme");
        assert_eq!(made.metadata.namespace.as_deref(), Some("external-dns"));
        assert_eq!(made.metadata.name.as_deref(), Some("cirrus-dns-acme-acme"));
        assert_eq!(made.metadata.owner_references.as_ref().unwrap()[0].kind, "DnsProvider");
        let pod = made.spec.unwrap().template.spec.unwrap();
        assert_eq!(pod.service_account_name.as_deref(), Some("cirrus-dns-acme-acme"));
        let container = &pod.containers[0];
        assert_eq!(container.image.as_deref(), Some(IMAGE));
        let secret = container.env_from.as_ref().unwrap()[0].secret_ref.as_ref().unwrap();
        assert_eq!(secret.name, "cirrus-dns-acme");

        let binding = cluster_role_binding(&provider(), &settings(), "acme");
        assert_eq!(binding.metadata.namespace, None);
        assert_eq!(binding.role_ref.name, CLUSTER_ROLE);
        let subject = &binding.subjects.unwrap()[0];
        assert_eq!(
            (subject.name.as_str(), subject.namespace.as_deref()),
            ("cirrus-dns-acme-acme", Some("external-dns"))
        );
    }

    #[test]
    fn runs_digitalocean_through_its_webhook() {
        let mut dns = provider();
        dns.spec.provider = "digitalocean".into();
        dns.spec.args = vec![];
        assert!(args(&dns, &settings(), "acme").contains(&"--provider=webhook".to_string()));

        let pod = deployment(&dns, &settings(), "acme")
            .spec
            .unwrap()
            .template
            .spec
            .unwrap();
        let [external_dns, webhook] = pod.containers.as_slice() else {
            panic!("expected ExternalDNS and its webhook");
        };
        // The credentials go to the webhook alone
        assert_eq!(external_dns.env_from, None);
        assert_eq!(
            webhook.env_from.as_ref().unwrap()[0].secret_ref.as_ref().unwrap().name,
            "cirrus-dns-acme"
        );
        assert_eq!(
            webhook.image.as_deref(),
            Some("ghcr.io/amoniacou/external-dns-digitalocean-webhook:1.0.4")
        );
        // Its API where ExternalDNS looks, its health where the probes do
        assert_eq!(webhook.args.as_deref().unwrap(), ["--port=8888", "--health-port=8080"]);
        assert_eq!(webhook.ports.as_ref().unwrap()[0].container_port, 8080);
        let filter = &webhook.env.as_ref().unwrap()[0];
        assert_eq!(
            (filter.name.as_str(), filter.value.as_deref()),
            ("DO_DOMAIN_FILTER", Some("acme.test,acme.example"))
        );
    }

    #[test]
    fn runs_other_providers_alone() {
        let pod = deployment(&provider(), &settings(), "acme")
            .spec
            .unwrap()
            .template
            .spec
            .unwrap();
        assert_eq!(pod.containers.len(), 1);
        assert!(pod.containers[0].env_from.is_some());
    }

    #[test]
    fn leaves_the_target_off_when_there_is_none() {
        let mut dns = provider();
        dns.spec.target = None;
        dns.spec.policy = Some("upsert-only".into());
        let args = args(&dns, &settings(), "acme");
        assert!(args.contains(&"--policy=upsert-only".to_string()));
        assert!(
            !args
                .iter()
                .any(|arg| arg.starts_with("--default-targets") || arg == "--force-default-targets")
        );
    }
}
