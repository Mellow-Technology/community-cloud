//! @file
//! Where the cluster's shared services are, and how Cirrus is reached.
//!
//! The defaults are the names the installer gives everything
//! (k8s/apps/office, k8s/storage/SeaweedFS), so on a cluster the
//! installer built nothing needs setting. They're read from the
//! environment anyway, because a cluster assembled by hand may have
//! named them otherwise, and because tests need somewhere to point.

use std::env;

#[derive(Clone, Debug)]
pub struct Settings {
    /// The address Cirrus's webhooks are reached on from outside,
    /// e.g. https://cirrus.example.com. Without it no webhook is
    /// registered, and new images are only found by polling.
    pub webhook_base_url: Option<String>,
    /// Where Cirrus's webhooks are reached on from inside the cluster,
    /// by the cluster's own Forgejo. Forgejo only calls private
    /// addresses it's told to, by name, so this has to be the name in
    /// its webhook.ALLOWED_HOST_LIST (k8s/apps/forgejo).
    pub internal_url: String,
    pub listen_address: String,

    /// Where the shared RabbitMQ lives. Its resources have to be made
    /// beside it.
    pub services_namespace: String,
    pub rabbitmq_cluster: String,

    /// The Postgres each namespace gets, as first made. Only a new one
    /// is made from these; an existing one is left as it is.
    pub postgres_cluster: String,
    pub postgres_instances: u32,
    pub postgres_storage_size: String,
    pub postgres_storage_class: String,
    /// CloudNativePG's own default when unset
    pub postgres_image: Option<String>,

    pub seaweed_name: String,
    pub seaweed_namespace: String,
    pub s3_endpoint: String,
    /// Where browsers reach the same S3, when the cluster serves it
    /// outside (the installer's domain.storage), for links handed to
    /// them. Nothing when it doesn't.
    pub s3_public_endpoint: Option<String>,

    pub gateway_name: String,
    pub gateway_namespace: String,
    pub cluster_issuer: String,

    /// Where the ExternalDNS instances for DnsProviders run, and where
    /// their credentials are kept: nobody's application namespace.
    pub dns_namespace: String,
    /// The cluster's main domain, folded into the owner ID each
    /// ExternalDNS marks its records with, so two clusters writing the
    /// same zone leave each other's records alone.
    pub cluster_domain: String,
    /// The image a volume's move copies with: rsync, and a shell. Left
    /// unset, Cirrus's own rsync image for its version.
    pub rsync_image: Option<String>,
    /// Whether each ServiceOffering gets a CiliumNetworkPolicy that
    /// lets in only who it's shared with (offerings/policy.rs). On
    /// unless CIRRUS_OFFERING_POLICIES is "false", for a cluster
    /// without Cilium or one being moved over a little at a time.
    pub offering_policies: bool,
    /// Where the cluster's Prometheus runs, which those policies let
    /// scrape the pods they cover.
    pub prometheus_namespace: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            internal_url: "http://cirrus.community-cloud.svc.cluster.local:8080".to_string(),
            webhook_base_url: None,
            listen_address: "0.0.0.0:8080".to_string(),
            services_namespace: "cc-office".to_string(),
            rabbitmq_cluster: "rabbitmq".to_string(),
            // Named for its maker, so it can't be mistaken for, or take
            // over, a Cluster someone made in the namespace themselves
            postgres_cluster: "cirrus-postgres".to_string(),
            // As cc-postgres: one instance until the cluster has the
            // nodes for more
            postgres_instances: 1,
            postgres_storage_size: "20Gi".to_string(),
            postgres_storage_class: "cc-local-ssd-fast".to_string(),
            postgres_image: None,
            seaweed_name: "seaweed".to_string(),
            seaweed_namespace: "seaweedfs".to_string(),
            s3_endpoint: "http://seaweed-s3.seaweedfs.svc:8333".to_string(),
            s3_public_endpoint: None,
            gateway_name: "cc-letsencrypt-web-gateway".to_string(),
            gateway_namespace: "community-cloud".to_string(),
            cluster_issuer: "cc-lets-encrypt".to_string(),
            // The namespace the installer's own instances use, so
            // credentials for both are kept in one place
            dns_namespace: "external-dns".to_string(),
            cluster_domain: String::new(),
            rsync_image: None,
            offering_policies: true,
            prometheus_namespace: "community-cloud".to_string(),
        }
    }
}

impl Settings {
    pub fn from_env() -> Self {
        let defaults = Self::default();
        let read = |name: &str, default: String| env::var(name).ok().filter(|v| !v.is_empty()).unwrap_or(default);
        Self {
            webhook_base_url: env::var("CIRRUS_WEBHOOK_BASE_URL")
                .ok()
                .filter(|v| !v.is_empty())
                .map(|v| v.trim_end_matches('/').to_string()),
            internal_url: read("CIRRUS_INTERNAL_URL", defaults.internal_url)
                .trim_end_matches('/')
                .to_string(),
            listen_address: read("CIRRUS_LISTEN_ADDRESS", defaults.listen_address),
            services_namespace: read("CIRRUS_SERVICES_NAMESPACE", defaults.services_namespace),
            rabbitmq_cluster: read("CIRRUS_RABBITMQ_CLUSTER", defaults.rabbitmq_cluster),
            postgres_cluster: read("CIRRUS_POSTGRES_CLUSTER", defaults.postgres_cluster),
            postgres_instances: env::var("CIRRUS_POSTGRES_INSTANCES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(defaults.postgres_instances),
            postgres_storage_size: read("CIRRUS_POSTGRES_STORAGE_SIZE", defaults.postgres_storage_size),
            postgres_storage_class: read("CIRRUS_POSTGRES_STORAGE_CLASS", defaults.postgres_storage_class),
            postgres_image: env::var("CIRRUS_POSTGRES_IMAGE").ok().filter(|v| !v.is_empty()),
            seaweed_name: read("CIRRUS_SEAWEED_NAME", defaults.seaweed_name),
            seaweed_namespace: read("CIRRUS_SEAWEED_NAMESPACE", defaults.seaweed_namespace),
            s3_endpoint: read("CIRRUS_S3_ENDPOINT", defaults.s3_endpoint),
            s3_public_endpoint: env::var("CIRRUS_S3_PUBLIC_ENDPOINT")
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_string())
                .filter(|v| !v.is_empty()),
            gateway_name: read("CIRRUS_GATEWAY_NAME", defaults.gateway_name),
            gateway_namespace: read("CIRRUS_GATEWAY_NAMESPACE", defaults.gateway_namespace),
            cluster_issuer: read("CIRRUS_CLUSTER_ISSUER", defaults.cluster_issuer),
            dns_namespace: read("CIRRUS_DNS_NAMESPACE", defaults.dns_namespace),
            cluster_domain: read("CIRRUS_CLUSTER_DOMAIN", defaults.cluster_domain),
            rsync_image: env::var("CIRRUS_RSYNC_IMAGE").ok().filter(|v| !v.is_empty()),
            offering_policies: env::var("CIRRUS_OFFERING_POLICIES")
                .map(|v| !v.trim().eq_ignore_ascii_case("false"))
                .unwrap_or(defaults.offering_policies),
            prometheus_namespace: read("CIRRUS_PROMETHEUS_NAMESPACE", defaults.prometheus_namespace),
        }
    }

    pub fn postgres_host(&self, namespace: &str) -> String {
        // CloudNativePG's read-write Service
        format!("{}-rw.{namespace}.svc", self.postgres_cluster)
    }

    /// The image a volume's move copies with.
    pub fn rsync_image(&self) -> String {
        self.rsync_image
            .clone()
            .unwrap_or_else(|| format!("ghcr.io/mellow-technology/cirrus-rsync:{}", env!("CARGO_PKG_VERSION")))
    }

    pub fn rabbitmq_host(&self) -> String {
        format!("{}.{}.svc", self.rabbitmq_cluster, self.services_namespace)
    }

    pub fn webhook_url(&self, namespace: &str, name: &str) -> Option<String> {
        self.webhook_base_url
            .as_ref()
            .map(|base| format!("{base}/hooks/gitlab/{namespace}/{name}"))
    }

    /// Where a namespace's Forgejo hooks go: inside the cluster for
    /// the cluster's own Forgejo, and the public address for any
    /// other, when Cirrus has one.
    pub fn forgejo_hook_url(&self, namespace: &str, builtin: bool) -> Option<String> {
        let base = if builtin {
            Some(&self.internal_url)
        } else {
            self.webhook_base_url.as_ref()
        };
        base.map(|base| format!("{base}/hooks/forgejo/{namespace}"))
    }
}
