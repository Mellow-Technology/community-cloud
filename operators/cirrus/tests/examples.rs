//! Every resource of Cirrus's in examples/ has to be one the operator
//! can read, so the examples can't drift from the CRDs the way
//! hand-written documentation does.

use cirrus::crd::WebApplication;
use cirrus::dns::DnsProvider;
use cirrus::offerings::ServiceOffering;
use cirrus::organizations::{Organization, OrganizationAgent, OrganizationPlan, agents, pool};
use cirrus::settings::Settings;
use serde::Deserialize;

#[test]
fn examples_deserialize() {
    let directory = concat!(env!("CARGO_MANIFEST_DIR"), "/examples");
    let mut found = 0;
    for entry in std::fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let text = std::fs::read_to_string(&path).unwrap();
        for document in serde_yaml::Deserializer::from_str(&text) {
            let value = serde_yaml::Value::deserialize(document).unwrap();
            if value["kind"].as_str() == Some("DnsProvider") {
                let dns: DnsProvider =
                    serde_yaml::from_value(value).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
                assert!(dns.problems().is_empty(), "{}", path.display());
                continue;
            }
            if value["kind"].as_str() == Some("ServiceOffering") {
                let offering: ServiceOffering =
                    serde_yaml::from_value(value).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
                assert!(!offering.spec.title.is_empty(), "{}", path.display());
                continue;
            }
            if value["kind"].as_str() == Some("OrganizationPlan") {
                let plan: OrganizationPlan =
                    serde_yaml::from_value(value).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
                assert!(
                    pool::limits(None, Some(&plan.spec.limits)).is_ok(),
                    "{}",
                    path.display()
                );
                assert!(pool::container_defaults(plan.spec.container_defaults.as_ref()).is_ok());
                continue;
            }
            if value["kind"].as_str() == Some("Organization") {
                let organization: Organization =
                    serde_yaml::from_value(value).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
                assert!(
                    organization.problems(&Settings::default()).is_empty(),
                    "{}",
                    path.display()
                );
                continue;
            }
            if value["kind"].as_str() == Some("OrganizationAgent") {
                let agent: OrganizationAgent =
                    serde_yaml::from_value(value).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
                assert!(
                    agents::is_name(agent.metadata.name.as_deref().unwrap_or_default()),
                    "{}",
                    path.display()
                );
                // Where Cirrus looks for the agents of the example organization
                assert_eq!(agent.metadata.namespace.as_deref(), Some("cirrus-org-acme"));
                continue;
            }
            if value["kind"].as_str() != Some("WebApplication") {
                continue;
            }
            let app: WebApplication =
                serde_yaml::from_value(value).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            assert!(!app.spec.image.repository.is_empty(), "{}", path.display());
            found += 1;
        }
    }
    assert!(found >= 3, "expected the three examples, found {found}");
}
