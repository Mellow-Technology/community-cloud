/**
 * @file
 * Pod Security Admission, for the whole cluster at once.
 *
 * Without it, anyone who can make a Pod in a namespace can make a
 * privileged one, with the node's filesystem mounted, and so take the
 * node. People are given roles in their own namespaces, which is
 * exactly that.
 *
 * The API server is given a default rather than each namespace a
 * label: every namespace, including ones made later by Meteorologist
 * or by hand, is held to "baseline" unless it's one of the few listed
 * as exempt. Baseline refuses privileged containers, the host's
 * namespaces and filesystem, and added capabilities beyond a short
 * list; almost no application notices. "restricted" is warned about
 * and audited, so what's in the way of it can be seen.
 *
 * The exempt namespaces are the ones whose pods are the node's own
 * plumbing — Cilium, TopoLVM, the GPU device plugins, the node
 * exporter, Tailscale's proxies — or models that need capabilities of
 * their own. Nobody but the cluster's administrators has a role in
 * any of them. Cirrus's builders run in namespaces it makes for them,
 * labelled privileged (operators/cirrus/src/forge/builder.rs).
 *
 * The file is read by the API server only when it starts, so writing a
 * changed one restarts K3s on that server.
 */
import { CommandPurpose, CommandScope, CommandSpec, CommandTarget, OutputType } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { K3SInstallationType } from "../../util/types.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { CLUSTER_NAMESPACE } from "./packages.ts";

// Where the API server's admission settings are written, beside its
// sign in settings
export const POD_SECURITY_CONFIG_PATH = "/etc/rancher/k3s/pod-security.yaml";

/**
 * Namespaces Pod Security leaves alone, and why each one.
 *
 * - kube-system: Cilium's agents, which are the network
 * - topolvm-system: TopoLVM's node plugin, which makes volumes
 * - nvidia-device-plugin: hands GPUs to pods, through the host
 * - community-cloud: the node exporter (the host's namespaces and
 *   filesystem) and the AMD GPU device plugin
 * - cc-ai: models that ask for capabilities their runtimes need
 * - tailscale: its proxies manage network interfaces
 *
 * A configuration's "k3s.podSecurityExemptions" adds to these.
 */
export const EXEMPT_NAMESPACES = [
  "kube-system",
  "topolvm-system",
  "nvidia-device-plugin",
  CLUSTER_NAMESPACE,
  "cc-ai",
  "tailscale",
];

/**
 * Every namespace exempt from Pod Security, sorted so the file only
 * changes when the list does.
 *
 * @param config
 * @returns
 */
export function getExemptNamespaces(config: CloudConfig): string[] {
  const { k3s } = config.getConfig();
  const extra = Array.isArray(k3s?.podSecurityExemptions) ? k3s.podSecurityExemptions : [];
  return [...new Set([...EXEMPT_NAMESPACES, ...extra])].sort();
}

/**
 * The API server's admission settings: Pod Security's defaults and
 * exemptions.
 *
 * @param config
 * @returns
 */
export function buildPodSecurityConfig(config: CloudConfig): string {
  const namespaces = getExemptNamespaces(config)
    .map((namespace) => `          - ${namespace}`)
    .join("\n");

  return [
    "# Written by the Community Cloud installer (installer/src/cli/commands/PodSecurity.ts).",
    "# The API server reads it when it starts.",
    "apiVersion: apiserver.config.k8s.io/v1",
    "kind: AdmissionConfiguration",
    "plugins:",
    "  - name: PodSecurity",
    "    configuration:",
    "      apiVersion: pod-security.admission.config.k8s.io/v1",
    "      kind: PodSecurityConfiguration",
    "      defaults:",
    '        enforce: "baseline"',
    '        enforce-version: "latest"',
    '        audit: "restricted"',
    '        audit-version: "latest"',
    '        warn: "restricted"',
    '        warn-version: "latest"',
    "      exemptions:",
    "        usernames: []",
    "        runtimeClasses: []",
    "        namespaces:",
    namespaces,
    "",
  ].join("\n");
}

/**
 * The flag that has the API server read it.
 *
 * @returns
 */
export function buildPodSecurityArgs(): string[] {
  return [`--kube-apiserver-arg=admission-control-config-file=${POD_SECURITY_CONFIG_PATH}`];
}

/**
 * Whether a node is a server, where the API server runs.
 *
 * @param context
 * @returns
 */
function isServer(context: any): boolean {
  const node = context.node !== undefined && context.node !== null ? context.node : {};
  return node.type === K3SInstallationType.Server;
}

export const PodSecurityCommands: CommandSpec[] = [
  /**
   * Write the settings on each server, before K3s is installed or
   * restarted with them.
   *
   * Ahead of the install, so a new server's API server starts with
   * them. On one already running, the install script only restarts K3s
   * when its unit changes, and this file isn't part of the unit, so a
   * changed file restarts K3s here instead. An unchanged one leaves it
   * be.
   */
  {
    name: "write-pod-security-config",
    description: "Write the API server's Pod Security settings, and restart K3s if they changed",
    scope: CommandScope.EachServer,
    skipWhen: (_config: CloudConfig, context: any) => !isServer(context),
    command: [
      `sudo mkdir -p /etc/rancher/k3s || { echo "Couldn't create /etc/rancher/k3s" >&2; exit 1; }`,
      "staged=$(mktemp)",
      'cat > "$staged"',
      `if sudo cmp -s "$staged" ${POD_SECURITY_CONFIG_PATH}; then changed=no; else sudo install -o root -g root -m 0600 "$staged" ${POD_SECURITY_CONFIG_PATH} || { rm -f "$staged"; echo "Couldn't write ${POD_SECURITY_CONFIG_PATH}" >&2; exit 1; }; changed=yes; fi`,
      'rm -f "$staged"',
      `if [ "$changed" = no ]; then echo "${POD_SECURITY_CONFIG_PATH} is current"; elif systemctl is-active --quiet k3s; then sudo systemctl restart k3s || { echo "Wrote ${POD_SECURITY_CONFIG_PATH}, but couldn't restart k3s for the API server to read it" >&2; exit 1; }; echo "wrote ${POD_SECURITY_CONFIG_PATH} and restarted k3s"; else echo "wrote ${POD_SECURITY_CONFIG_PATH}"; fi`,
    ],
    stdin: buildPodSecurityConfig,
    output: OutputType.Raw,
  },
];

/**
 * Check the API server holds pods to baseline.
 *
 * Asked of the API server with a dry run, which goes through admission
 * and stores nothing: a privileged pod in "default", which no
 * configuration exempts, has to be refused. A server that wasn't
 * restarted with the settings, or reads another admission file, lets
 * it through.
 */
export const PodSecurityVerify: CommandSpec = {
  name: "verify-pod-security",
  purpose: CommandPurpose.Verify,
  description: "Verify the API server refuses privileged pods in namespaces that aren't exempt",
  runOn: CommandTarget.ControlPlane,
  env: buildKubeEnv,
  command: [
    `result=$(kubectl run cc-pod-security-check -n default --image=busybox --restart=Never --dry-run=server --overrides='{"apiVersion":"v1","spec":{"containers":[{"name":"check","image":"busybox","securityContext":{"privileged":true}}]}}' 2>&1)`,
    'case "$result" in',
    '  *PodSecurity*) echo "privileged pods are refused: Pod Security holds namespaces to baseline" ;;',
    `  *) echo "The API server let a privileged pod into \\"default\\", so Pod Security isn't holding namespaces to baseline. Run the k3s bundle on the servers, which writes ${POD_SECURITY_CONFIG_PATH} and restarts K3s with it. It said: $result" >&2; exit 1 ;;`,
    "esac",
  ],
  output: OutputType.Raw,
};
