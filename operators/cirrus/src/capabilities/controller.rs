//! @file
//! Keeps every namespace's `cirrus-capabilities` ConfigMap current.
//!
//! It looks again when a namespace changes, since its labels are what
//! let it in to the Gateway and SeaweedFS, when its shared values do,
//! when an offering it lists does, and every few minutes,
//! which is what notices an operator being installed, a quota filling
//! up or an offering being shared, without watching all of them.
//!
//! Whether a service is installed is found by listing its kind, which
//! Cirrus may already do: a 404 means the CRD isn't there. The
//! Kubernetes system namespaces are left out, since nothing is deployed
//! to them through Cirrus.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use k8s_openapi::api::core::v1::{ConfigMap, Namespace, Node, Pod, ResourceQuota, Secret};
use k8s_openapi::api::networking::v1::NetworkPolicy;
use k8s_openapi::api::storage::v1::StorageClass;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
use kube::api::{Api, ListParams, Patch, PatchParams};
use kube::runtime::controller::{Action, Controller};
use kube::runtime::reflector::ObjectRef;
use kube::runtime::watcher;
use kube::{Client, ResourceExt};
use serde_json::json;

use super::{
    CONFIG_MAP, Facts, KEY, NodeGpus, Offering, cilium_policy_limits_egress, decide, network_policy_limits_egress,
};
use crate::conditions::READY;
use crate::crd::GpuVendor;
use crate::error::{Error, Result};
use crate::offerings::{ServiceOffering, may_connect};
use crate::reconcile::bucket::BUCKETS_LABEL;
use crate::reconcile::environment::SHARED;
use crate::reconcile::network::{GATEWAY_LABEL, GATEWAY_LABEL_VALUE};
use crate::reconcile::region::REGION_LABEL;
use crate::reconcile::volumes::bytes;
use crate::resources::{self, BUCKET, FIELD_MANAGER, Kind, POSTGRES_CLUSTER, VHOST};
use crate::settings::Settings;

// How often a namespace is looked at again on its own
const REQUEUE: Duration = Duration::from_secs(180);

// And while it isn't closed as it should be: Cilium can take longer to
// answer than isolation.rs waits, and until it has, the namespace is
// reported as failed.
const REQUEUE_UNSETTLED: Duration = Duration::from_secs(15);

const RABBITMQ_CLUSTER: Kind = Kind {
    group: "rabbitmq.com",
    version: "v1beta1",
    kind: "RabbitmqCluster",
    plural: "rabbitmqclusters",
    service: "the RabbitMQ cluster operator",
};
const CILIUM_POLICY: Kind = Kind {
    group: "cilium.io",
    version: "v2",
    kind: "CiliumNetworkPolicy",
    plural: "ciliumnetworkpolicies",
    service: "Cilium",
};
const CILIUM_CLUSTER_POLICY: Kind = Kind {
    group: "cilium.io",
    version: "v2",
    kind: "CiliumClusterwideNetworkPolicy",
    plural: "ciliumclusterwidenetworkpolicies",
    service: "Cilium",
};

// How long the cluster's GPUs, read once for every namespace, are
// trusted before they're read again. They're the same for every
// namespace, and reading them is a list of the nodes and of the pods on
// the GPU nodes: done for each of a few dozen namespaces at once, as
// they all are when Cirrus starts, that was enough to run it out of
// memory.
const GPU_SNAPSHOT_AGE: Duration = Duration::from_secs(60);

pub struct Context {
    pub client: Client,
    pub settings: Settings,
    // The cluster's GPUs as last read, and when. Behind a lock, so the
    // namespaces wanting them at once wait for one read rather than
    // each making their own.
    gpus: tokio::sync::Mutex<Option<(Instant, GpuSnapshot)>>,
}

/// The cluster's GPUs: what the nodes offer, and what pods hold.
#[derive(Clone, Debug, Default)]
struct GpuSnapshot {
    nodes: Option<Vec<NodeGpus>>,
    in_use: Vec<(GpuVendor, i64)>,
    /// Each node's TopoLVM device classes, read with the GPUs
    disks: Vec<(String, Vec<String>)>,
}

pub async fn run(client: Client, settings: Settings) {
    let namespaces = Api::<Namespace>::all(client.clone());
    let context = Arc::new(Context {
        client,
        settings,
        gpus: tokio::sync::Mutex::new(None),
    });
    // Only the shared values' ConfigMap and Secret, by name
    let shared = || watcher::Config::default().fields(&format!("metadata.name={SHARED}"));
    let gitlab_runner = watcher::Config::default().fields(&format!(
        "metadata.name={}",
        crate::forge::gitlab_builder::RUNNER_SECRET
    ));
    let namespace_of = |namespace: Option<String>| namespace.map(|name| ObjectRef::<Namespace>::new(&name));
    Controller::new(namespaces, watcher::Config::default())
        .watches(Api::<ConfigMap>::all(context.client.clone()), shared(), move |config| {
            namespace_of(config.metadata.namespace)
        })
        .watches(Api::<Secret>::all(context.client.clone()), shared(), move |secret| {
            namespace_of(secret.metadata.namespace)
        })
        // A GitLab runner's token given, changed or taken away, so the
        // namespace's builder follows without waiting
        .watches(
            Api::<Secret>::all(context.client.clone()),
            gitlab_runner,
            move |secret| namespace_of(secret.metadata.namespace),
        )
        // An offering made, changed or gone: its own namespace and those
        // it's shared with, so an application offered a moment ago is
        // listed before anyone tries to connect to it. A namespace it
        // stops being shared with catches up on its next look.
        .watches(
            Api::<ServiceOffering>::all(context.client.clone()),
            watcher::Config::default(),
            |offering| offered_to(&offering),
        )
        // A domain proved or lapsed, so what the namespace may serve
        // is right before anyone picks a hostname
        .watches(
            Api::<crate::domains::Domain>::all(context.client.clone()),
            watcher::Config::default(),
            move |domain| namespace_of(domain.metadata.namespace),
        )
        .shutdown_on_signal()
        .run(reconcile, error_policy, context)
        .for_each(|result| async move {
            if let Err(error) = result {
                tracing::warn!(%error, "capabilities reconcile failed");
            }
        })
        .await;
}

fn error_policy(_namespace: Arc<Namespace>, error: &Error, _ctx: Arc<Context>) -> Action {
    tracing::warn!(%error, "will retry");
    Action::requeue(Duration::from_secs(60))
}

/// The namespaces an offering is listed in: its own, and those it's
/// shared with.
pub fn offered_to(offering: &ServiceOffering) -> Vec<ObjectRef<Namespace>> {
    offering
        .namespace()
        .into_iter()
        .chain(offering.spec.share_with.iter().cloned())
        .map(|name| ObjectRef::<Namespace>::new(&name))
        .collect()
}

/// Whether a namespace is one of Kubernetes's own.
pub fn is_system(name: &str) -> bool {
    matches!(name, "kube-system" | "kube-public" | "kube-node-lease")
}

async fn reconcile(namespace: Arc<Namespace>, ctx: Arc<Context>) -> Result<Action> {
    let name = namespace.name_any();
    // A builder's namespace is Cirrus's own, not one people work in,
    // and so is the one an organization's agents are kept in
    if is_system(&name)
        || namespace.metadata.deletion_timestamp.is_some()
        || crate::forge::builder::is_builds_namespace(namespace.metadata.labels.as_ref())
        || crate::organizations::agents::is_agents_namespace(namespace.metadata.labels.as_ref())
    {
        return Ok(Action::await_change());
    }
    let facts = gather(&ctx, &namespace).await?;
    let mut capabilities = decide(&facts);
    // Set up here rather than in a controller of its own, since it's
    // the namespace's, and its outcome is part of what it can do
    if crate::forge::provision::wanted(namespace.metadata.labels.as_ref()) {
        capabilities.forge = Some(crate::forge::provision::ensure(&ctx.client, &ctx.settings, &name).await);
    }
    capabilities.gitlab_builder = crate::forge::gitlab_builder::ensure(&ctx.client, &ctx.settings, &name).await;
    // Closed to the other namespaces, or left open and why
    capabilities.isolation =
        Some(crate::isolation::ensure(&ctx.client, &ctx.settings, &name, namespace.labels()).await);
    // What it may serve. Read-only here, and not worth failing the
    // whole report over: the hostnames themselves are decided, strictly,
    // when an application is reconciled.
    capabilities.domains = match crate::domains::controller::grants(&ctx.client).await {
        Ok(grants) => Some(super::Domains {
            ownership: ctx.settings.hostname_ownership.as_str().to_string(),
            held: super::held_domains(&grants, &name),
        }),
        Err(error) => {
            tracing::warn!(namespace = %name, %error, "couldn't read who holds which domain");
            None
        }
    };
    let unsettled = capabilities
        .isolation
        .as_ref()
        .is_some_and(|isolation| isolation.state == crate::isolation::IsolationState::Failed);
    write(&ctx.client, &name, &capabilities).await?;
    Ok(Action::requeue(if unsettled { REQUEUE_UNSETTLED } else { REQUEUE }))
}

/// Whether a kind's CRD is installed: listing it works, or is a 404.
async fn installed(client: &Client, kind: &Kind, namespace: &str) -> Result<bool> {
    match kind.api(client, namespace).list(&ListParams::default().limit(1)).await {
        Ok(_) => Ok(true),
        Err(error) if resources::is_not_found(&error) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Whether an object of a kind is there, false too when its CRD isn't.
async fn exists(client: &Client, kind: &Kind, namespace: &str, name: &str) -> Result<bool> {
    match kind.api(client, namespace).get_opt(name).await {
        Ok(found) => Ok(found.is_some()),
        Err(error) if resources::is_not_found(&error) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// The room left under a namespace's storage quotas, the tightest of
/// them, or nothing when none limits storage.
pub fn storage_room(quotas: &[ResourceQuota]) -> Option<f64> {
    quotas
        .iter()
        .filter_map(|quota| {
            let hard = quota.status.as_ref()?.hard.as_ref()?.get("requests.storage")?;
            let used = quota
                .status
                .as_ref()?
                .used
                .as_ref()
                .and_then(|used| used.get("requests.storage"))
                .and_then(|used| bytes(&used.0))
                .unwrap_or(0.0);
            Some(bytes(&hard.0)? - used)
        })
        .reduce(f64::min)
}

/// The cluster's GPUs, read at most once a minute for every namespace.
async fn gpu_snapshot(ctx: &Context) -> Result<GpuSnapshot> {
    let mut cached = ctx.gpus.lock().await;
    if let Some((read_at, snapshot)) = cached.as_ref()
        && read_at.elapsed() < GPU_SNAPSHOT_AGE
    {
        return Ok(snapshot.clone());
    }
    let snapshot = read_gpus(&ctx.client).await?;
    *cached = Some((Instant::now(), snapshot.clone()));
    Ok(snapshot)
}

/// What each node's device plugins offer, and what the pods on those
/// nodes hold. Nothing is offered when Cirrus may not list nodes, as an
/// install from before it needed to can't. Only the GPU nodes' pods are
/// listed, and none when no node offers a GPU: a list of every pod in
/// the cluster is megabytes.
async fn read_gpus(client: &Client) -> Result<GpuSnapshot> {
    let nodes = match Api::<Node>::all(client.clone()).list(&ListParams::default()).await {
        Ok(nodes) => nodes.items,
        Err(kube::Error::Api(status)) if status.code == 403 => return Ok(GpuSnapshot::default()),
        Err(error) => return Err(error.into()),
    };
    let mut offered = Vec::new();
    let mut gpu_nodes = Vec::new();
    let disks = nodes
        .iter()
        .map(|node| {
            let classes = node
                .labels()
                .get("storage.community-cloud.technology/classes")
                .map(|classes| classes.split('.').map(str::to_string).collect())
                .unwrap_or_default();
            (node.name_any(), classes)
        })
        .collect();
    for node in &nodes {
        let gpus = gpus_on(node);
        if gpus.iter().any(|each| each.cards > 0) {
            gpu_nodes.push(node.name_any());
        }
        offered.extend(gpus);
    }

    let pods = Api::<Pod>::all(client.clone());
    let mut in_use = Vec::new();
    for node in gpu_nodes {
        let on_node = pods
            .list(&ListParams::default().fields(&format!(
                "spec.nodeName={node},status.phase!=Succeeded,status.phase!=Failed"
            )))
            .await?;
        in_use.extend(on_node.items.iter().flat_map(gpus_held));
    }
    Ok(GpuSnapshot {
        nodes: Some(offered),
        in_use,
        disks,
    })
}

/// A node's GPUs, by vendor, from what it can allocate.
pub fn gpus_on(node: &Node) -> Vec<NodeGpus> {
    let allocatable = node.status.as_ref().and_then(|status| status.allocatable.as_ref());
    let region = node.labels().get(REGION_LABEL).cloned();
    [GpuVendor::Nvidia, GpuVendor::Amd]
        .into_iter()
        .filter_map(|vendor| {
            let cards = allocatable?.get(vendor.resource())?.0.parse::<i64>().ok()?;
            Some(NodeGpus {
                node: node.name_any(),
                vendor,
                cards,
                region: region.clone(),
            })
        })
        .collect()
}

/// The GPUs a pod holds: those its containers are limited to, once
/// it's on a node. A pod waiting to be scheduled holds none yet.
pub fn gpus_held(pod: &Pod) -> Vec<(GpuVendor, i64)> {
    let Some(spec) = pod.spec.as_ref().filter(|spec| spec.node_name.is_some()) else {
        return Vec::new();
    };
    [GpuVendor::Nvidia, GpuVendor::Amd]
        .into_iter()
        .filter_map(|vendor| {
            let held: i64 = spec
                .containers
                .iter()
                .filter_map(|container| container.resources.as_ref()?.limits.as_ref()?.get(vendor.resource()))
                .filter_map(|quantity| quantity.0.parse::<i64>().ok())
                .sum();
            (held > 0).then_some((vendor, held))
        })
        .collect()
}

async fn gather(ctx: &Context, namespace: &Namespace) -> Result<Facts> {
    let client = &ctx.client;
    let gpus = gpu_snapshot(ctx).await?;
    let settings = &ctx.settings;
    let name = namespace.name_any();
    let labels = namespace.labels();

    let quotas = Api::<ResourceQuota>::namespaced(client.clone(), &name)
        .list(&ListParams::default())
        .await?
        .items;
    let storage_classes = Api::<StorageClass>::all(client.clone())
        .list(&ListParams::default())
        .await?
        .items
        .iter()
        .map(ResourceExt::name_any)
        .collect();

    let mut egress_policies: Vec<String> = Api::<NetworkPolicy>::namespaced(client.clone(), &name)
        .list(&ListParams::default())
        .await?
        .items
        .iter()
        .filter(|policy| network_policy_limits_egress(&json!(policy)))
        .map(|policy| format!("NetworkPolicy/{}", policy.name_any()))
        .collect();
    egress_policies.extend(
        cilium_policies(client, &CILIUM_POLICY, &name)
            .await?
            .into_iter()
            .map(|policy| format!("CiliumNetworkPolicy/{policy}")),
    );
    let cluster_egress_policies = cilium_policies(client, &CILIUM_CLUSTER_POLICY, "")
        .await?
        .into_iter()
        .map(|policy| format!("CiliumClusterwideNetworkPolicy/{policy}"))
        .collect();

    let offerings = Api::<ServiceOffering>::all(client.clone())
        .list(&ListParams::default())
        .await?
        .items
        .into_iter()
        .filter_map(|offering| {
            let offering_namespace = offering.namespace()?;
            if !may_connect(&offering_namespace, &offering.spec.share_with, &name) {
                return None;
            }
            let ready = offering
                .status
                .as_ref()
                .is_some_and(|status| status.conditions.iter().any(|c| c.type_ == READY && c.status == "True"));
            Some(Offering {
                name: offering.name_any(),
                namespace: offering_namespace,
                title: offering.spec.title.clone(),
                description: offering.spec.description.clone(),
                protocol: offering.spec.protocol.name().to_string(),
                apis: offering.spec.apis.iter().map(|api| api.name.clone()).collect(),
                ready,
            })
        })
        .collect();

    Ok(Facts {
        namespace: name.clone(),
        postgres_installed: installed(client, &POSTGRES_CLUSTER, &name).await?,
        rabbitmq_topology_installed: installed(client, &VHOST, &settings.services_namespace).await?,
        buckets_installed: installed(client, &BUCKET, &name).await?,
        rabbitmq_cluster_present: exists(
            client,
            &RABBITMQ_CLUSTER,
            &settings.services_namespace,
            &settings.rabbitmq_cluster,
        )
        .await?,
        rabbitmq_cluster_name: settings.rabbitmq_cluster.clone(),
        rabbitmq_namespace: settings.services_namespace.clone(),
        postgres_running: exists(client, &POSTGRES_CLUSTER, &name, &settings.postgres_cluster).await?,
        postgres_storage: settings.postgres_storage_size.clone(),
        storage_room: storage_room(&quotas),
        gateway_label: labels
            .get(GATEWAY_LABEL)
            .is_some_and(|value| value == GATEWAY_LABEL_VALUE),
        buckets_label: labels.get(BUCKETS_LABEL).is_some_and(|value| value == "true"),
        storage_classes,
        egress_policies,
        cluster_egress_policies,
        offerings,
        shared_plain: Api::<ConfigMap>::namespaced(client.clone(), &name)
            .get_opt(SHARED)
            .await?
            .and_then(|config| config.data)
            .unwrap_or_default(),
        // Names only: the values aren't read
        shared_secret: Api::<Secret>::namespaced(client.clone(), &name)
            .get_opt(SHARED)
            .await?
            .and_then(|secret| secret.data)
            .map(|data| data.into_keys().collect())
            .unwrap_or_default(),
        gpus: gpus.nodes,
        gpus_in_use: gpus.in_use,
        disk_nodes: gpus.disks,
    })
}

/// The Cilium policies of a kind that limit egress, by name; none when
/// Cilium isn't there. An empty namespace means cluster-wide.
async fn cilium_policies(client: &Client, kind: &Kind, namespace: &str) -> Result<Vec<String>> {
    let api = if namespace.is_empty() {
        Api::all_with(client.clone(), &kind.api_resource())
    } else {
        kind.api(client, namespace)
    };
    match api.list(&ListParams::default()).await {
        Ok(list) => Ok(list
            .items
            .iter()
            .filter(|policy| cilium_policy_limits_egress(&policy.data))
            .map(ResourceExt::name_any)
            .collect()),
        Err(error) if resources::is_not_found(&error) => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

/// Writes the ConfigMap, owning only what it sets.
async fn write(client: &Client, namespace: &str, capabilities: &super::Capabilities) -> Result<()> {
    let config_map = ConfigMap {
        metadata: ObjectMeta {
            name: Some(CONFIG_MAP.to_string()),
            namespace: Some(namespace.to_string()),
            labels: Some(
                [
                    ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
                    ("app.kubernetes.io/component".to_string(), "capabilities".to_string()),
                ]
                .into(),
            ),
            ..ObjectMeta::default()
        },
        data: Some(
            [(
                KEY.to_string(),
                serde_json::to_string_pretty(capabilities).map_err(|error| Error::Config(error.to_string()))?,
            )]
            .into(),
        ),
        ..ConfigMap::default()
    };
    Api::<ConfigMap>::namespaced(client.clone(), namespace)
        .patch(
            CONFIG_MAP,
            &PatchParams::apply(FIELD_MANAGER).force(),
            &Patch::Apply(&config_map),
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use k8s_openapi::api::core::v1::ResourceQuotaStatus;

    fn gpu_pod(node: Option<&str>, limits: serde_json::Value) -> Pod {
        serde_json::from_value(json!({
            "metadata": { "name": "p" },
            "spec": {
                "nodeName": node,
                "containers": [{ "name": "app", "resources": { "limits": limits } }]
            }
        }))
        .unwrap()
    }

    #[test]
    fn a_pod_on_a_node_holds_its_cards() {
        let held = gpus_held(&gpu_pod(Some("n"), json!({ "amd.com/gpu": "1", "memory": "1Gi" })));
        assert_eq!(held, vec![(GpuVendor::Amd, 1)]);
    }

    #[test]
    fn a_pod_waiting_for_a_node_holds_none() {
        assert!(gpus_held(&gpu_pod(None, json!({ "amd.com/gpu": "1" }))).is_empty());
        assert!(gpus_held(&gpu_pod(Some("n"), json!({ "memory": "1Gi" }))).is_empty());
    }
    use k8s_openapi::apimachinery::pkg::api::resource::Quantity;

    fn quota(hard: &str, used: &str) -> ResourceQuota {
        ResourceQuota {
            status: Some(ResourceQuotaStatus {
                hard: Some([("requests.storage".to_string(), Quantity(hard.to_string()))].into()),
                used: Some([("requests.storage".to_string(), Quantity(used.to_string()))].into()),
            }),
            ..ResourceQuota::default()
        }
    }

    #[test]
    fn the_tightest_quota_decides_the_room() {
        let gib = 1024f64.powi(3);
        assert_eq!(
            storage_room(&[quota("100Gi", "10Gi"), quota("50Gi", "45Gi")]),
            Some(5.0 * gib)
        );
    }

    #[test]
    fn no_storage_quota_is_no_limit() {
        assert_eq!(storage_room(&[]), None);
        let cpu_only = ResourceQuota {
            status: Some(ResourceQuotaStatus {
                hard: Some([("requests.cpu".to_string(), Quantity("4".to_string()))].into()),
                used: None,
            }),
            ..ResourceQuota::default()
        };
        assert_eq!(storage_room(&[cpu_only]), None);
    }

    #[test]
    fn an_offering_is_listed_in_its_namespace_and_those_it_is_shared_with() {
        let mut offering = ServiceOffering::new(
            "search",
            serde_json::from_value(serde_json::json!({
                "title": "Search",
                "service": {"name": "search"},
                "shareWith": ["shop", "blog"]
            }))
            .unwrap(),
        );
        offering.metadata.namespace = Some("catalogue".into());
        let names: Vec<String> = offered_to(&offering).into_iter().map(|each| each.name).collect();
        assert_eq!(names, vec!["catalogue", "shop", "blog"]);
    }

    #[test]
    fn kubernetes_own_namespaces_are_left_alone() {
        assert!(is_system("kube-system"));
        assert!(!is_system("cc-office"));
    }
}
