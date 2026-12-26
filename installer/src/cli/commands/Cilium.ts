/**
 * @file
 * Commands for setting up [Cilium](https://cilium.io/)
 *
 * Every command here runs on the control plane, which is where the
 * kubeconfig is and therefore where the CLI, the values file and the
 * install itself have to live. The bundle can be aimed at any node:
 * installing Cilium is a thing done to the cluster, not to a node,
 * and the runner opens the connection it needs.
 *
 * K3s is brought up with its own networking disabled, so until Cilium
 * is in place every node sits NotReady with no CNI: this bundle is
 * what finishes the cluster.
 *
 * It's also how Cilium's settings change afterwards. Run again, it
 * upgrades the release in place with the values as they are now, and
 * the values file has the agents and the operator roll whenever their
 * configuration changes, a couple of nodes at a time, so the bundle
 * waits for that before calling it done.
 *
 * The settings come from k8s/networking/cilium/Cilium.values.yaml
 * rather than a pile of --set flags. That file is a template, so the
 * API server address is filled in from the configuration the same way
 * it is for every other manifest.
 *
 * Requires:
 * - a running K3s server, with a readable kubeconfig
 * - curl, tar, sha256sum
 * - sudo, to put the CLI on the path
 */

import { CommandPurpose, CommandSpec, CommandTarget, OutputType } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { getWaitSeconds, quoteForShell, writeFileCommand } from "../../util/shell.ts";
import { ISOLATION_LABEL, PLATFORM_LABEL } from "./packages.ts";
import { renderInstallerFile } from "../../util/template.ts";
import { buildKubeEnv } from "../../util/kube.ts";

// Where the CLI says which of its releases is current. Only consulted
// when a configuration asks for it by name, since the whole point of
// the pinning below is not to.
const CLI_STABLE_URL = "https://raw.githubusercontent.com/cilium/cilium-cli/main/stable.txt";

// What a configuration writes to opt out of the pin and take whatever
// the CLI currently calls stable
const CLI_STABLE = "stable";

// Where its release archives live
const CLI_RELEASE_URL = "https://github.com/cilium/cilium-cli/releases/download";

// Where the CLI is installed to
const CLI_INSTALL_DIR = "/usr/local/bin";

/**
 * The three versions this installs, and they are pinned together on
 * purpose.
 *
 * Nothing here floats. A cluster built in March and a cluster built in
 * September should be the same cluster, and the failures that come
 * from these drifting apart are the quiet kind: Cilium 1.19 against a
 * Gateway API that had stopped serving the TLSRoute version it wanted
 * didn't report anything, it just never started a Gateway API
 * controller. Moving any of these is a deliberate act — change the
 * version, check the values file still matches what that release
 * expects, and run it against a cluster you can throw away.
 *
 * - DEFAULT_CILIUM_VERSION: the release the values file is written for
 * - DEFAULT_CLI_VERSION: the CLI that installs it. It carries its own
 *   idea of a default Cilium version and its own flags, so it belongs
 *   to a release rather than to whatever is current.
 * - DEFAULT_GATEWAY_API_VERSION: below, next to the resources it
 *   brings, since which of those are needed changes with it
 */
const DEFAULT_CILIUM_VERSION = "1.20.1";
const DEFAULT_CLI_VERSION = "v0.20.0";

// The values file that ships with the installer
const DEFAULT_VALUES_FILE = "embed://networking/cilium/Cilium.values.yaml";

// Policies for the whole cluster rather than one package's workloads
const CLUSTER_POLICY_MANIFESTS = [
  "embed://networking/policies/Metadata.policy.yaml",
  "embed://networking/policies/Platform.policy.yaml",
];

// Where Cirrus writes what it found for each namespace, and how its
// closing of the namespace is said there once the white space is out.
// operators/cirrus/src/capabilities and isolation.rs decide both, and
// networkPolicies.test.ts holds these to them.
export const CAPABILITIES_CONFIG_MAP = "cirrus-capabilities";
export const ISOLATION_STATE = '"isolation":{"state":';

// What Cirrus labels the namespaces it makes for builders with, which
// have a policy of their own (operators/cirrus/src/forge/builder.rs)
export const BUILDS_FOR_LABEL = "cirrus.community-cloud.technology/builds-for";

// The Gateway API release to install, and the one the Cilium above
// says it supports. Pinned rather than taken from latest: the pairing
// is the thing that breaks, and it breaks quietly. Cilium 1.19 needed
// TLSRoute v1alpha2, which a newer bundle had stopped serving, and the
// symptom was a Gateway API that silently never started.
const DEFAULT_GATEWAY_API_VERSION = "v1.6.1";

// Where the Gateway API releases live
const GATEWAY_API_URL =
  "https://raw.githubusercontent.com/kubernetes-sigs/gateway-api";

// The resources Cilium's Gateway API controller needs. All of these
// are in the standard channel as of the release above, including the
// two that used to be experimental:
//
// - tlsroutes, which Cilium requires rather than merely supports
// - listenersets, which is what makes a Gateway's allowedListeners
//   mean anything. Optional to Cilium, but the Gateway that ships with
//   Community Cloud uses it to say which namespaces may attach
//   listeners, so it isn't optional here.
const GATEWAY_API_CRDS = [
  "gatewayclasses",
  "gateways",
  "httproutes",
  "grpcroutes",
  "referencegrants",
  "backendtlspolicies",
  "tlsroutes",
  "listenersets",
];

// The channel the resources above are published in
const GATEWAY_API_CHANNEL = "standard";

// The ones taken from the experimental channel instead, for a field
// the standard one hasn't got yet. HTTPRoute's is the ExternalAuth
// filter, which is how an environment is put behind a sign-in
// (operators/cirrus/src/reconcile/gate.rs): Cilium's Envoy asks the
// namespace's oauth2-proxy about each request. The experimental schema
// is the standard one with fields added, so the routes there already
// are read as they were. To go back to "standard" once the filter
// graduates, take the name out.
export const GATEWAY_API_EXPERIMENTAL: readonly string[] = ["httproutes"];

// The Gateway API's own guard against exactly that step, which its
// release bundle carries and the installer has never applied. A
// cluster that was given the whole bundle by hand has it.
const GATEWAY_API_UPGRADE_GUARD = "safe-upgrades.gateway.networking.k8s.io";

/**
 * Where a Gateway API resource's definition is published.
 *
 * @param version
 * @param name
 * @returns
 */
export function gatewayApiCrdUrl(version: string, name: string): string {
  const channel = GATEWAY_API_EXPERIMENTAL.includes(name) ? "experimental" : GATEWAY_API_CHANNEL;
  return `${GATEWAY_API_URL}/${version}/config/crd/${channel}/gateway.networking.k8s.io_${name}.yaml`;
}

// Where the rendered values are put on the node. Only the installer
// reads it, and it holds nothing secret.
const REMOTE_VALUES_PATH = "/tmp/cc-cilium-values.yaml";

// How long to wait for Cilium to report itself healthy
const READY_TIMEOUT = "10m";

// Where the CLI installs Cilium, and the name of its Helm release: the
// CLI's defaults, which the install doesn't change
const CILIUM_NAMESPACE = "kube-system";
const CILIUM_RELEASE = "cilium";

// How long to wait for every node to go Ready after an install
const NODES_READY_SECONDS = 300;

/**
 * The cilium section of a Community Cloud configuration.
 *
 * - version: the Cilium release to install
 * - cliVersion: the cilium CLI release, which is pinned by default.
 *   Set it to "stable" to take whatever the CLI currently calls
 *   current, which is deliberately something you have to write.
 * - valuesFile: override the values file that ships with the repo
 * - kubeProxyReplacement: whether Cilium takes over from kube-proxy,
 *   which K3s also reads when it decides whether to start one
 * - gatewayApiVersion: the Gateway API release to install, which has
 *   to be one this Cilium supports
 */
interface CiliumConfig {
  version?: string;
  cliVersion?: string;
  valuesFile?: string;
  kubeProxyReplacement?: boolean;
  gatewayApiVersion?: string;
}

/**
 * Read the cilium section of the configuration.
 *
 * @param config
 * @returns
 */
function getCiliumConfig(config: CloudConfig): CiliumConfig {
  return config.getNetworkSection("cilium");
}

/**
 * The Cilium release to install.
 *
 * @param config
 * @returns
 */
function getCiliumVersion(config: CloudConfig): string {
  const { version } = getCiliumConfig(config);

  return version !== undefined && version !== "" ? version : DEFAULT_CILIUM_VERSION;
}

/**
 * The Cilium CLI release to install.
 *
 * The pin unless a configuration says otherwise. "stable" is how a
 * configuration asks for whatever is current instead, which is a thing
 * worth having to write down.
 *
 * @param config
 * @returns
 */
function getCliVersion(config: CloudConfig): string {
  const { cliVersion } = getCiliumConfig(config);

  return cliVersion !== undefined && cliVersion !== ""
    ? cliVersion
    : DEFAULT_CLI_VERSION;
}

/**
 * The Gateway API release to install.
 *
 * @param config
 * @returns
 */
function getGatewayApiVersion(config: CloudConfig): string {
  const { gatewayApiVersion } = getCiliumConfig(config);

  return gatewayApiVersion !== undefined && gatewayApiVersion !== ""
    ? gatewayApiVersion
    : DEFAULT_GATEWAY_API_VERSION;
}

/**
 * Read the values file and fill in the configured values.
 *
 * The file ships with the installer, so it's read through the shared
 * helper: from the repository in a checkout, and from inside the
 * binary in a release.
 *
 * @param config
 * @returns
 */
function renderValues(config: CloudConfig): string {
  const { valuesFile } = getCiliumConfig(config);

  return renderInstallerFile(
    config,
    valuesFile !== undefined ? valuesFile : DEFAULT_VALUES_FILE,
  );
}

/**
 * The shell that works out which CLI build a node wants. Cilium
 * publishes one archive per architecture and nothing else tells us
 * which of them we're on.
 */
const DETECT_ARCH = 'case "$(uname -m)" in aarch64|arm64) arch=arm64 ;; *) arch=amd64 ;; esac';

export const CiliumCommands: CommandSpec[] = [
  // TODO: Include Rasberry Pi support
  // Needs "sudo apt install linux-modules-extra-raspi" first, which
  // means running a command only on some nodes

  /**
   * Work out which CLI to fetch. A configuration can pin one, which
   * is worth doing for a cluster that has to come back up the same
   * way twice.
   */
  {
    name: "get-cilium-cli-version",
    purpose: CommandPurpose.Inspect,
    description: "Work out which version of the Cilium CLI to install",
    runOn: CommandTarget.ControlPlane,
    command: (config: CloudConfig) => {
      const version = getCliVersion(config);

      // Asked for by name rather than reached for by default, so a
      // repeated install is a repeated install
      if (version === CLI_STABLE) {
        return `curl -fsSL ${CLI_STABLE_URL} || { echo "Couldn't ask ${CLI_STABLE_URL} which Cilium CLI is current" >&2; exit 1; }`;
      }

      return `echo ${quoteForShell(version)}`;
    },
    output: OutputType.Raw,
  },

  /**
   * Fetch the CLI and put it on the path.
   *
   * Download, checksum and extract are one command rather than four
   * because each command is its own shell: a working directory or a
   * variable set in one is gone by the next. Working in a temporary
   * directory also means a failed download leaves nothing behind.
   */
  {
    name: "install-cilium-cli",
    description: "Download the Cilium CLI, check it, and install it",
    runOn: CommandTarget.ControlPlane,
    command: (_config: CloudConfig, _context: any, commandResults: any) => {

      const version = commandResults["get-cilium-cli-version"].parsed.trim();
      if (version === "") {
        throw new Error("Couldn't work out which version of the Cilium CLI to install.");
      }

      const archive = "cilium-linux-${arch}.tar.gz";
      const releaseUrl = `${CLI_RELEASE_URL}/${version}`;

      return [
        DETECT_ARCH,
        "workdir=$(mktemp -d)",
        `cd "$workdir" || exit 1`,
        // --fail so that an error page doesn't get unpacked as if it
        // were the CLI
        `curl -fsSL --remote-name-all "${releaseUrl}/${archive}" "${releaseUrl}/${archive}.sha256sum" || { echo "Couldn't download the Cilium CLI ${version}" >&2; rm -rf "$workdir"; exit 1; }`,
        `sha256sum --check "${archive}.sha256sum" || { echo "The Cilium CLI download didn't match its checksum" >&2; rm -rf "$workdir"; exit 1; }`,
        `sudo tar xzf "${archive}" -C ${CLI_INSTALL_DIR} || { echo "Couldn't unpack the Cilium CLI into ${CLI_INSTALL_DIR}" >&2; rm -rf "$workdir"; exit 1; }`,
        `cd / && rm -rf "$workdir"`,
        `${CLI_INSTALL_DIR}/cilium version --client`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Put the rendered values on the node for the installer to read.
   * They're rendered here rather than there, since the file lives
   * with the repository and the node has never seen it.
   *
   * They travel on standard input, which keeps a whole YAML document
   * out of a command line and means the values file is never quoted
   * into one. Nothing in the Cilium values is secret today, but the
   * writing of a file shouldn't depend on that staying true.
   */
  {
    name: "write-cilium-values",
    description: "Write the rendered Cilium values onto the node",
    runOn: CommandTarget.ControlPlane,
    command: [
      ...writeFileCommand(REMOTE_VALUES_PATH, { mode: "0600" }),
      `echo "wrote ${REMOTE_VALUES_PATH}"`,
    ],
    stdin: (config: CloudConfig) => renderValues(config),
    output: OutputType.Raw,
  },

  /**
   * Put the Gateway API resources in the cluster.
   *
   * Before Cilium, and that ordering is the whole point. The operator
   * builds its Gateway API controller once, at startup, from what it
   * finds then: installed afterwards and Cilium has already decided
   * Gateway API is unavailable and turned it off, with nothing to say
   * so except a line in a log nobody reads.
   *
   * K3s would otherwise bring these itself, as part of Traefik. That
   * is why the K3s install leaves Traefik out: the bundle it ships
   * stops serving TLSRoute v1alpha2, and Cilium needs that version.
   */
  {
    name: "install-gateway-api",
    description: "Install the Gateway API resources Cilium's Envoy serves",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: (config: CloudConfig) => {
      const version = getGatewayApiVersion(config);

      return [
        // Server-side, which is what the Gateway API's own
        // instructions use. These schemas are large enough that the
        // annotation a client-side apply leaves behind runs into the
        // API server's limit on one.
        ...GATEWAY_API_CRDS.map((name) => {
          const url = gatewayApiCrdUrl(version, name);
          // Said rather than removed: the guard is somebody's choice,
          // and taking it away lets every resource move channel
          const guarded = GATEWAY_API_EXPERIMENTAL.includes(name)
            ? ` if kubectl get validatingadmissionpolicy ${GATEWAY_API_UPGRADE_GUARD} > /dev/null 2>&1; then echo "This cluster has the Gateway API's ${GATEWAY_API_UPGRADE_GUARD} policy, which refuses an experimental definition over a standard one. ${name} comes from the experimental channel, for the sign-in in front of environments. To allow it: kubectl delete validatingadmissionpolicy,validatingadmissionpolicybinding ${GATEWAY_API_UPGRADE_GUARD}" >&2; fi;`
            : "";
          return `kubectl apply --server-side -f ${quoteForShell(url)} || { echo "Couldn't install the ${name} resource from ${url}" >&2;${guarded} exit 1; }`;
        }),

        // The Gateway that ships with Community Cloud names the
        // namespaces its listeners may come from, and a Gateway schema
        // without that field rejects the whole manifest rather than
        // ignoring the part it doesn't know. Checked here, where it
        // can say what to do about it, rather than at the apply.
        `listeners=$(kubectl get crd gateways.gateway.networking.k8s.io -o jsonpath='{range .spec.versions[?(@.name=="v1")]}{.schema.openAPIV3Schema.properties.spec.properties.allowedListeners.type}{end}' 2>/dev/null)`,
        `[ -n "$listeners" ] || { echo "The Gateway API ${version} in this cluster has no allowedListeners on a Gateway, so ListenerSets can't attach. Pin \"network.cilium.gatewayApiVersion\" to a release that has it." >&2; exit 1; }`,
        `echo "Gateway API ${version} installed"`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Install Cilium itself, or upgrade it where it's already installed.
   *
   * "cilium install" refuses a cluster that has the release already,
   * as Helm does, so running this bundle again to change a setting
   * would fail without the upgrade. Whether it's there is Helm's own
   * record of the release, a Secret in kube-system, which is what the
   * install would trip over.
   *
   * The upgrade starts from the chart's defaults, lays the release's
   * last values over them and then this file (the CLI's default,
   * --reset-then-reuse-values). So anything the install worked out
   * for itself is kept, and anything this file says wins.
   */
  {
    name: "install-cilium",
    description: "Install Cilium with the configured values, or upgrade it to them",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: (config: CloudConfig) => {
      const flags = `--version ${quoteForShell(getCiliumVersion(config))} --values ${REMOTE_VALUES_PATH}`;
      return [
        `release=$(kubectl -n ${CILIUM_NAMESPACE} get secret -l owner=helm,name=${CILIUM_RELEASE} -o name 2>/dev/null) || { echo "Couldn't ask the cluster whether Cilium is installed" >&2; exit 1; }`,
        'if [ -n "$release" ]',
        `then echo "Cilium is installed: upgrading it" && cilium upgrade ${flags}`,
        `else echo "Installing Cilium" && cilium install ${flags}`,
        "fi",
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Wait for it to come up. The install returns once the manifests
   * are applied, well before the agents are running on every node.
   */
  {
    name: "wait-for-cilium",
    purpose: CommandPurpose.Settle,
    description: "Wait for Cilium to report itself healthy",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `cilium status --wait --wait-duration ${READY_TIMEOUT}`,
      // An upgrade that changed the configuration replaces every
      // agent, and Cilium can call itself healthy while the old ones
      // are still running on some nodes. These return straight away
      // when nothing is rolling.
      `kubectl -n ${CILIUM_NAMESPACE} rollout status daemonset/cilium --timeout=${READY_TIMEOUT}`,
      `kubectl -n ${CILIUM_NAMESPACE} rollout status deployment/cilium-operator --timeout=${READY_TIMEOUT}`,
    ],
    output: OutputType.Raw,
  },

  /**
   * The policies every cluster gets, whatever it runs: for now, that
   * no pod reaches the cloud provider's metadata service. After
   * Cilium is up, since they're its resources.
   */
  {
    name: "apply-cluster-network-policies",
    description: "Apply the network policies every cluster gets",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: "kubectl apply -f -",
    stdin: (config: CloudConfig) =>
      CLUSTER_POLICY_MANIFESTS.map((path) => renderInstallerFile(config, path)).join("\n---\n"),
    output: OutputType.Raw,
  },

  /**
   * Check the cluster got what the values asked for.
   *
   * Cilium reporting itself healthy isn't the same as the cluster
   * working, and the settings here are the ones K3s was configured
   * against: if kube-proxy replacement didn't take, K3s has already
   * been told not to run a kube-proxy and nothing is doing the job.
   */
  {
    name: "verify-cilium",
    purpose: CommandPurpose.Verify,
    description: "Verify the CNI is up and the nodes are ready",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: (config: CloudConfig, context: any) => {
      const seconds = getWaitSeconds(context, NODES_READY_SECONDS);

      const checks = [
        // Straight after an install, nodes go Ready once Cilium is up
        // on them, so it's worth waiting for. Anything only asking —
        // the doctor — wants to know whether they're Ready now, and a
        // node that isn't would otherwise hold it for the whole wait.
        seconds > 0
          ? `kubectl wait --for=condition=Ready nodes --all --timeout=${seconds}s > /dev/null`
          : "true",
        "kubectl get nodes -o wide",
        // Ready,SchedulingDisabled is a cordoned node, and still Ready
        `unready=$(kubectl get nodes --no-headers | awk '$2 !~ /^Ready/ { printf "%s (%s) ", $1, $2 }')`,
        '[ -z "$unready" ] || { echo "Not every node is Ready: $unready" >&2; exit 1; }',
      ];

      // Envoy at debug or trace logs request headers, keys and all
      checks.push(
        'envoyLog=$(cilium config view | awk \'$1 == "envoy-default-log-level" {print $2}\')',
        'case "$envoyLog" in debug|trace) echo "Cilium\'s Envoy logs at $envoyLog, which writes request headers, credentials included, to its log" >&2; exit 1 ;; esac',
      );

      // What keeps a DNS lookup in its own zone. See clusterDns.ts.
      checks.push(
        'topology=$(cilium config view | awk \'$1 == "enable-service-topology" {print $2}\')',
        '[ "$topology" = "true" ] || { echo "Cilium isn\'t routing by zone, so DNS lookups go to a CoreDNS in any region: run the cilium bundle" >&2; exit 1; }',
      );

      if (getCiliumConfig(config).kubeProxyReplacement !== false) {
        checks.push(
          'replacement=$(cilium config view | awk \'$1 == "kube-proxy-replacement" {print $2}\')',
          'echo "kube-proxy replacement: $replacement"',
          '[ "$replacement" = "true" ] || { echo "Cilium isn\'t replacing kube-proxy, but K3s was installed without one" >&2; exit 1; }',
        );
      }

      return checks;
    },
    output: OutputType.Raw,
  },

  /**
   * Check no namespace that's meant to be closed to the others is open.
   *
   * Cirrus closes each namespace with a policy of its own and writes
   * how that went into the namespace's cirrus-capabilities ConfigMap
   * (operators/cirrus/src/isolation.rs). A namespace it couldn't close
   * looks, from inside, exactly like one it did, since being reachable
   * breaks nothing. So this reads what Cirrus wrote: "failed" is a
   * namespace meant to be closed whose policy isn't in force.
   *
   * Cirrus is asked rather than the policies counted, because which
   * namespaces are left open on purpose is its to say: the cluster's
   * own, and any not labelled to be closed. A cluster without Cirrus,
   * or with one from before it did this, has nothing to report, and
   * that's said rather than failed.
   *
   * Namespaces with no label either way are listed, without failing:
   * only labelled ones are closed, so a tenant's namespace made by
   * hand stays open until someone says what it is.
   */
  {
    name: "verify-namespace-isolation",
    purpose: CommandPurpose.Verify,
    description: "Verify every namespace meant to be closed to the others is",
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `namespaces=$(kubectl get configmap -A --field-selector metadata.name=${CAPABILITIES_CONFIG_MAP} -o jsonpath='{range .items[*]}{.metadata.namespace}{"\\n"}{end}') || { echo "Couldn't read what Cirrus says of each namespace" >&2; exit 1; }`,
      'closed=0; open=0; unsaid=0; failed=""',
      "for namespace in $namespaces; do",
      // Written pretty, so the white space comes out before it's read
      `  report=$(kubectl -n "$namespace" get configmap ${CAPABILITIES_CONFIG_MAP} -o jsonpath='{.data.capabilities\\.json}' | tr -d ' \\n')`,
      '  case "$report" in',
      `    *'${ISOLATION_STATE}"failed"'*) failed="$failed $namespace" ;;`,
      `    *'${ISOLATION_STATE}"closed"'*) closed=$((closed + 1)) ;;`,
      `    *'${ISOLATION_STATE}"open"'*) open=$((open + 1)) ;;`,
      "    *) unsaid=$((unsaid + 1)) ;;",
      "  esac",
      "done",
      `[ -z "$failed" ] || { echo "These namespaces are meant to be closed to the others and aren't:$failed. Each one's ${CAPABILITIES_CONFIG_MAP} ConfigMap says why, under isolation. Until it's fixed, any pod in the cluster can reach theirs." >&2; exit 1; }`,
      `if [ "$closed" -eq 0 ] && [ "$open" -eq 0 ]; then echo "Cirrus says nothing about closing namespaces to each other: it isn't installed, or is older than the one that does"; exit 0; fi`,
      'echo "$closed namespaces closed to the others, $open left open on purpose"',
      '[ "$unsaid" -eq 0 ] || echo "$unsaid not yet looked at by Cirrus"',
      // Neither closed, nor the cluster's own, nor left open on purpose:
      // namespaces nobody has said anything about. Not a failure, since
      // other software's namespaces are meant to be left alone, but a
      // tenant's made by hand is in this list until it's labelled.
      // Kubernetes's own aren't the platform's to label, and Cilium's
      // holds only Secrets, so neither is worth listing.
      `unlabelled=$(kubectl get namespaces -l '!${ISOLATION_LABEL},!${PLATFORM_LABEL},!${BUILDS_FOR_LABEL}' -o jsonpath='{range .items[*]}{.metadata.name}{"\\n"}{end}' | grep -v -e '^kube-' -e '^cilium-secrets$' | tr '\\n' ' ')`,
      `[ -z "$unlabelled" ] || echo "Open to every pod in the cluster, with nothing said either way: $unlabelled. Label a tenant's namespace ${ISOLATION_LABEL}=on to close it, or ${ISOLATION_LABEL}=off to say it's meant to be open."`,
    ],
    output: OutputType.Raw,
  },
];
