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

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::ResourceRequirements;
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;

use crate::crd::{GpuVendor, WebApplication};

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
