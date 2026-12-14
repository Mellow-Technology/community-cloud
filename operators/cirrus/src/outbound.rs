//! @file
//! Where Cirrus will connect on an application's say-so.
//!
//! A WebApplication names its own forge and its own image registry,
//! and a namespace's Secrets name a GitLab for its runner. Cirrus then
//! makes requests to those addresses from its own pod, which sits
//! inside the cluster's network and is let in to places a tenant's pods
//! aren't. Left alone, that hands anyone who can save a WebApplication
//! a way to have Cirrus call the cluster's own services, a node, or a
//! cloud provider's metadata address for them, and read what comes
//! back in a condition.
//!
//! So a request made for a tenant only goes to a public address. The
//! check is made on the addresses a name resolves to, at the moment of
//! connecting, by the resolver the HTTP client uses: checking a name
//! first and connecting afterwards would let a name answer differently
//! the second time. An address written out as an address never reaches
//! a resolver, so those are checked before the request is sent, and
//! again on every redirect.
//!
//! This was chosen over a network policy on Cirrus's pod. Cirrus has
//! to reach the API server, the cluster's own Forgejo and each
//! namespace's services, and a policy can't tell a request Cirrus
//! decided to make from one a tenant talked it into. Here the two are
//! told apart where they're made: what the cluster itself chose (its
//! own Forgejo) uses an ordinary client, and what a tenant chose uses
//! `client`.
//!
//! A forge on a private address, such as a GitLab on the same LAN, is
//! allowed by name or by network with CIRRUS_OUTBOUND_ALLOW.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{RequestBuilder, Response, Url, redirect};

use crate::error::Error;

// reqwest's own limit, kept now that the policy is ours
const MAX_REDIRECTS: usize = 10;

/// A request Cirrus wouldn't make, and why, in words for whoever named
/// the address.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct Refused(pub String);

/// Why a guarded request didn't get an answer.
#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error("{0}")]
    Refused(Refused),
    #[error("{0}")]
    Http(reqwest::Error),
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Refused(refused) => Error::Config(refused.0),
            Failure::Http(error) => Error::from(error),
        }
    }
}

/// Which private addresses a tenant may send Cirrus to after all.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Policy {
    // Names, lower-cased. One starting with a dot covers every name
    // under it.
    hosts: Vec<String>,
    // Networks, as an address and how many of its leading bits count
    networks: Vec<(IpAddr, u8)>,
    // This machine's own addresses. Only for tests, whose stand-in
    // servers listen there.
    loopback: bool,
}

impl Policy {
    /// Read a list with commas between: names (`gitlab.lan`), names
    /// with everything under them (`*.corp.example`), addresses and
    /// networks (`10.20.0.0/16`). Anything that's none of those is
    /// left out, and returned so it can be said.
    ///
    /// @param raw
    /// @returns the policy, and the entries it couldn't read
    pub fn parse(raw: &str) -> (Self, Vec<String>) {
        let mut policy = Policy::default();
        let mut unread = Vec::new();
        for entry in raw.split(',').map(str::trim).filter(|entry| !entry.is_empty()) {
            if let Some(network) = parse_network(entry) {
                policy.networks.push(network);
            } else if entry.contains('/') || entry.contains(' ') {
                unread.push(entry.to_string());
            } else if let Some(suffix) = entry.strip_prefix("*.") {
                policy.hosts.push(format!(".{}", suffix.to_lowercase()));
            } else {
                policy.hosts.push(entry.trim_end_matches('.').to_lowercase());
            }
        }
        (policy, unread)
    }

    /// As this policy, also allowing this machine's own addresses.
    pub fn with_loopback(mut self) -> Self {
        self.loopback = true;
        self
    }

    /// Whether a name is allowed whatever it resolves to.
    pub fn allows_host(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.').to_lowercase();
        self.hosts.iter().any(|allowed| match allowed.strip_prefix('.') {
            Some(_) => host.ends_with(allowed.as_str()),
            None => host == *allowed,
        })
    }

    /// Whether an address may be connected to.
    pub fn allows_address(&self, address: IpAddr) -> bool {
        let address = unmapped(address);
        is_public(address)
            || (self.loopback && address.is_loopback())
            || self.networks.iter().any(|network| within(address, *network))
    }
}

fn parse_network(entry: &str) -> Option<(IpAddr, u8)> {
    let (address, bits) = match entry.split_once('/') {
        Some((address, bits)) => (address, Some(bits)),
        None => (entry, None),
    };
    let address: IpAddr = address.parse().ok()?;
    let most = if address.is_ipv4() { 32 } else { 128 };
    let bits = match bits {
        Some(bits) => bits.parse::<u8>().ok().filter(|bits| *bits <= most)?,
        None => most,
    };
    Some((address, bits))
}

fn within(address: IpAddr, (network, bits): (IpAddr, u8)) -> bool {
    let bits = u32::from(bits);
    match (address, network) {
        (IpAddr::V4(address), IpAddr::V4(network)) => {
            let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
            (u32::from(address) & mask) == (u32::from(network) & mask)
        }
        (IpAddr::V6(address), IpAddr::V6(network)) => {
            let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
            (u128::from(address) & mask) == (u128::from(network) & mask)
        }
        _ => false,
    }
}

// An IPv4 address written as an IPv6 one is the IPv4 address, both as
// ::ffff:a.b.c.d and through the well-known NAT64 prefix
fn unmapped(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return IpAddr::V4(v4);
            }
            let segments = v6.segments();
            if segments[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [a, b] = segments[6].to_be_bytes();
                let [c, d] = segments[7].to_be_bytes();
                return IpAddr::V4(Ipv4Addr::new(a, b, c, d));
            }
            address
        }
        IpAddr::V4(_) => address,
    }
}

/// Whether an address is one out on the internet, and not this
/// machine, its link, a private network, or set aside for something
/// else.
///
/// @param address
/// @returns
pub fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(address: Ipv4Addr) -> bool {
    let [a, b, c, _] = address.octets();
    !(address.is_private()
        || address.is_loopback()
        // Where cloud metadata lives, with the rest of the link
        || address.is_link_local()
        || address.is_unspecified()
        || address.is_broadcast()
        || address.is_multicast()
        || address.is_documentation()
        // "This network"
        || a == 0
        // Shared between a provider and its customers, and what mesh
        // networks hand out
        || (a == 100 && (64..128).contains(&b))
        // Protocol assignments
        || (a == 192 && b == 0 && c == 0)
        // Benchmarking
        || (a == 198 && (b == 18 || b == 19))
        // Reserved
        || a >= 240)
}

fn is_public_v6(address: Ipv6Addr) -> bool {
    let first = address.segments()[0];
    !(address.is_loopback()
        || address.is_unspecified()
        || address.is_multicast()
        // Unique local, fc00::/7
        || (first & 0xfe00) == 0xfc00
        // Link local, fe80::/10
        || (first & 0xffc0) == 0xfe80
        // Documentation, 2001:db8::/32
        || (first == 0x2001 && address.segments()[1] == 0xdb8))
}

fn refusal(host: &str, address: IpAddr) -> Refused {
    Refused(format!(
        "{host} is at {address}, which is inside the cluster or on a private network, and Cirrus only connects to \
         public addresses for an application. A cluster admin can allow it by name or network with \
         CIRRUS_OUTBOUND_ALLOW"
    ))
}

/// The addresses of a name that may be connected to.
///
/// @param policy
/// @param host the name that was resolved
/// @param addresses what it resolved to
/// @returns the allowed ones, or why there are none
pub fn permitted(policy: &Policy, host: &str, addresses: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, Refused> {
    if policy.allows_host(host) {
        return Ok(addresses);
    }
    let first = addresses.first().map(SocketAddr::ip);
    let allowed: Vec<SocketAddr> = addresses
        .into_iter()
        .filter(|address| policy.allows_address(address.ip()))
        .collect();
    match (allowed.is_empty(), first) {
        (true, Some(first)) => Err(refusal(host, first)),
        _ => Ok(allowed),
    }
}

/// Why a URL can't be requested without resolving anything: because
/// its host is written as an address, and that address isn't allowed.
///
/// @param policy
/// @param url
/// @returns nothing when the host is a name, or an allowed address
pub fn literal_refusal(policy: &Policy, url: &Url) -> Option<Refused> {
    // An IPv6 address is in brackets in a URL; a name parses as neither
    let host = url.host_str()?;
    let address: IpAddr = host.trim_start_matches('[').trim_end_matches(']').parse().ok()?;
    (!policy.allows_address(address)).then(|| refusal(&address.to_string(), address))
}

static POLICY: OnceLock<Policy> = OnceLock::new();

/// Set what's allowed, once, as Cirrus starts.
///
/// @param policy
pub fn configure(policy: Policy) {
    // A second call would be a second Settings, which there isn't
    let _ = POLICY.set(policy);
}

// What's in force: the configured policy, or nothing allowed. Tests
// run their stand-in forges and registries on this machine.
fn policy() -> &'static Policy {
    POLICY.get_or_init(|| {
        let policy = Policy::default();
        if cfg!(test) { policy.with_loopback() } else { policy }
    })
}

// Resolves with the system's resolver, as reqwest does by default, and
// drops what isn't allowed: by the policy in force, or by one of its
// own, which is how a test holds this machine to the rule too
struct Guarded(Option<Policy>);

impl Resolve for Guarded {
    fn resolve(&self, name: Name) -> Resolving {
        let own = self.0.clone();
        Box::pin(async move {
            let host = name.as_str().to_string();
            let found: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            let allowed = permitted(own.as_ref().unwrap_or_else(|| policy()), &host, found)?;
            Ok(Box::new(allowed.into_iter()) as Addrs)
        })
    }
}

/// A client builder for requests to an address a tenant chose: its
/// names are resolved through the policy, and so is every redirect.
/// Send its requests with `send`, which is what checks an address
/// written out as one.
///
/// @returns
pub fn client() -> reqwest::ClientBuilder {
    guarded_by(None)
}

fn guarded_by(own: Option<Policy>) -> reqwest::ClientBuilder {
    // A client can't be built without one
    crate::install_crypto_provider();
    reqwest::Client::builder()
        .dns_resolver(Arc::new(Guarded(own)))
        .redirect(redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS {
                return attempt.error("too many redirects");
            }
            match literal_refusal(policy(), attempt.url()) {
                Some(refused) => attempt.error(refused),
                None => attempt.follow(),
            }
        }))
}

// A refusal made inside reqwest, by the resolver or on a redirect,
// comes back wrapped in its own error
fn refused_in(error: &reqwest::Error) -> Option<Refused> {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(error) = source {
        if let Some(refused) = error.downcast_ref::<Refused>() {
            return Some(refused.clone());
        }
        source = error.source();
    }
    None
}

/// Send a request made with `client`.
///
/// @param request
/// @returns the answer, or why there wasn't one
pub async fn send(request: RequestBuilder) -> Result<Response, Failure> {
    let (client, request) = request.build_split();
    let request = request.map_err(Failure::Http)?;
    if let Some(refused) = literal_refusal(policy(), request.url()) {
        return Err(Failure::Refused(refused));
    }
    client.execute(request).await.map_err(|error| match refused_in(&error) {
        Some(refused) => Failure::Refused(refused),
        None => Failure::Http(error),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    fn at(text: &str) -> SocketAddr {
        SocketAddr::new(ip(text), 0)
    }

    #[test]
    fn only_public_addresses_are_public() {
        for public in [
            "1.1.1.1",
            "140.82.112.3",
            "2606:4700:4700::1111",
            "100.63.255.255",
            "100.128.0.1",
        ] {
            assert!(is_public(ip(public)), "{public}");
        }
        for private in [
            // A cluster's services and pods, and a LAN
            "10.43.0.1",
            "10.42.3.37",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.10",
            // Cloud metadata
            "169.254.169.254",
            // A mesh network's addresses
            "100.100.0.1",
            "127.0.0.1",
            "0.0.0.0",
            "255.255.255.255",
            "224.0.0.1",
            "240.0.0.1",
            "198.18.0.1",
            "::1",
            "::",
            "fd00::1",
            "fe80::1",
            "ff02::1",
        ] {
            assert!(!is_public(ip(private)), "{private}");
        }
    }

    #[test]
    fn an_ipv4_address_dressed_as_ipv6_is_still_private() {
        let nothing = Policy::default();
        assert!(!nothing.allows_address(ip("::ffff:10.43.0.1")));
        assert!(!nothing.allows_address(ip("::ffff:169.254.169.254")));
        assert!(!nothing.allows_address(ip("64:ff9b::a9fe:a9fe")));
        assert!(nothing.allows_address(ip("::ffff:1.1.1.1")));
    }

    #[test]
    fn reads_names_and_networks() {
        let (policy, unread) =
            Policy::parse(" GitLab.lan , *.corp.example, 10.20.0.0/16, 192.168.1.5, fd12::/16, 10.0.0.0/40, a b");
        assert_eq!(unread, vec!["10.0.0.0/40".to_string(), "a b".to_string()]);

        assert!(policy.allows_host("gitlab.lan"));
        assert!(policy.allows_host("GITLAB.LAN."));
        assert!(!policy.allows_host("notgitlab.lan"));
        assert!(!policy.allows_host("gitlab.lan.evil.example"));
        assert!(policy.allows_host("git.corp.example"));
        assert!(policy.allows_host("a.b.corp.example"));
        // The name itself isn't under itself
        assert!(!policy.allows_host("corp.example"));
        assert!(!policy.allows_host("evilcorp.example"));

        assert!(policy.allows_address(ip("10.20.255.1")));
        assert!(!policy.allows_address(ip("10.21.0.1")));
        assert!(policy.allows_address(ip("192.168.1.5")));
        assert!(!policy.allows_address(ip("192.168.1.6")));
        assert!(policy.allows_address(ip("fd12:1::1")));
        assert!(!policy.allows_address(ip("fd13::1")));
        // Loopback isn't allowed by anything but asking for it
        assert!(!policy.allows_address(ip("127.0.0.1")));
        assert!(policy.with_loopback().allows_address(ip("127.0.0.1")));
    }

    #[test]
    fn nothing_allowed_is_the_default() {
        let (policy, unread) = Policy::parse("");
        assert_eq!(policy, Policy::default());
        assert!(unread.is_empty());
        assert!(!policy.allows_host("forgejo.cc-office.svc.cluster.local"));
    }

    #[test]
    fn a_name_inside_the_cluster_is_refused() {
        let nothing = Policy::default();
        let refused = permitted(&nothing, "forgejo.cc-office.svc.cluster.local", vec![at("10.43.12.7")]).unwrap_err();
        assert!(
            refused
                .0
                .contains("forgejo.cc-office.svc.cluster.local is at 10.43.12.7"),
            "{refused}"
        );
        assert!(refused.0.contains("CIRRUS_OUTBOUND_ALLOW"));

        assert!(permitted(&nothing, "metadata.example", vec![at("169.254.169.254")]).is_err());
        assert_eq!(
            permitted(&nothing, "gitlab.com", vec![at("172.65.251.78")]).unwrap(),
            vec![at("172.65.251.78")]
        );
    }

    #[test]
    fn a_name_with_both_keeps_only_the_public_addresses() {
        let nothing = Policy::default();
        let kept = permitted(&nothing, "both.example", vec![at("10.0.0.1"), at("1.1.1.1"), at("::1")]).unwrap();
        assert_eq!(kept, vec![at("1.1.1.1")]);
    }

    #[test]
    fn an_allowed_name_or_network_gets_through() {
        let (policy, _) = Policy::parse("gitlab.lan, 10.20.0.0/16");
        assert_eq!(
            permitted(&policy, "gitlab.lan", vec![at("192.168.1.9")]).unwrap(),
            vec![at("192.168.1.9")]
        );
        assert_eq!(
            permitted(&policy, "other.lan", vec![at("10.20.3.4")]).unwrap(),
            vec![at("10.20.3.4")]
        );
        assert!(permitted(&policy, "other.lan", vec![at("192.168.1.9")]).is_err());
    }

    #[test]
    fn an_address_written_out_is_checked_without_a_lookup() {
        let nothing = Policy::default();
        let refused = |url: &str| literal_refusal(&nothing, &Url::parse(url).unwrap());
        assert!(refused("http://169.254.169.254/latest/meta-data/").is_some());
        assert!(refused("https://10.43.0.1:6443/api").is_some());
        assert!(refused("http://127.0.0.1:10250/pods").is_some());
        assert!(refused("http://[::1]:8080/").is_some());
        assert!(refused("http://[::ffff:10.0.0.1]/").is_some());
        // Other ways of writing an address are still that address
        assert!(refused("http://2130706433/").is_some());
        assert!(refused("http://0x7f.1/").is_some());
        assert!(refused("https://1.1.1.1/").is_none());
        // Names are the resolver's to check
        assert!(refused("https://gitlab.com/api/v4").is_none());

        let (policy, _) = Policy::parse("10.20.0.0/16");
        assert!(literal_refusal(&policy, &Url::parse("http://10.20.0.5:8080/").unwrap()).is_none());
    }

    #[tokio::test]
    async fn a_request_to_a_private_address_isnt_sent() {
        // Not this machine, which tests are allowed: a cluster address
        let client = client().build().unwrap();
        let failure = send(client.get("http://10.43.0.1:6443/version")).await.unwrap_err();
        let Failure::Refused(refused) = failure else {
            panic!("expected a refusal, got {failure}");
        };
        assert!(refused.0.contains("10.43.0.1"), "{refused}");

        // And as Cirrus's own error, it's the tenant's to fix
        let error: Error = Failure::Refused(refused).into();
        assert!(matches!(error, Error::Config(_)));
    }

    #[tokio::test]
    async fn a_redirect_to_a_private_address_isnt_followed() {
        use wiremock::matchers::any;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        Mock::given(any())
            .respond_with(ResponseTemplate::new(302).insert_header("Location", "http://169.254.169.254/latest/"))
            .mount(&server)
            .await;

        let client = client().build().unwrap();
        let failure = send(client.get(server.uri())).await.unwrap_err();
        let Failure::Refused(refused) = failure else {
            panic!("expected a refusal, got {failure}");
        };
        assert!(refused.0.contains("169.254.169.254"), "{refused}");
    }

    #[tokio::test]
    async fn a_name_resolving_inside_isnt_connected_to() {
        use wiremock::matchers::any;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        // Something really listening, which a request that got through
        // would reach
        let server = MockServer::start().await;
        Mock::given(any())
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        let port = server.address().port();
        let url = format!("http://localhost:{port}/");

        // "localhost" is this machine, which the test policy allows,
        // so this client is held to nothing being allowed instead
        let strict = guarded_by(Some(Policy::default())).build().unwrap();
        let failure = send(strict.get(&url)).await.unwrap_err();
        let Failure::Refused(refused) = failure else {
            panic!("expected a refusal, got {failure}");
        };
        assert!(refused.0.starts_with("localhost is at "), "{refused}");
        assert!(server.received_requests().await.unwrap().is_empty());

        // And the same request is made when the name is allowed
        let (allowing, _) = Policy::parse("localhost");
        let allowed = guarded_by(Some(allowing)).build().unwrap();
        assert!(send(allowed.get(&url)).await.unwrap().status().is_success());
    }
}
