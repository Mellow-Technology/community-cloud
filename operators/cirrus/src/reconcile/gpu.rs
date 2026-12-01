//! @file
//! An application's GPUs.
//!
//! The installer sets GPU nodes up per vendor (installer/README.md,
//! "NVIDIA GPUs" and "AMD GPUs"): each vendor's device plugin offers
//! its cards as an extended resource, and a pod asking for one with a
//! limit is scheduled onto a node that has one free. That's all the
//! placing there is: no taint keeps other pods off GPU nodes, and none
//! needs tolerating.
//!
//! NVIDIA's pods need the nvidia RuntimeClass too, since K3s doesn't
//! make it the default runtime, and without it a pod is given a card
//! and can't see it. AMD's need nothing more: the plugin passes the
//! card's device nodes in.
//!
//! Only the Deployment's pods get cards. Migrations run with the new
//! image while the old one still holds its card, and asking for another
//! could keep them waiting for one that's never free.
//!
//! A volume on a node's disk holds the application to that node, so
//! cards on any other node are no use to it. Asking for a card when a
//! volume is on a node without that kind is refused before the rollout
//! (`volume_problem`): otherwise the old pods, replaced rather than
//! rolled since there's a volume, would be stopped for new ones that
//! can never be scheduled.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::{Node, ResourceRequirements};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use kube::api::{Api, ListParams};

use super::Context;
use crate::crd::{GpuVendor, VolumeStatus, WebApplication};
use crate::error::Result;

// The device plugin's time-slicing refuses more than one of these, as
// the installer configures it (NvidiaDevicePlugin.values.yaml)
const NVIDIA_MAX: i32 = 1;

/// What's wrong with the GPUs it asks for, if anything.
pub fn check(app: &WebApplication) -> Option<String> {
    let gpu = app.spec.gpu.as_ref()?;
    if gpu.count < 1 {
        return Some("spec.gpu.count has to be 1 or more; take spec.gpu off for none".to_string());
    }
    if gpu.vendor == GpuVendor::Nvidia && gpu.count > NVIDIA_MAX {
        return Some(format!(
            "spec.gpu.count is {}, but NVIDIA cards are shared by time-slicing, where a second nvidia.com/gpu is only another turn on the same card, so the device plugin refuses more than one",
            gpu.count
        ));
    }
    None
}

/// Why the cards it asks for can't be given to it where its volumes
/// are, if they can't: a volume already on a node that has no card of
/// that kind. Volumes not made yet go wherever its pod is scheduled,
/// which will be a node with one.
pub async fn volume_problem(ctx: &Context, app: &WebApplication, placed: &[VolumeStatus]) -> Result<Option<String>> {
    let Some(gpu) = app.spec.gpu.as_ref() else {
        return Ok(None);
    };
    if placed.iter().all(|volume| volume.node.is_none()) {
        return Ok(None);
    }
    let nodes = Api::<Node>::all(ctx.client.clone())
        .list(&ListParams::default())
        .await?;
    let with_cards: Vec<String> = nodes
        .items
        .iter()
        .filter(|node| has_cards(node, gpu.vendor))
        .filter_map(|node| node.metadata.name.clone())
        .collect();
    Ok(placed.iter().find_map(|volume| {
        let node = volume.node.as_deref()?;
        (!with_cards.iter().any(|each| each == node)).then(|| misplaced(gpu.vendor, &volume.name, node, &with_cards))
    }))
}

/// Whether a node's device plugin offers cards of this vendor.
pub fn has_cards(node: &Node, vendor: GpuVendor) -> bool {
    node.status
        .as_ref()
        .and_then(|status| status.allocatable.as_ref())
        .and_then(|allocatable| allocatable.get(vendor.resource()))
        .and_then(|quantity| quantity.0.parse::<i64>().ok())
        .is_some_and(|cards| cards > 0)
}

/// A volume on a node without the cards asked for, said for a person
/// to act on.
pub fn misplaced(vendor: GpuVendor, volume: &str, node: &str, with_cards: &[String]) -> String {
    let kind = match vendor {
        GpuVendor::Nvidia => "NVIDIA",
        GpuVendor::Amd => "AMD",
    };
    let elsewhere = match with_cards {
        [] => "and no node has one".to_string(),
        [only] => format!("and only {only} has one"),
        [rest @ .., last] => format!("and {} and {last} have them", rest.join(", ")),
    };
    format!(
        "spec.gpu asks for an {kind} card, but the volume {volume} is on {node}, which has none, {elsewhere}. A volume can't leave its node, so its pods can only run on {node}: move the volume's data to one of those first, or take spec.gpu off. Nothing was changed, so what's running keeps running"
    )
}

/// The container's resources with its cards added as limits, which is
/// all an extended resource takes: its request is the same.
pub fn with_gpus(app: &WebApplication, mut resources: ResourceRequirements) -> ResourceRequirements {
    let Some(gpu) = &app.spec.gpu else {
        return resources;
    };
    resources
        .limits
        .get_or_insert_with(BTreeMap::new)
        .insert(gpu.vendor.resource().to_string(), Quantity(gpu.count.to_string()));
    resources
}

/// The RuntimeClass its pods need, if its GPUs need one.
pub fn runtime_class(app: &WebApplication) -> Option<String> {
    app.spec
        .gpu
        .as_ref()
        .and_then(|gpu| gpu.vendor.runtime_class())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::GpuSpec;
    use crate::reconcile::tests::app;

    fn with(vendor: GpuVendor, count: i32) -> WebApplication {
        let mut app = app();
        app.spec.gpu = Some(GpuSpec { vendor, count });
        app
    }

    #[test]
    fn a_volume_on_a_node_without_the_cards_is_said_with_where_they_are() {
        let problem = misplaced(
            GpuVendor::Nvidia,
            "data",
            "cleverswing",
            &["guandi".to_string(), "mamoru-bkk".to_string()],
        );
        assert!(problem.contains("the volume data is on cleverswing, which has none"));
        assert!(problem.contains("guandi and mamoru-bkk have them"));
        assert!(misplaced(GpuVendor::Amd, "data", "a", &["b".to_string()]).contains("only b has one"));
        assert!(misplaced(GpuVendor::Amd, "data", "a", &[]).contains("no node has one"));
    }

    #[test]
    fn a_node_has_cards_when_its_plugin_offers_some() {
        let node = |allocatable: &[(&str, &str)]| Node {
            status: Some(k8s_openapi::api::core::v1::NodeStatus {
                allocatable: Some(
                    allocatable
                        .iter()
                        .map(|(key, value)| (key.to_string(), Quantity(value.to_string())))
                        .collect(),
                ),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(has_cards(&node(&[("nvidia.com/gpu", "4")]), GpuVendor::Nvidia));
        assert!(!has_cards(&node(&[("nvidia.com/gpu", "0")]), GpuVendor::Nvidia));
        assert!(!has_cards(&node(&[("amd.com/gpu", "1")]), GpuVendor::Nvidia));
        assert!(!has_cards(&Node::default(), GpuVendor::Amd));
    }

    #[test]
    fn leaves_an_application_without_one_alone() {
        let resources = ResourceRequirements::default();
        assert_eq!(with_gpus(&app(), resources.clone()), resources);
        assert_eq!(runtime_class(&app()), None);
        assert_eq!(check(&app()), None);
    }

    #[test]
    fn gives_nvidia_its_runtime_and_a_card() {
        let app = with(GpuVendor::Nvidia, 1);
        let limits = with_gpus(&app, ResourceRequirements::default()).limits.unwrap();
        assert_eq!(limits["nvidia.com/gpu"].0, "1");
        assert_eq!(runtime_class(&app).as_deref(), Some("nvidia"));
        assert_eq!(check(&app), None);
    }

    #[test]
    fn gives_amd_cards_without_a_runtime() {
        let app = with(GpuVendor::Amd, 2);
        let limits = with_gpus(&app, ResourceRequirements::default()).limits.unwrap();
        assert_eq!(limits["amd.com/gpu"].0, "2");
        assert_eq!(runtime_class(&app), None);
        assert_eq!(check(&app), None);
    }

    #[test]
    fn keeps_the_memory_it_was_given() {
        let memory = BTreeMap::from([("memory".to_string(), Quantity("1Gi".into()))]);
        let resources = ResourceRequirements {
            limits: Some(memory),
            ..Default::default()
        };
        let limits = with_gpus(&with(GpuVendor::Amd, 1), resources).limits.unwrap();
        assert_eq!(limits["memory"].0, "1Gi");
        assert_eq!(limits["amd.com/gpu"].0, "1");
    }

    #[test]
    fn refuses_more_than_one_time_sliced_nvidia_card() {
        let problem = check(&with(GpuVendor::Nvidia, 2)).unwrap();
        assert!(problem.contains("time-slicing"), "{problem}");
    }

    #[test]
    fn refuses_none() {
        assert!(check(&with(GpuVendor::Amd, 0)).is_some());
    }
}
