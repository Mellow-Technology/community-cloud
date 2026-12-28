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
    /// Where Prometheus is answered (metrics.rs). A port of its own,
    /// since the other is the one the gateway routes to.
    pub metrics_address: String,
    /// Where the API server's admission reviews are answered, over TLS
    /// (organizations/admission.rs).
    pub admission_address: String,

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
    /// Which namespaces get a CiliumNetworkPolicy that closes them to
    /// the others (isolation.rs): CIRRUS_NAMESPACE_POLICIES.
    pub namespace_policies: NamespacePolicies,
    /// The namespaces let in to every closed one by name, beside any
    /// labelled as trusted: what looks after workloads wherever they
    /// are. CIRRUS_TRUSTED_NAMESPACES, with commas between, replaces
    /// the list.
    pub trusted_namespaces: Vec<String>,
    /// Whether a namespace's builders get policies limiting what a
    /// build can reach (forge/builder.rs). On unless
    /// CIRRUS_BUILDER_POLICIES is "false".
    pub builder_policies: bool,
    /// How much of a node's disk one build may take, in GiB
    /// (forge/builder.rs): CIRRUS_BUILD_CACHE_GIB. An image with large
    /// layers, as one carrying a GPU's libraries has, needs more than
    /// the default.
    pub build_cache_gib: u32,
    /// Whether hooks are still taken at the addresses they had before
    /// addresses were five random words (webhook.rs)
    pub old_hook_addresses: bool,
    /// Whether an application's hostnames have to be under a domain
    /// its namespace holds (domains/): CIRRUS_HOSTNAME_OWNERSHIP.
    pub hostname_ownership: HostnameOwnership,
    /// The resolvers asked for the TXT record that proves a domain
    /// (domains/lookup.rs), by address, with a port when it isn't 53:
    /// CIRRUS_DNS_RESOLVERS, with commas between. The pod's own when
    /// there are none.
    pub dns_resolvers: Vec<std::net::SocketAddr>,
    /// The cluster's Authentik, as reached inside it, for the groups
    /// organizations' people are in (organizations/people.rs).
    pub authentik_url: String,
    /// The same Authentik as people reach it, which is where an
    /// invitation's link leads. Without it nobody can be invited.
    pub authentik_public_url: Option<String>,
    /// Where the proxies in front of environments run, with the client
    /// they sign in to Authentik as (reconcile/gate.rs): beside Cirrus.
    /// CIRRUS_GATE_NAMESPACE.
    pub gate_namespace: String,
    /// The Secret there holding that client's ID and secret, which the
    /// installer makes: CIRRUS_GATE_SECRET.
    pub gate_secret: String,
    /// The client's application in Authentik, by slug, which is also
    /// what its provider is called: CIRRUS_GATE_SLUG.
    pub gate_slug: String,
    /// The oauth2-proxy image the proxies run: CIRRUS_GATE_IMAGE.
    pub gate_image: String,
    /// The group the cluster's admins are in, who are the people let
    /// in to the environments of a namespace in no organization:
    /// CIRRUS_ADMIN_GROUP.
    pub admin_group: String,
    /// The cluster's mailer (mailer/), which emails invitations.
    /// Without one Authentik does, in its own words.
    pub mailer_url: Option<String>,
    /// The private addresses an application may send Cirrus to after
    /// all, such as a GitLab on the cluster's own LAN: names and
    /// networks. Anything else an application names has to be a public
    /// address. See outbound.rs.
    pub outbound_allow: crate::outbound::Policy,
}

/// What's asked of an application's hostnames.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostnameOwnership {
    /// Nothing: any namespace serves any name, as before: "false"
    Off,
    /// A name something else already serves is refused, and one the
    /// namespace doesn't hold is served and said to be. The default,
    /// so a cluster whose applications were given hostnames before
    /// domains were held keeps serving them while they're sorted out.
    Report,
    /// A name the namespace doesn't hold isn't served: "enforce". For
    /// a cluster other people's applications share.
    Enforce,
}

impl HostnameOwnership {
    /// As the environment says it: "false" or "off" for nothing,
    /// "enforce" or "true" to refuse, and anything else to report.
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "false" | "off" => Self::Off,
            "enforce" | "true" => Self::Enforce,
            _ => Self::Report,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Report => "report",
            Self::Enforce => "enforce",
        }
    }
}

/// Which namespaces are closed to the others.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NamespacePolicies {
    /// None, and any policy Cirrus wrote is taken away: "false"
    Off,
    /// The ones labelled for it, which is what Meteorologist does to
    /// each it makes and the installer to cc-office. Anything else is
    /// left as it is, so software installed into a namespace of its
    /// own keeps working without Cirrus being told about it. The
    /// default.
    Labelled,
    /// Every namespace that isn't the cluster's own or labelled to
    /// be left open: "all". For a cluster where every namespace of
    /// other software has been labelled as the platform's.
    All,
}

// Who's let in to every closed namespace by name, beside Prometheus's:
// the operators that reach the workloads they run (CloudNativePG its
// instances, RabbitMQ's its clusters). By name, so a cluster whose
// namespaces were made before the trusted label keeps working;
// anything installed since is let in by the label instead
// (isolation.rs).
//
// A name here is trusted whoever makes the namespace, so it's only
// for ones the installer makes.
pub const TRUSTED_NAMESPACES: [&str; 2] = ["cnpg-system", "rabbitmq-system"];

impl Default for Settings {
    fn default() -> Self {
        Self {
            internal_url: "http://cirrus.community-cloud.svc.cluster.local:8080".to_string(),
            webhook_base_url: None,
            listen_address: "0.0.0.0:8080".to_string(),
            metrics_address: "0.0.0.0:9090".to_string(),
            admission_address: "0.0.0.0:9443".to_string(),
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
            namespace_policies: NamespacePolicies::Labelled,
            // Prometheus's namespace is the platform's operators' too
            trusted_namespaces: std::iter::once("community-cloud")
                .chain(TRUSTED_NAMESPACES)
                .map(str::to_string)
                .collect(),
            builder_policies: true,
            build_cache_gib: crate::forge::builder::DEFAULT_CACHE_GIB,
            // On, until nothing is delivered to them any more: turning
            // them off is the step before taking them out
            old_hook_addresses: true,
            hostname_ownership: HostnameOwnership::Report,
            dns_resolvers: Vec::new(),
            authentik_url: "http://authentik-server.cc-office.svc.cluster.local".to_string(),
            authentik_public_url: None,
            gate_namespace: "community-cloud".to_string(),
            gate_secret: "cirrus-environments-oidc".to_string(),
            gate_slug: "community-cloud-environments".to_string(),
            gate_image: crate::reconcile::gate::DEFAULT_IMAGE.to_string(),
            // The installer's default for the cluster's admins
            admin_group: "k8s-admins".to_string(),
            mailer_url: None,
            outbound_allow: crate::outbound::Policy::default(),
        }
    }
}

// DNS's own port, for a resolver named by address alone
const DNS_PORT: u16 = 53;

/// A resolver's address as the environment gives it: "9.9.9.9", or
/// "10.0.0.2:5353" for one on another port. None for anything else, so
/// a typo leaves the list short and never points lookups somewhere
/// unintended.
pub fn resolver_address(value: &str) -> Option<std::net::SocketAddr> {
    let value = value.trim();
    value
        .parse::<std::net::SocketAddr>()
        .ok()
        .or_else(|| value.parse::<std::net::IpAddr>().ok().map(|ip| (ip, DNS_PORT).into()))
}

impl NamespacePolicies {
    /// As the environment says it: "false" or "off" for none, "all"
    /// for every namespace, and anything else the labelled ones.
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "false" | "off" => Self::Off,
            "all" => Self::All,
            _ => Self::Labelled,
        }
    }
}

/// The names in a list with commas between, without the blanks.
pub fn names(list: &str) -> Vec<String> {
    list.split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect()
}

impl Settings {
    pub fn from_env() -> Self {
        let defaults = Self::default();
        let read = |name: &str, default: String| env::var(name).ok().filter(|v| !v.is_empty()).unwrap_or(default);
        let switch = |name: &str, default: bool| {
            env::var(name)
                .map(|v| !v.trim().eq_ignore_ascii_case("false"))
                .unwrap_or(default)
        };
        let list = |name: &str, default: Vec<String>| {
            env::var(name)
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(|v| names(&v))
                .unwrap_or(default)
        };
        let prometheus_namespace = read("CIRRUS_PROMETHEUS_NAMESPACE", defaults.prometheus_namespace);
        // Wherever Prometheus is, it's let in, unless the list is given
        let trusted = std::iter::once(prometheus_namespace.as_str())
            .chain(TRUSTED_NAMESPACES)
            .map(str::to_string)
            .collect();
        Self {
            webhook_base_url: env::var("CIRRUS_WEBHOOK_BASE_URL")
                .ok()
                .filter(|v| !v.is_empty())
                .map(|v| v.trim_end_matches('/').to_string()),
            internal_url: read("CIRRUS_INTERNAL_URL", defaults.internal_url)
                .trim_end_matches('/')
                .to_string(),
            listen_address: read("CIRRUS_LISTEN_ADDRESS", defaults.listen_address),
            metrics_address: read("CIRRUS_METRICS_ADDRESS", defaults.metrics_address),
            admission_address: read("CIRRUS_ADMISSION_ADDRESS", defaults.admission_address),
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
            offering_policies: switch("CIRRUS_OFFERING_POLICIES", defaults.offering_policies),
            namespace_policies: env::var("CIRRUS_NAMESPACE_POLICIES")
                .map(|v| NamespacePolicies::parse(&v))
                .unwrap_or(defaults.namespace_policies),
            trusted_namespaces: list("CIRRUS_TRUSTED_NAMESPACES", trusted),
            builder_policies: switch("CIRRUS_BUILDER_POLICIES", defaults.builder_policies),
            build_cache_gib: build_cache_gib(env::var("CIRRUS_BUILD_CACHE_GIB").ok().as_deref())
                .unwrap_or(defaults.build_cache_gib),
            old_hook_addresses: switch("CIRRUS_OLD_HOOK_ADDRESSES", defaults.old_hook_addresses),
            hostname_ownership: env::var("CIRRUS_HOSTNAME_OWNERSHIP")
                .map(|v| HostnameOwnership::parse(&v))
                .unwrap_or(defaults.hostname_ownership),
            dns_resolvers: env::var("CIRRUS_DNS_RESOLVERS")
                .map(|v| v.split(',').filter_map(resolver_address).collect())
                .unwrap_or(defaults.dns_resolvers),
            authentik_url: read("CIRRUS_AUTHENTIK_URL", defaults.authentik_url)
                .trim_end_matches('/')
                .to_string(),
            authentik_public_url: env::var("CIRRUS_AUTHENTIK_PUBLIC_URL")
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_string())
                .filter(|v| !v.is_empty()),
            gate_namespace: read("CIRRUS_GATE_NAMESPACE", defaults.gate_namespace),
            gate_secret: read("CIRRUS_GATE_SECRET", defaults.gate_secret),
            gate_slug: read("CIRRUS_GATE_SLUG", defaults.gate_slug),
            gate_image: read("CIRRUS_GATE_IMAGE", defaults.gate_image),
            admin_group: read("CIRRUS_ADMIN_GROUP", defaults.admin_group),
            mailer_url: env::var("CIRRUS_MAILER_URL")
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_string())
                .filter(|v| !v.is_empty()),
            outbound_allow: env::var("CIRRUS_OUTBOUND_ALLOW")
                .map(|v| {
                    let (policy, unread) = crate::outbound::Policy::parse(&v);
                    // Said, since an entry left out is an address
                    // someone expected to be allowed
                    for entry in unread {
                        tracing::warn!(
                            entry,
                            "CIRRUS_OUTBOUND_ALLOW has an entry that's neither a name nor a network, which is ignored"
                        );
                    }
                    policy
                })
                .unwrap_or(defaults.outbound_allow),
            prometheus_namespace,
        }
    }

    /// The namespaces these settings say the platform's own things
    /// are in, which are the cluster's own whether or not they're
    /// labelled as it.
    pub fn platform_namespaces(&self) -> Vec<String> {
        let mut all = vec![
            self.gateway_namespace.clone(),
            self.prometheus_namespace.clone(),
            self.seaweed_namespace.clone(),
            self.dns_namespace.clone(),
        ];
        all.sort();
        all.dedup();
        all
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

    /// Where a forge on the internet sends a hook: Cirrus's public
    /// address and the hook's own path (hook_path/mod.rs), which is
    /// all that tells one hook's address from another's. None when
    /// Cirrus has no public address.
    ///
    /// @param path
    /// @returns
    pub fn hook_url(&self, path: &str) -> Option<String> {
        self.webhook_base_url
            .as_ref()
            .map(|base| format!("{base}/hooks/{path}"))
    }

    /// Where the cluster's own Forgejo sends a hook: Cirrus inside
    /// the cluster, at the hook's own path.
    ///
    /// @param path
    /// @returns
    pub fn internal_hook_url(&self, path: &str) -> String {
        format!("{}/hooks/{path}", self.internal_url)
    }
}

/// How much disk a build gets, from what CIRRUS_BUILD_CACHE_GIB holds:
/// a whole number of GiB. Anything else, and a figure too small for
/// BuildKit to work in, is no answer, so the default stands in place of
/// a builder that can't build.
///
/// @param value
/// @returns
fn build_cache_gib(value: Option<&str>) -> Option<u32> {
    value?
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|gib| *gib >= crate::forge::builder::LEAST_CACHE_GIB)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_s_disk_is_a_whole_number_of_gib_and_anything_else_is_the_default() {
        assert_eq!(build_cache_gib(Some("60")), Some(60));
        assert_eq!(build_cache_gib(Some(" 40 ")), Some(40));
        assert_eq!(build_cache_gib(Some("10")), Some(10));
        // Too small for BuildKit, a size as Kubernetes writes one, nothing
        for wrong in ["9", "0", "60Gi", "-5", "", "lots"] {
            assert_eq!(build_cache_gib(Some(wrong)), None, "{wrong}");
        }
        assert_eq!(build_cache_gib(None), None);
        assert_eq!(Settings::default().build_cache_gib, 20);
    }

    #[test]
    fn a_resolver_is_an_address_with_or_without_a_port() {
        assert_eq!(resolver_address(" 9.9.9.9 "), Some("9.9.9.9:53".parse().unwrap()));
        assert_eq!(
            resolver_address("10.0.0.2:5353"),
            Some("10.0.0.2:5353".parse().unwrap())
        );
        assert_eq!(
            resolver_address("2620:fe::fe"),
            Some("[2620:fe::fe]:53".parse().unwrap())
        );
        assert_eq!(resolver_address("dns.example"), None);
        assert_eq!(resolver_address(""), None);
    }

    #[test]
    fn a_hook_s_address_is_its_path_and_nothing_about_whose_it_is() {
        let mut settings = Settings::default();
        assert_eq!(settings.hook_url("velvet-lantern-harbor-pebble-walnut"), None);
        settings.webhook_base_url = Some("https://cirrus.example.org".to_string());
        assert_eq!(
            settings.hook_url("velvet-lantern-harbor-pebble-walnut").as_deref(),
            Some("https://cirrus.example.org/hooks/velvet-lantern-harbor-pebble-walnut")
        );
        assert_eq!(
            settings.internal_hook_url("velvet-lantern-harbor-pebble-walnut"),
            "http://cirrus.community-cloud.svc.cluster.local:8080/hooks/velvet-lantern-harbor-pebble-walnut"
        );
    }

    #[test]
    fn old_hook_addresses_are_served_unless_turned_off() {
        assert!(Settings::default().old_hook_addresses);
    }

    #[test]
    fn hostname_ownership_reports_unless_told() {
        assert_eq!(HostnameOwnership::parse("enforce"), HostnameOwnership::Enforce);
        assert_eq!(HostnameOwnership::parse(" TRUE "), HostnameOwnership::Enforce);
        assert_eq!(HostnameOwnership::parse("false"), HostnameOwnership::Off);
        assert_eq!(HostnameOwnership::parse("off"), HostnameOwnership::Off);
        assert_eq!(HostnameOwnership::parse("report"), HostnameOwnership::Report);
        // Anything unknown is the careful middle, never off
        assert_eq!(HostnameOwnership::parse("enforced"), HostnameOwnership::Report);
        assert_eq!(Settings::default().hostname_ownership, HostnameOwnership::Report);
    }
}
