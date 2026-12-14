//! @file
//! Looking up the TXT record that proves a domain.
//!
//! Asked of the resolvers the pod has, which on a cluster is CoreDNS
//! and whatever it forwards to, unless CIRRUS_DNS_RESOLVERS names
//! others. Nothing a tenant can make in the cluster puts a TXT record
//! in that answer: the name asked for is the tenant's domain out in the
//! world, always with its final dot, so the cluster's search domains
//! are never tried and a Service can't stand in for it.
//!
//! Nothing is cached here. A record is looked for minutes apart at
//! most, and a stale "no" would only make someone who has just added
//! theirs wait longer.
//!
//! An answer is one of three things, and they're kept apart because
//! only one of them is evidence: the record is there, the DNS says
//! it isn't, or the DNS couldn't be asked. A resolver timing out must
//! never look like a record being taken away.

use std::net::SocketAddr;
use std::time::Duration;

use hickory_resolver::TokioResolver;
use hickory_resolver::config::{ConnectionConfig, NameServerConfig, ResolverConfig};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::net::{DnsError, NetError};
use hickory_resolver::proto::rr::RData;

use super::VALUE_PREFIX;

// A resolver that hasn't answered in this long isn't going to, and a
// reconcile shouldn't wait on it
const TIMEOUT: Duration = Duration::from_secs(5);

/// What the DNS said about a name's TXT records.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Txt {
    /// The values there, each record's strings joined as DNS means
    /// them to be
    Records(Vec<String>),
    /// The DNS answered, and there are none
    Absent,
    /// It couldn't be asked, and why
    Failed(String),
}

/// What an answer says about the value being looked for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Proof {
    Found,
    /// The DNS answered without it. `other` is a verification value
    /// that is there, if one is: another namespace's, or an old one.
    Missing {
        other: bool,
    },
    Unknown(String),
}

/// Whether an answer has the value.
pub fn proof(answer: &Txt, expected: &str) -> Proof {
    match answer {
        Txt::Records(values) if values.iter().any(|value| value.trim() == expected) => Proof::Found,
        Txt::Records(values) => Proof::Missing {
            other: values.iter().any(|value| value.trim().starts_with(VALUE_PREFIX)),
        },
        Txt::Absent => Proof::Missing { other: false },
        Txt::Failed(why) => Proof::Unknown(why.clone()),
    }
}

/// Something that can be asked for TXT records.
#[derive(Clone)]
pub struct Resolver {
    inner: TokioResolver,
}

impl Resolver {
    /// A resolver asking `servers`, or the pod's own when there are
    /// none.
    pub fn new(servers: &[SocketAddr]) -> Result<Self, String> {
        let mut builder = if servers.is_empty() {
            TokioResolver::builder_tokio().map_err(|error| error.to_string())?
        } else {
            // UDP, and TCP for an answer too long for it
            let server = |address: &SocketAddr| {
                let mut connections = vec![ConnectionConfig::udp(), ConnectionConfig::tcp()];
                for connection in &mut connections {
                    connection.port = address.port();
                }
                NameServerConfig::new(address.ip(), true, connections)
            };
            let config = ResolverConfig::from_name_servers(servers.iter().map(server).collect());
            TokioResolver::builder_with_config(config, TokioRuntimeProvider::default())
        };
        let options = builder.options_mut();
        options.cache_size = 0;
        options.timeout = TIMEOUT;
        options.attempts = 2;
        let inner = builder.build().map_err(|error| error.to_string())?;
        Ok(Self { inner })
    }

    /// The TXT records at `name`.
    pub async fn txt(&self, name: &str) -> Txt {
        // The final dot makes it the whole name, so no search domain
        // is put after it
        let absolute = format!("{}.", name.trim_end_matches('.'));
        match self.inner.txt_lookup(absolute).await {
            Ok(found) => Txt::Records(
                found
                    .answers()
                    .iter()
                    .filter_map(|record| match &record.data {
                        RData::TXT(txt) => Some(
                            txt.txt_data
                                .iter()
                                .map(|part| String::from_utf8_lossy(part).into_owned())
                                .collect::<String>(),
                        ),
                        _ => None,
                    })
                    .collect(),
            ),
            Err(NetError::Dns(DnsError::NoRecordsFound(_))) => Txt::Absent,
            Err(error) => Txt::Failed(error.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_value_among_other_records_is_proof() {
        let expected = "community-cloud-verification=abc";
        let answer = Txt::Records(vec!["v=spf1 -all".into(), format!(" {expected} ")]);
        assert_eq!(proof(&answer, expected), Proof::Found);
    }

    #[test]
    fn a_different_verification_value_is_said_to_be_there() {
        let expected = "community-cloud-verification=abc";
        let theirs = Txt::Records(vec!["community-cloud-verification=other".into()]);
        assert_eq!(proof(&theirs, expected), Proof::Missing { other: true });
        let unrelated = Txt::Records(vec!["v=spf1 -all".into()]);
        assert_eq!(proof(&unrelated, expected), Proof::Missing { other: false });
        assert_eq!(proof(&Txt::Absent, expected), Proof::Missing { other: false });
    }

    #[test]
    fn a_value_that_only_starts_the_same_isnt_proof() {
        let answer = Txt::Records(vec!["community-cloud-verification=abcdef".into()]);
        assert_eq!(
            proof(&answer, "community-cloud-verification=abc"),
            Proof::Missing { other: true }
        );
    }

    #[test]
    fn not_being_able_to_ask_proves_nothing_either_way() {
        assert_eq!(
            proof(&Txt::Failed("timed out".into()), "x"),
            Proof::Unknown("timed out".into())
        );
    }
}
