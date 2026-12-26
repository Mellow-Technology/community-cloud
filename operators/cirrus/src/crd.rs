//! @file
//! The WebApplication resource: one application, and everything it
//! needs to run on Community Cloud.
//!
//! Before Cirrus, an application here was a handful of hand-written
//! manifests that had to agree with each other — a role and database
//! in Postgres, a bucket and keys in SeaweedFS, a vhost in the
//! shared RabbitMQ, a ListenerSet and routes on the cluster Gateway,
//! and a Deployment wired to all of it (k8s/apps/lago is one). Every one of those was copied from the last application
//! and edited, and a new image meant editing the Deployment again.
//!
//! This resource says what the application needs rather than how to
//! build it. A block being present — `postgres: {}` — is the request;
//! its fields are only for the cases the defaults don't suit. That
//! keeps a typical application to a dozen lines, and leaves the
//! decisions about how each service is shared to Cirrus, where they
//! can change in one place.
//!
//! The version is v1alpha1 on purpose: this is the first shape, and
//! nothing outside this repository depends on it yet.

use std::collections::BTreeMap;

use k8s_openapi::api::core::v1::{EnvVar, ResourceRequirements};
use k8s_openapi::apimachinery::pkg::apis::meta::v1::Condition;
use kube::CustomResource;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// What an application is and what it needs.
#[derive(CustomResource, Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[kube(
    group = "community-cloud.technology",
    version = "v1alpha1",
    kind = "WebApplication",
    plural = "webapplications",
    shortname = "webapp",
    namespaced,
    status = "WebApplicationStatus",
    printcolumn = r#"{"name":"Image","type":"string","jsonPath":".status.deployedImage"}"#,
    printcolumn = r#"{"name":"Ready","type":"string","jsonPath":".status.conditions[?(@.type==\"Ready\")].status"}"#,
    printcolumn = r#"{"name":"URL","type":"string","jsonPath":".status.url"}"#,
    printcolumn = r#"{"name":"Age","type":"date","jsonPath":".metadata.creationTimestamp"}"#
)]
#[serde(rename_all = "camelCase")]
pub struct WebApplicationSpec {
    /// The image to run until a forge publishes a newer one.
    pub image: ImageSpec,

    /// How many copies of the application to run.
    #[serde(default = "default_replicas")]
    pub replicas: i32,

    /// The region its pods run in, as a node's
    /// topology.kubernetes.io/region, such as "sea". Left out, they run
    /// wherever the namespace places them. Only for a namespace with no
    /// region, or one it only prefers: one that requires its region
    /// keeps every pod there, and an application asking for another is
    /// held back with Provisioned saying why. A disk volume stays on the
    /// node it was made on, so moving an application that has one
    /// leaves its pods waiting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,

    /// The port the application listens on for HTTP. Left out, it's
    /// read from the image: the one TCP port its Dockerfile EXPOSEs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<i32>,

    /// Environment variables, added after everything else, so one set
    /// here wins. Plain values here can be read by anyone who can read
    /// the application: keep secrets in `secrets`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env: Vec<EnvVar>,

    /// The application's own secrets, such as API keys, each set as a
    /// variable of its name. Only names are kept here: the values are
    /// in the Secret <name>-secrets, under the same names, which
    /// Meteorologist writes. Until one has a value, the application
    /// isn't rolled out, and Provisioned says which are missing.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<SecretValueSpec>,

    /// Values the namespace shares, kept once for every application
    /// there in the ConfigMap and Secret community-cloud-env, each set
    /// as a variable. Whether one is plain or secret is the namespace's
    /// to say. Until one is there, the application isn't rolled out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared: Vec<SharedValueSpec>,

    /// CPU and memory. Left out, the application gets 256Mi.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<ResourceRequirements>,

    /// A GPU for each copy, from the nodes that have one. Each copy
    /// holds its card while it runs, so a rollout replaces the copies
    /// rather than running old and new side by side, which would need
    /// a card more than there may be.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu: Option<GpuSpec>,

    /// Secrets holding credentials for a registry the nodes can't
    /// already pull from.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_pull_secrets: Vec<String>,

    /// A path that answers 2xx once the application can serve. Used
    /// for readiness, so a rollout waits for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_check: Option<HealthCheckSpec>,

    /// Hostnames the application is served on, over HTTPS, through
    /// the cluster Gateway.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hostnames: Vec<String>,

    /// A database of its own in the namespace's Postgres, which
    /// Cirrus makes for the first application asking for one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub postgres: Option<PostgresSpec>,

    /// A bucket of its own in the cluster's SeaweedFS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bucket: Option<BucketSpec>,

    /// Volumes of its own on the nodes' disks, mounted into every copy.
    /// Each is one claim the copies share, so they all run on the node
    /// the volume is on, and a rollout replaces them rather than
    /// running old and new side by side.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub volumes: Vec<VolumeSpec>,

    /// Services it connects to, by their ServiceOffering. Each gives it
    /// environment variables named for the connection: <NAME>_HOST,
    /// <NAME>_PORT, <NAME>_URL and so on.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connections: Vec<ConnectionSpec>,

    /// Offers this application to others: Cirrus makes a
    /// ServiceOffering for its Service, named for the application.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offers: Option<OfferSpec>,

    /// A vhost of its own in the cluster's shared RabbitMQ.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rabbitmq: Option<RabbitMqSpec>,

    /// A command run to completion, with the new image, before each
    /// rollout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migrations: Option<MigrationsSpec>,

    /// Where new images come from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SourceSpec>,

    /// How a new image reaches the application: as soon as it's found,
    /// or when someone promotes it. Left out, as soon as it's found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release: Option<ReleaseSpec>,

    /// The application this one is an environment of: a copy of it, in
    /// the same namespace, where a change is looked at before the other
    /// gets it. Kept apart from the namespace's other applications on
    /// the network, and deleted with the application it's of.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<EnvironmentSpec>,

    /// Whether the image's technology.community-cloud.* labels may fill
    /// in what this spec leaves out: a database, a queue, a bucket, the
    /// migration command, the health check. On unless false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detect: Option<bool>,
}

fn default_replicas() -> i32 {
    1
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageSpec {
    /// The image without its tag, e.g. registry.gitlab.com/group/app.
    pub repository: String,
    /// The tag to start from.
    #[serde(default = "default_tag")]
    pub tag: String,
}

fn default_tag() -> String {
    "latest".to_string()
}

impl ImageSpec {
    /// The image as a reference a container can be given.
    pub fn reference(&self) -> String {
        format!("{}:{}", self.repository, self.tag)
    }
}

/// Which environment an application is, and of what.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentSpec {
    /// The application it's an environment of, by name. One that isn't
    /// an environment itself.
    pub of: String,
    /// What the environment is called, such as "staging": lowercase
    /// letters, digits and hyphens. Applications in the namespace whose
    /// environments share a name can reach each other.
    pub name: String,
    /// Whether anyone with its address can open it. Left false, people
    /// sign in first, and only those the namespace lets see its
    /// environments get through (reconcile/gate.rs).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub public: bool,
}

/// How a new image reaches the application.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSpec {
    /// "automatic" rolls out the newest image as soon as it's found.
    /// "promote" keeps the application on the release in `promoted`
    /// until that changes, and still records the newest in the status.
    #[serde(default)]
    pub policy: ReleasePolicy,
    /// The release to run under "promote". Its repository has to be the
    /// one `image` names. Left out, the application stays on the image
    /// it's running, so changing the policy alone moves nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promoted: Option<Release>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReleasePolicy {
    #[default]
    Automatic,
    Promote,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheckSpec {
    pub path: String,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PostgresSpec {}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BucketSpec {
    /// The most the bucket may hold, as a Kubernetes quantity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<String>,
}

/// A volume of the application's own: a PersistentVolumeClaim on one
/// of Community Cloud's storage types, mounted at a path.
///
/// Deleting the application leaves the claim and what's on it, as for
/// its database and bucket; an application made again with the same
/// name and volume picks it up.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VolumeSpec {
    /// What it's called, unique within the application: lower-case
    /// letters, digits and hyphens. The claim is named
    /// <application>-<name>.
    pub name: String,
    /// Where it's mounted in the container, e.g. /var/lib/app/uploads.
    pub mount_path: String,
    /// How big, as a Kubernetes quantity, e.g. 10Gi. It can grow;
    /// shrinking isn't possible.
    pub size: String,
    /// Which disks it's on, or "ram" for a RAM disk. A disk's type can't
    /// change once the volume is made.
    #[serde(default, rename = "type")]
    pub storage_type: StorageType,
    /// The node it's to be on, for a disk. Left out, it's made wherever
    /// the first pod is scheduled. Set to another node than the one
    /// it's on, Cirrus moves it there: it stops the application, copies
    /// the data across, and starts it again on the new node, keeping
    /// the old copy. See the README, "Moving a volume".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// Community Cloud's storage types: TopoLVM device classes, each a
/// volume group of one kind of disk, and each with a StorageClass
/// (k8s/storage/StorageClass), all of them local to a node; and a RAM
/// disk, which is memory instead.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StorageType {
    /// NVMe SSDs: the fastest, and what's used unless told otherwise.
    #[default]
    Fast,
    /// SSDs behind a SATA controller: fast, often larger.
    Sata,
    /// Spinning disks: the slowest and the largest.
    Hdd,
    /// A RAM disk: memory, not a claim, so it's as fast as it gets and
    /// emptied whenever the pod restarts. Its size is added to the
    /// container's memory, since what's in it counts against that.
    Ram,
}

impl StorageType {
    /// The StorageClass for it, or nothing for a RAM disk, which isn't
    /// a claim.
    pub fn storage_class(self) -> Option<&'static str> {
        match self {
            StorageType::Fast => Some("cc-local-ssd-fast"),
            StorageType::Sata => Some("cc-local-ssd-sata"),
            StorageType::Hdd => Some("cc-local-hdd"),
            StorageType::Ram => None,
        }
    }

    /// Its TopoLVM device class, as a node's
    /// storage.community-cloud.technology/classes label lists the ones
    /// it has, dot separated.
    pub fn device_class(self) -> Option<&'static str> {
        match self {
            StorageType::Fast => Some("ssd"),
            StorageType::Sata => Some("ssd-sata"),
            StorageType::Hdd => Some("hdd"),
            StorageType::Ram => None,
        }
    }

    /// Whether it's a claim on a node's disks, which ties the pods to
    /// that node.
    pub fn is_disk(self) -> bool {
        self.storage_class().is_some()
    }

    /// What it's called in the resource.
    pub fn name(self) -> &'static str {
        match self {
            StorageType::Fast => "fast",
            StorageType::Sata => "sata",
            StorageType::Hdd => "hdd",
            StorageType::Ram => "ram",
        }
    }
}

/// A GPU, and whose. A pod's cards come from one vendor's device
/// plugin, so the vendor is said rather than any card taken.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GpuSpec {
    pub vendor: GpuVendor,
    /// How many cards each copy gets. NVIDIA cards are shared by
    /// time-slicing, where a second one would only be another turn on
    /// the same card, so it's one for NVIDIA.
    #[serde(default = "default_gpu_count")]
    pub count: i32,
}

fn default_gpu_count() -> i32 {
    1
}

/// The vendors the installer sets nodes up for: their device plugins
/// offer cards as <vendor>.com/gpu.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GpuVendor {
    /// NVIDIA's cards, through the nvidia RuntimeClass K3s adds.
    #[default]
    Nvidia,
    /// AMD's, through /dev/kfd and the card's /dev/dri, which AMD's
    /// plugin passes in. ROCm comes in the image.
    Amd,
}

impl GpuVendor {
    /// The resource its device plugin offers cards as.
    pub fn resource(self) -> &'static str {
        match self {
            GpuVendor::Nvidia => "nvidia.com/gpu",
            GpuVendor::Amd => "amd.com/gpu",
        }
    }

    /// The RuntimeClass its pods need, if any. Without NVIDIA's, a pod
    /// is given a card and can't see it.
    pub fn runtime_class(self) -> Option<&'static str> {
        match self {
            GpuVendor::Nvidia => Some("nvidia"),
            GpuVendor::Amd => None,
        }
    }

    /// What it's called in the resource.
    pub fn name(self) -> &'static str {
        match self {
            GpuVendor::Nvidia => "nvidia",
            GpuVendor::Amd => "amd",
        }
    }
}

/// One of the application's own secrets.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretValueSpec {
    /// The variable's name, and the key its value is kept under.
    pub name: String,
    /// What it is and where to get it, for whoever sets it: "Stripe's
    /// secret key, from the dashboard's API keys page".
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

/// One of the namespace's shared values.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedValueSpec {
    /// The shared value's name.
    pub name: String,
    /// The variable to set it as. Left out, the value's own name.
    #[serde(rename = "as", default, skip_serializing_if = "Option::is_none")]
    pub variable: Option<String>,
}

impl SharedValueSpec {
    /// The variable it's set as.
    pub fn variable(&self) -> &str {
        self.variable.as_deref().unwrap_or(&self.name)
    }
}

/// A connection to a ServiceOffering.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSpec {
    /// The ServiceOffering's name.
    pub offering: String,
    /// Its namespace, when it isn't this application's. It has to be
    /// shared with this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// What the environment variables start with, as a name: "search"
    /// gives SEARCH_URL. The offering's name when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The offering's APIs the application uses through it, such as
    /// openai.chat-completions. Only a record: it's what the image's
    /// technology.community-cloud.connects label says, for a connection
    /// made from one, and what a label written for the image would say.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apis: Vec<String>,
}

impl ConnectionSpec {
    /// The name its environment variables are made from.
    pub fn name(&self) -> &str {
        self.name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(&self.offering)
    }
}

/// How an application offers itself: what goes in its ServiceOffering.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OfferSpec {
    /// What it is, in a few words. The application's name when left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// What it does and how to use it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// What kind of service it is. http when left out.
    #[serde(default)]
    pub protocol: crate::offerings::Protocol,
    /// An HTTP path prefix for its URL, such as /api.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The well-known APIs it speaks, as the ServiceOffering's apis.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apis: Vec<crate::offerings::ApiSpec>,
    /// Other namespaces whose applications may connect.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub share_with: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RabbitMqSpec {}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MigrationsSpec {
    /// Replaces the image's entrypoint.
    pub command: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// How long the migrations may run before they count as failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<i64>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gitlab: Option<GitLabSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forgejo: Option<ForgejoSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<GitHubSource>,
}

/// A repository on GitHub, whose images are rolled out as they're
/// pushed to a container registry, GitHub's own (ghcr.io) or any
/// other.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitHubSource {
    /// The GitHub instance: github.com, or a GitHub Enterprise's own
    /// address.
    #[serde(default = "default_github_url")]
    pub url: String,
    /// The repository, as owner/name.
    #[schemars(regex(pattern = r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"))]
    pub repository: String,
    /// The branch whose commits are rolled out, once an image for one
    /// is pushed. Not used when tags is set.
    #[serde(rename = "ref", default = "default_ref")]
    pub git_ref: String,
    /// Roll out tags matching this pattern instead, such as "v*" ("*"
    /// matches anything, "?" one character): the newest such tag with an
    /// image. An image for a tag is found under the tag's name (with
    /// any "/" as "-") or its commit, unless imageTag says otherwise,
    /// where "{ref}" is the tag's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<String>,
    /// A Secret in this namespace with an access token for the
    /// repository: one that can read its commits, and manage its
    /// webhooks for new images to be heard of at once.
    pub token_secret: SecretKeyRef,
    /// The tag an image is published under for a commit.
    /// "{commit_sha}", "{short_sha}" and "{ref}" are replaced. Left
    /// out, the commit's SHA, whole or its first 8 characters, with or
    /// without "{ref}-" in front; or "sha-" and its first 7, as
    /// docker/metadata-action tags it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_tag: Option<String>,
}

fn default_github_url() -> String {
    "https://github.com".to_string()
}

/// A repository on a Forgejo, whose images are rolled out as they're
/// pushed to its container registry.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForgejoSource {
    /// The Forgejo instance. Left out, the cluster's own, found from
    /// its package record; its namespace needs the Forgejo capability
    /// (community-cloud.technology/forgejo="true"), which gives it an
    /// organization of its own there, and Cirrus a token for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// The repository, as owner/name.
    #[schemars(regex(pattern = r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"))]
    pub repository: String,
    /// The branch whose commits are rolled out, once an image for one
    /// is pushed. Not used when tags is set.
    #[serde(rename = "ref", default = "default_ref")]
    pub git_ref: String,
    /// Roll out tags matching this pattern instead, such as "v*" ("*"
    /// matches anything, "?" one character): the newest such tag with an
    /// image. An image for a tag is found under the tag's name (with
    /// any "/" as "-") or its commit, unless imageTag says otherwise,
    /// where "{ref}" is the tag's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<String>,
    /// A Secret in this namespace with an access token for the
    /// repository: read:repository, and write:repository to manage its
    /// webhook. Left out with the cluster's own Forgejo, the token
    /// Cirrus made for the namespace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_secret: Option<SecretKeyRef>,
    /// The tag an image is published under for a commit.
    /// "{commit_sha}", "{short_sha}" and "{ref}" are replaced. Left
    /// out, the commit's SHA, whole or its first 8 characters, with or
    /// without "{ref}-" in front.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_tag: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitLabSource {
    /// The GitLab instance.
    #[serde(default = "default_gitlab_url")]
    pub url: String,
    /// The project's path, e.g. group/app, or its numeric id.
    pub project: String,
    /// The branch or tag whose successful pipelines are rolled out.
    #[serde(rename = "ref", default = "default_ref")]
    pub git_ref: String,
    /// A Secret in this namespace with an access token for the
    /// project. It needs the api scope and the Maintainer role, to
    /// manage the project's webhook.
    pub token_secret: SecretKeyRef,
    /// The tag a successful pipeline publishes the image under.
    /// "{commit_sha}", "{short_sha}" and "{ref}" are replaced. Left
    /// out, the tag is found: the commit's SHA, whole or its first 8
    /// characters, with or without "{ref}-" in front.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_tag: Option<String>,
    /// When no tag is found by name, take the image pushed while the
    /// pipeline ran, as the registry dates it. For CI that tags images
    /// by something other than the commit, like "latest" or a version.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub find_image_by_push_time: bool,
}

fn default_gitlab_url() -> String {
    "https://gitlab.com".to_string()
}

fn default_ref() -> String {
    "main".to_string()
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretKeyRef {
    pub name: String,
    #[serde(default = "default_token_key")]
    pub key: String,
}

fn default_token_key() -> String {
    "token".to_string()
}

/// What Cirrus has done, and what it's waiting on.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WebApplicationStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<Condition>,
    /// The newest image a forge has published.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release: Option<Release>,
    /// The image the Deployment runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployed_image: Option<String>,
    /// When the Deployment was last given a different image to run,
    /// as RFC 3339. A restart, or a tag pushed again under the same
    /// name, isn't one. For an application deployed before this was
    /// kept, when its Deployment last rolled out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployed_at: Option<String>,
    /// The migration Job for the image being rolled out, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migration_job: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook: Option<WebhookStatus>,
    /// When the forge was last asked for the newest pipeline, as
    /// RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked: Option<String>,
    /// The port the application is served on: the spec's, or the one
    /// read from the image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<i32>,
    /// The ports read from images, for the images deployed and about
    /// to be, so a registry is asked once per image.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_ports: Vec<ImagePort>,
    /// The user each image runs as, from its Dockerfile's USER, for
    /// the images deployed and about to be. Empty when it names none,
    /// which is root.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_users: Vec<ImageUser>,
    /// Which of its secrets and shared values have a value, never what
    /// it is: for those who can read the application but not Secrets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<EnvironmentStatus>,
    /// What the image's labels filled in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected: Option<DetectedStatus>,
    /// Every environment variable it's given, where each comes from,
    /// and a plain one's value; one from a Secret only by name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variables: Vec<VariableStatus>,
    /// Its volumes on disk: each one's claim, and the node it's on once
    /// it's been made, which its pods can't leave.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub volumes: Vec<VolumeStatus>,
}

/// Where one of an application's volumes is.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VolumeStatus {
    /// The volume's name, as the spec has it.
    pub name: String,
    /// The PersistentVolumeClaim it is now. <application>-<name> until
    /// it's been moved, then alternately with -2 and -1 after it.
    pub claim: String,
    /// The node it was made on. Missing until a pod using it has been
    /// scheduled, since that decides where it's made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// A move to another node, while it's under way or after it failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moving: Option<VolumeMove>,
    /// The copy it was moved from, kept: Cirrus never deletes a
    /// volume's data. Removing it, once the moved copy is known to be
    /// right, is an admin's to do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<PreviousVolume>,
}

/// A volume being moved to another node.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VolumeMove {
    /// The node it's going to.
    pub to: String,
    /// The claim being copied from, which is left as it is.
    pub from_claim: String,
    /// The claim being copied to, on the new node.
    pub to_claim: String,
    /// Stopping (waiting for the application's pods to go), Copying,
    /// or Failed, when it's back on the old copy until it's tried again.
    pub phase: String,
    /// What's happening, or why it failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// The application's move-attempt annotation when this one
    /// started: changing it tries a failed move again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<String>,
    /// When it started, as RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<String>,
}

/// The copy a volume was moved from.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreviousVolume {
    pub claim: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// One environment variable an application is given.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VariableStatus {
    pub name: String,
    /// What gives it: postgres, bucket, rabbitmq, connections, secrets,
    /// shared or env.
    pub from: String,
    /// Its value, when it's a plain one rather than read from a Secret or
    /// ConfigMap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Whether it's read from a Secret, so never shown.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub secret: bool,
}

/// What was read from an image's labels, and what it was used for.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedStatus {
    /// The image the labels were read from: the one being rolled out.
    pub image: String,
    /// Its technology.community-cloud.* labels, as they were.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// What they filled in that the spec left out. A service stays here
    /// once an image has asked for it, even if a later image doesn't.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub applied: Vec<Detection>,
}

/// One thing filled in, and how it was known.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Detection {
    /// The spec field, as it's written: postgres, rabbitmq, bucket,
    /// migrations.command, healthCheck.path, or connections.<name> for
    /// a connection.
    pub field: String,
    /// What it was set to, for the command and the path, and the
    /// offering, as <namespace>/<name>, for a connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// How it was known: "image label".
    pub evidence: String,
    /// The image it was first read from.
    pub image: String,
    /// For a connection, the APIs asked for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apis: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentStatus {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<ValueStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared: Vec<ValueStatus>,
}

/// Whether a value is there, and for a shared one, which kind it is.
#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ValueStatus {
    pub name: String,
    pub set: bool,
    /// For a shared value: "plain" or "secret", once it's there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImagePort {
    pub image: String,
    pub port: i32,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageUser {
    pub image: String,
    #[serde(default)]
    pub user: String,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub commit: String,
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    /// The repository it was published to, so a release for an image
    /// the spec no longer names is ignored.
    pub repository: String,
}

impl Release {
    /// By digest when the registry gave one, so a tag that moves
    /// can't change what's running.
    pub fn reference(&self) -> String {
        match &self.digest {
            Some(digest) => format!("{}@{}", self.repository, digest),
            None => format!("{}:{}", self.repository, self.tag),
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WebhookStatus {
    pub hook_id: u64,
    pub url: String,
}

impl WebApplication {
    /// The image the application should be running: the newest
    /// release for the repository the spec names, or the spec's own.
    ///
    /// One that waits to be promoted runs the release promoted to it.
    /// With none, or one for another repository, it stays on the image
    /// it has, so that turning promotion on never moves it. Only one
    /// that has run nothing yet starts from the newest.
    pub fn desired_image(&self) -> String {
        let repository = &self.spec.image.repository;
        let status = self.status.as_ref();
        if self.waits_for_promotion() {
            if let Some(promoted) = self.promoted() {
                return promoted.reference();
            }
            let deployed = status.and_then(|status| status.deployed_image.as_ref());
            if let Some(deployed) = deployed.filter(|image| image_of(image, repository)) {
                return deployed.clone();
            }
        }
        match status.and_then(|status| status.release.as_ref()) {
            Some(release) if &release.repository == repository => release.reference(),
            _ => self.spec.image.reference(),
        }
    }

    /// Whether new images wait for someone to promote them.
    pub fn waits_for_promotion(&self) -> bool {
        self.spec
            .release
            .as_ref()
            .is_some_and(|release| release.policy == ReleasePolicy::Promote)
    }

    /// The release promoted to it, when it's for the repository the
    /// spec names.
    pub fn promoted(&self) -> Option<&Release> {
        self.spec
            .release
            .as_ref()
            .and_then(|release| release.promoted.as_ref())
            .filter(|promoted| promoted.repository == self.spec.image.repository)
    }

    /// Where it stands with promotion, for the Promoted condition:
    /// whether what was asked for can be acted on, a reason, and the
    /// rest in words. None for one that takes new images as they come.
    pub fn promotion(&self) -> Option<(bool, &'static str, String)> {
        if !self.waits_for_promotion() {
            return None;
        }
        let repository = &self.spec.image.repository;
        let asked = self.spec.release.as_ref().and_then(|release| release.promoted.as_ref());
        let status = self.status.as_ref();
        let newest = status
            .and_then(|status| status.release.as_ref())
            .filter(|release| &release.repository == repository);
        let waiting = |running: &str| match newest {
            Some(newest) if newest.reference() != running => {
                format!(
                    "the newest image found is {}, which hasn't been promoted",
                    newest.reference()
                )
            }
            _ => String::new(),
        };
        Some(match (asked, self.promoted()) {
            (Some(_), Some(promoted)) => (true, "Promoted", waiting(&promoted.reference())),
            (Some(asked), None) => (
                false,
                "WrongRepository",
                format!(
                    "spec.release.promoted is an image from {}, and this application runs {repository}; it stays on \
                     the image it has",
                    asked.repository
                ),
            ),
            (None, _) => {
                let deployed = status
                    .and_then(|status| status.deployed_image.as_deref())
                    .filter(|image| image_of(image, repository));
                match deployed {
                    Some(deployed) => (true, "Held", waiting(deployed)),
                    None => (
                        true,
                        "Starting",
                        "nothing has been promoted and nothing is running, so it starts from the newest image"
                            .to_string(),
                    ),
                }
            }
        })
    }

    pub fn gitlab(&self) -> Option<&GitLabSource> {
        self.spec.source.as_ref().and_then(|source| source.gitlab.as_ref())
    }

    pub fn forgejo(&self) -> Option<&ForgejoSource> {
        self.spec.source.as_ref().and_then(|source| source.forgejo.as_ref())
    }

    pub fn github(&self) -> Option<&GitHubSource> {
        self.spec.source.as_ref().and_then(|source| source.github.as_ref())
    }

    /// Whether it follows a forge at all.
    pub fn has_forge(&self) -> bool {
        self.forge_name().is_some()
    }

    /// The forge it follows, as people call it. The first, for a spec
    /// that names more than one, which the reconciler refuses.
    pub fn forge_name(&self) -> Option<&'static str> {
        if self.gitlab().is_some() {
            Some("GitLab")
        } else if self.forgejo().is_some() {
            Some("Forgejo")
        } else if self.github().is_some() {
            Some("GitHub")
        } else {
            None
        }
    }
}

/// Whether an image reference, by tag or by digest, is of a
/// repository.
fn image_of(image: &str, repository: &str) -> bool {
    image
        .strip_prefix(repository)
        .is_some_and(|rest| rest.starts_with('@') || rest.starts_with(':'))
}

/// Cirrus's CRDs as YAML, as one file the installer applies, with a
/// note saying where they came from.
pub fn crd_yaml() -> String {
    use kube::CustomResourceExt;
    let application = serde_yaml::to_string(&WebApplication::crd()).expect("the CRD serializes");
    let dns = serde_yaml::to_string(&crate::dns::DnsProvider::crd()).expect("the CRD serializes");
    let offering = serde_yaml::to_string(&crate::offerings::ServiceOffering::crd()).expect("the CRD serializes");
    let domain = serde_yaml::to_string(&crate::domains::Domain::crd()).expect("the CRD serializes");
    let organization = serde_yaml::to_string(&crate::organizations::Organization::crd()).expect("the CRD serializes");
    let plan = serde_yaml::to_string(&crate::organizations::OrganizationPlan::crd()).expect("the CRD serializes");
    let agent = serde_yaml::to_string(&crate::organizations::OrganizationAgent::crd()).expect("the CRD serializes");
    format!(
        "# Generated by `cargo run --bin crdgen` in operators/cirrus. Edit\n\
         # src/crd.rs, src/dns/mod.rs, src/offerings/mod.rs,\n\
         # src/domains/mod.rs and src/organizations/mod.rs and regenerate\n\
         # rather than changing this by hand.\n\
         {application}---\n{dns}---\n{offering}---\n{domain}---\n{organization}---\n{plan}---\n{agent}"
    )
}

/// The labels on everything made for an application. The selector is
/// the name alone, since a Deployment's selector can never change.
pub fn labels(name: &str) -> BTreeMap<String, String> {
    BTreeMap::from([
        ("app.kubernetes.io/name".to_string(), name.to_string()),
        ("app.kubernetes.io/managed-by".to_string(), "cirrus".to_string()),
    ])
}

/// The labels on an application's pods, its migrations' included,
/// beyond the ones that say whose they are: the environment it is,
/// which the policy keeping environments apart selects on
/// (reconcile/separation.rs).
pub fn pod_labels(app: &WebApplication) -> BTreeMap<String, String> {
    app.spec
        .environment
        .iter()
        .map(|environment| {
            (
                crate::reconcile::separation::ENVIRONMENT_LABEL.to_string(),
                environment.name.clone(),
            )
        })
        .collect()
}

pub fn selector(name: &str) -> BTreeMap<String, String> {
    BTreeMap::from([("app.kubernetes.io/name".to_string(), name.to_string())])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(release: Option<Release>) -> WebApplication {
        let mut app = WebApplication::new(
            "shop",
            WebApplicationSpec {
                image: ImageSpec {
                    repository: "registry.gitlab.com/acme/shop".into(),
                    tag: "main".into(),
                },
                ..Default::default()
            },
        );
        app.status = Some(WebApplicationStatus {
            release,
            ..Default::default()
        });
        app
    }

    #[test]
    fn spec_image_until_a_release() {
        assert_eq!(app(None).desired_image(), "registry.gitlab.com/acme/shop:main");
    }

    #[test]
    fn release_by_digest() {
        let release = Release {
            commit: "abc".into(),
            tag: "abc".into(),
            digest: Some("sha256:1234".into()),
            repository: "registry.gitlab.com/acme/shop".into(),
        };
        assert_eq!(
            app(Some(release)).desired_image(),
            "registry.gitlab.com/acme/shop@sha256:1234"
        );
    }

    #[test]
    fn release_for_another_repository_is_ignored() {
        let release = Release {
            commit: "abc".into(),
            tag: "abc".into(),
            digest: None,
            repository: "registry.gitlab.com/acme/old".into(),
        };
        assert_eq!(app(Some(release)).desired_image(), "registry.gitlab.com/acme/shop:main");
    }

    fn release(commit: &str, digest: &str) -> Release {
        Release {
            commit: commit.into(),
            tag: commit.into(),
            digest: Some(digest.into()),
            repository: "registry.gitlab.com/acme/shop".into(),
        }
    }

    /// One that waits for promotion, with what it's running, the newest
    /// found and what was promoted.
    fn held(deployed: Option<&str>, newest: Option<Release>, promoted: Option<Release>) -> WebApplication {
        let mut app = app(newest);
        app.spec.release = Some(ReleaseSpec {
            policy: ReleasePolicy::Promote,
            promoted,
        });
        app.status.as_mut().unwrap().deployed_image = deployed.map(str::to_string);
        app
    }

    #[test]
    fn a_newer_release_waits_to_be_promoted() {
        let app = held(
            Some("registry.gitlab.com/acme/shop@sha256:old"),
            Some(release("new", "sha256:new")),
            None,
        );
        assert_eq!(app.desired_image(), "registry.gitlab.com/acme/shop@sha256:old");
        let (ok, reason, message) = app.promotion().unwrap();
        assert!(ok);
        assert_eq!(reason, "Held");
        assert!(message.contains("sha256:new"), "{message}");
    }

    #[test]
    fn the_promoted_release_runs_whatever_is_newest() {
        let app = held(
            Some("registry.gitlab.com/acme/shop@sha256:old"),
            Some(release("new", "sha256:new")),
            Some(release("mid", "sha256:mid")),
        );
        assert_eq!(app.desired_image(), "registry.gitlab.com/acme/shop@sha256:mid");
        let (ok, reason, message) = app.promotion().unwrap();
        assert!(ok);
        assert_eq!(reason, "Promoted");
        assert!(message.contains("sha256:new"), "{message}");

        let caught_up = held(
            None,
            Some(release("new", "sha256:new")),
            Some(release("new", "sha256:new")),
        );
        assert_eq!(
            caught_up.promotion().unwrap().2,
            "",
            "nothing waits once the newest is promoted"
        );
    }

    #[test]
    fn a_promoted_release_for_another_repository_moves_nothing() {
        let mut other = release("mid", "sha256:mid");
        other.repository = "registry.gitlab.com/acme/other".into();
        let app = held(Some("registry.gitlab.com/acme/shop:v1"), None, Some(other));
        assert_eq!(app.desired_image(), "registry.gitlab.com/acme/shop:v1");
        let (ok, reason, _) = app.promotion().unwrap();
        assert!(!ok);
        assert_eq!(reason, "WrongRepository");
    }

    #[test]
    fn one_that_has_run_nothing_starts_from_the_newest() {
        let app = held(None, Some(release("new", "sha256:new")), None);
        assert_eq!(app.desired_image(), "registry.gitlab.com/acme/shop@sha256:new");
        assert_eq!(app.promotion().unwrap().1, "Starting");

        // What it ran under another repository doesn't hold it either
        let moved = held(Some("registry.gitlab.com/acme/shop-old@sha256:1"), None, None);
        assert_eq!(moved.desired_image(), "registry.gitlab.com/acme/shop:main");
    }

    #[test]
    fn automatic_says_nothing_of_promotion() {
        let mut app = app(Some(release("new", "sha256:new")));
        assert_eq!(app.promotion(), None);
        // A release left behind in the spec is ignored once it's automatic again
        app.spec.release = Some(ReleaseSpec {
            policy: ReleasePolicy::Automatic,
            promoted: Some(release("mid", "sha256:mid")),
        });
        assert_eq!(app.desired_image(), "registry.gitlab.com/acme/shop@sha256:new");
        let spec: WebApplicationSpec = serde_json::from_value(serde_json::json!({
            "image": {"repository": "r"}, "release": {"policy": "promote"}
        }))
        .unwrap();
        assert_eq!(spec.release.unwrap().policy, ReleasePolicy::Promote);
    }

    #[test]
    fn defaults_fill_in() {
        let spec: WebApplicationSpec =
            serde_json::from_value(serde_json::json!({"image": {"repository": "r"}})).unwrap();
        assert_eq!(spec.replicas, 1);
        assert_eq!(spec.port, None, "left out, the port is read from the image");
        assert_eq!(spec.image.tag, "latest");
    }
}
