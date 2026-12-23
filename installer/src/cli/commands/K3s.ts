/**
 * @file
 * Install K3s on a node, as either a server or an agent.
 *
 * Which one a node gets is its own business: the "type" on a node in
 * the configuration decides, so the same bundle can be pointed at any
 * node in the cluster.
 *
 * Both installs assume Cilium is the CNI. That means the server has to
 * be told not to bring up the things Cilium replaces, because K3s
 * bundles flannel, its own network policy controller and kube-proxy,
 * and starting those alongside Cilium leaves two implementations
 * fighting over the same datapath.
 *
 * The same goes further up the stack: Traefik and K3s's service load
 * balancer are left out too, since Community Cloud serves everything
 * through the Gateway API with Cilium's Envoy and hands out addresses
 * with Cilium's own IP management. See ALWAYS_DISABLED below.
 *
 * Every node registers on an address the others can reach. On a
 * cluster spread across sites that's its address on the Nebula mesh,
 * found on the node before K3s is installed, rather than whatever its
 * default route happens to be; see getNodeIp.
 *
 * And every kubelet gives a pod that names no seccomp profile the
 * container runtime's default one, rather than none; see
 * KUBELET_CONFIG.
 *
 * And the API server holds every namespace to Pod Security's baseline
 * unless it's exempt; see PodSecurity.ts. It also keeps a log of who
 * did what through it; see AuditLog.ts. And it encrypts Secrets
 * before they reach the datastore; see SecretsEncryption.ts.
 *
 * Requires:
 * - curl
 * - sudo, which the K3s install script uses itself for the privileged
 *   parts, so these commands don't set the sudo flag
 */
import { dirname } from "node:path";

import {
  CommandContext,
  CommandPurpose,
  CommandScope,
  CommandSpec,
  CommandTarget,
  OutputType,
} from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { K3SInstallationType } from "../../util/types.ts";
import { NEBULA_INTERFACE_PREFIX } from "../../util/interfaces.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { ReleaseK3sCoreDnsCommands } from "./ClusterDns.ts";
import { K3S_COMPONENT } from "../../util/clusterDns.ts";
import { getWaitSeconds, quoteForShell, waitUntil, writeFileCommand } from "../../util/shell.ts";
import {
  AUTHENTICATION_CONFIG_PATH,
  SignInClient,
  buildApiServerAuthArgs,
  buildAuthenticationConfig,
  signsInThroughAuthentik,
} from "./ClusterSignIn.ts";
import { usesNebula } from "./NebulaNetwork.ts";
import { PodSecurityCommands, PodSecurityVerify, buildPodSecurityArgs } from "./PodSecurity.ts";
import { AuditLogCommands, AuditLogVerify, buildAuditLogArgs } from "./AuditLog.ts";
import {
  buildSecretsEncryptionArgs,
  SecretsEncryptionFinish,
  SecretsEncryptionPrepare,
  SecretsEncryptionVerify,
} from "./SecretsEncryption.ts";
import { DEFAULT_CLUSTER_CIDR } from "../../util/clusterNetwork.ts";

// Where the install script comes from
const K3S_INSTALL_URL = "https://get.k3s.io";

// How long to wait for a freshly installed node to come up before
// giving up on it
const READY_TIMEOUT_SECONDS = 180;

// A Kubernetes node name has to be a DNS label
const NODE_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * K3s components Community Cloud always leaves out.
 *
 * Each is replaced by something of Community Cloud's own, and none is
 * a matter of taste:
 *
 * - traefik: Community Cloud serves everything through the Gateway API
 *   and Cilium's own Envoy. K3s's Traefik brings its own Gateway API
 *   CRDs, and a current bundle of those stops serving TLSRoute
 *   v1alpha2, which Cilium's Gateway API controller needs. With them
 *   in the cluster the Cilium operator either quietly turns Gateway
 *   API off or, once it restarts, crashes outright.
 * - servicelb: Cilium's load balancer IP management hands out the
 *   addresses instead, which is what the gateway bundle sets up. Left
 *   on, K3s puts a host-port DaemonSet in front of every LoadBalancer
 *   Service and the two fight over the same ports.
 * - local-storage: TopoLVM provisions node local volumes, and
 *   Community Cloud ships its own default storage class. K3s's
 *   local-path provisioner also marks itself the default, and
 *   Kubernetes allows exactly one — with two, a claim that names no
 *   class gets neither and waits forever.
 * - coredns: K3s runs one CoreDNS pod, and puts its manifest back
 *   whenever it changes, so there's no having one in every zone with
 *   it on. The cluster-dns bundle applies the installer's instead. On
 *   a cluster that has K3s's, a restart with it newly disabled would
 *   delete it and take DNS with it: release-k3s-coredns, just before
 *   the install below, is what stops that. See ClusterDns.ts.
 *
 * Anything a configuration disables is added to these rather than
 * replacing them.
 */
const ALWAYS_DISABLED = ["traefik", "servicelb", "local-storage", K3S_COMPONENT];

// How long the API server keeps Events, which is an hour unless told.
// Cirrus records what happens to an application as Events (rollouts,
// migrations, pods going wrong), and an hour is gone before anyone
// asks what happened overnight. A day covers that without the
// datastore holding much more: Events are small, and one that repeats
// is counted rather than written again.
export const EVENT_TTL = "24h";

/**
 * Where K3s points the kubelet for its drop-in configuration, and the
 * file Community Cloud adds there.
 *
 * A drop-in rather than a --kubelet-arg, because a flag doesn't take:
 * K3s starts the kubelet with --config-dir and writes its own settings
 * there as a whole KubeletConfiguration, and with that in play a field
 * the files leave out comes back false whatever the flag said. Seen on
 * K3s v1.36.5: "--seccomp-default=true" on the command line, and
 * "seccompDefault": false in what the kubelet reported. Files in the
 * directory are merged in name order after K3s's own 00-k3s-defaults,
 * and K3s leaves other files there alone.
 */
const KUBELET_CONFIG_DIR = "/var/lib/rancher/k3s/agent/etc/kubelet.conf.d";
const KUBELET_CONFIG_PATH = `${KUBELET_CONFIG_DIR}/50-community-cloud.conf`;

/**
 * What every kubelet is given, server or agent.
 *
 * - seccompDefault: a pod that doesn't ask for a seccomp profile gets
 *   the runtime's default one (RuntimeDefault) instead of none. Left
 *   off, which is Kubernetes's own default, such a pod can make every
 *   system call — keyctl, bpf, unshare, mount, pivot_root — and those
 *   are behind a good share of container escapes and kernel privilege
 *   escalations. The default profile refuses them and almost no
 *   application notices. Privileged containers are exempt, as the
 *   kubelet never filters them, and a workload that really needs more
 *   says so in its own manifest. It applies to containers as they're
 *   created, so pods already running keep what they started with
 *   until they're replaced.
 */
export const KUBELET_CONFIG = [
  "apiVersion: kubelet.config.k8s.io/v1beta1",
  "kind: KubeletConfiguration",
  "seccompDefault: true",
  "",
].join("\n");

// How the doctor finds the setting in what a kubelet reports of its
// configuration
const SECCOMP_DEFAULT_PATTERN = '"seccompDefault":[a-z]*';

/**
 * The k3s section of a Community Cloud configuration.
 *
 * - token: the cluster token, shared by the server and its agents
 * - version / channel: pin the K3s release, otherwise the install
 *   script takes the current stable one
 * - clusterCidr: the pod network CIDR
 * - disable: K3s packaged components to leave out, e.g. "traefik"
 * - extraServerArgs / extraAgentArgs: anything else to pass through
 */
interface K3sConfig {
  token?: string;
  version?: string;
  channel?: string;
  clusterCidr?: string;
  disable?: string[];
  extraServerArgs?: string[];
  extraAgentArgs?: string[];
  signInClients?: SignInClient[];
  podSecurityExemptions?: string[];
}

/**
 * Read the k3s section of the configuration.
 *
 * @param config
 * @returns
 */
function getK3sConfig(config: CloudConfig): K3sConfig {
  const { k3s } = config.getConfig();
  return k3s !== undefined && k3s !== null ? k3s : {};
}

/**
 * Whether Cilium is taking over from kube-proxy. This mirrors
 * kubeProxyReplacement in the Cilium values, which is on by default,
 * and decides whether K3s should start kube-proxy at all.
 *
 * @param config
 * @returns
 */
function replacesKubeProxy(config: CloudConfig): boolean {
  return config.getNetworkSection("cilium").kubeProxyReplacement !== false;
}

/**
 * The cluster token. Agents use it to join, and the server is
 * installed with it so that they can.
 *
 * @param config
 * @returns
 */
function getToken(config: CloudConfig): string {
  const { token } = getK3sConfig(config);
  if (token === undefined || token === "") {
    throw new Error(
      'No K3s token is set in the configuration. Add one under "k3s.token".',
    );
  }

  return token;
}

/**
 * Whether the node being installed is a server or an agent.
 *
 * @param context
 * @returns
 */
function getInstallationType(context: any): K3SInstallationType {
  const type = context.node !== undefined && context.node !== null
    ? context.node.type
    : undefined;

  if (type !== K3SInstallationType.Server && type !== K3SInstallationType.Agent) {
    throw new Error(
      `Node "${context.nodeName}" doesn't say whether it's a server or an agent. Set "type" on it to "${K3SInstallationType.Server}" or "${K3SInstallationType.Agent}".`,
    );
  }

  return type;
}

/**
 * The systemd unit the install leaves behind, which differs between
 * the two installation types.
 *
 * @param context
 * @returns
 */
function getServiceName(context: any): string {
  return getInstallationType(context) === K3SInstallationType.Server
    ? "k3s"
    : "k3s-agent";
}

/**
 * The name the node should register under.
 *
 * Node names are DNS labels, while the names in a configuration are
 * written for people to read ("Mamoru BKK"), so we take the first of
 * the name and the address that can serve as one. Finding neither
 * leaves K3s to fall back to the machine's hostname, which preflight
 * stops on before an install gets this far.
 *
 * @param context
 * @returns
 */
export function getNodeName(context: any): string | undefined {
  const node = context.node !== undefined && context.node !== null ? context.node : {};

  for (const candidate of [node.nodeName, node.name, node.address]) {
    if (typeof candidate === "string" && NODE_NAME.test(candidate.toLowerCase())) {
      return candidate.toLowerCase();
    }
  }

  return undefined;
}

/**
 * What this node is called in the cluster, insisting on an answer.
 *
 * The same name K3s registers it under, so anything acting on the node
 * by name and the node itself always agree about which machine is
 * meant. Where getNodeName answers with nothing, for preflight to
 * report, this throws: a command that has to name a node and can't is
 * a command that would act on the wrong one or on none.
 *
 * @param context
 * @returns
 */
export function getClusterNodeName(context: CommandContext): string {
  const name = getNodeName(context);

  if (name === undefined) {
    throw new Error(
      `Couldn't work out what "${context.nodeName}" is called in the cluster. Give the node a name or address that can be a DNS label, or set "nodeName" on it.`,
    );
  }

  return name;
}

/**
 * The address a node says it should register on, if it says.
 *
 * @param context
 * @returns
 */
function getConfiguredNodeIp(context: any): string | undefined {
  const node = context.node !== undefined && context.node !== null ? context.node : {};
  return typeof node.nodeIp === "string" && node.nodeIp !== "" ? node.nodeIp : undefined;
}

/**
 * The address the node is reached at from outside the cluster, if
 * the configuration gives one. K3s can't work this out: on a machine
 * behind NAT, or one holding a public address alongside the mesh,
 * nothing on the node says which is the outside.
 *
 * @param context
 * @returns
 */
function getNodeExternalIp(context: any): string | undefined {
  const node = context.node !== undefined && context.node !== null ? context.node : {};
  return typeof node.nodeExternalIp === "string" && node.nodeExternalIp !== ""
    ? node.nodeExternalIp
    : undefined;
}

/**
 * The address the node registers on in the cluster, and so the one
 * every other node reaches its pods through.
 *
 * Left to itself K3s takes the address of the default route, which is
 * right for a cluster on one network and wrong for one spread across
 * several: a machine behind a router at home registers its LAN address,
 * and a node at another site can't reach it. Cilium tunnels between
 * nodes' registered addresses, so pods on the two would never meet.
 *
 * So a node on the Nebula mesh registers on its mesh address, which
 * every other node can reach. What find-node-ip found is used where
 * it ran; otherwise the configuration's own "nodeIp", which is also
 * what overrides the mesh.
 *
 * @param context
 * @returns undefined to leave it to K3s
 */
export function getNodeIp(context: any): string | undefined {
  const configured = getConfiguredNodeIp(context);
  if (configured !== undefined) {
    return configured;
  }

  return typeof context.nodeIp === "string" && context.nodeIp !== "" ? context.nodeIp : undefined;
}

/**
 * The flags saying which addresses the node registers on.
 *
 * Both a server and an agent take these, unlike the networking flags
 * only a server is given.
 *
 * @param context
 * @returns
 */
function buildAddressArgs(context: any): string[] {
  const args: string[] = [];

  const nodeIp = getNodeIp(context);
  if (nodeIp !== undefined) {
    args.push(`--node-ip=${nodeIp}`);
  }

  const externalIp = getNodeExternalIp(context);
  if (externalIp !== undefined) {
    args.push(`--node-external-ip=${externalIp}`);
  }

  return args;
}

/**
 * Build the arguments K3s is started with.
 *
 * Anything K3s reads from the environment is left out of here on
 * purpose and passed as a variable instead, so this only carries the
 * settings that have nowhere else to go.
 *
 * @param config
 * @param context
 * @returns
 */
function buildInstallExec(config: CloudConfig, context: any): string {
  const { clusterCidr, disable, extraServerArgs, extraAgentArgs } = getK3sConfig(config);
  const installationType = getInstallationType(context);

  // The agent takes no Cilium flags of its own. Agents are handed
  // their networking configuration by the server when they join, so
  // the server disabling kube-proxy covers them too, and K3s rejects
  // --disable-kube-proxy on an agent outright.
  if (installationType === K3SInstallationType.Agent) {
    const agentArgs = extraAgentArgs !== undefined ? extraAgentArgs : [];
    return [K3SInstallationType.Agent, ...buildAddressArgs(context), ...agentArgs].join(" ");
  }

  const args = [
    K3SInstallationType.Server,

    // Which of its addresses the rest of the cluster reaches it on
    ...buildAddressArgs(context),

    // Cilium is the CNI, so K3s shouldn't bring up flannel
    "--flannel-backend=none",

    // Cilium enforces network policy
    "--disable-network-policy",

    // Pod IPs come from Cilium's pool, so both sides need to agree
    `--cluster-cidr=${clusterCidr !== undefined ? clusterCidr : DEFAULT_CLUSTER_CIDR}`,
  ];

  // Cilium's eBPF datapath does kube-proxy's job when it's set to
  if (replacesKubeProxy(config)) {
    args.push("--disable-kube-proxy");
  }

  // Packaged components the cluster doesn't want, and the ones it
  // can't have alongside Cilium
  const excluded = new Set([
    ...ALWAYS_DISABLED,
    ...(disable !== undefined ? disable : []),
  ]);

  for (const component of excluded) {
    args.push(`--disable=${component}`);
  }

  // Trusting Authentik to say who someone is, for Headlamp and kubectl,
  // which talk to the API as whoever signed in. See ClusterSignIn.ts.
  args.push(...buildApiServerAuthArgs(config));

  // Pod Security's defaults and exemptions. See PodSecurity.ts.
  args.push(...buildPodSecurityArgs());

  // A record of who does what through the API. See AuditLog.ts.
  args.push(...buildAuditLogArgs());

  // How long what happened stays readable. See EVENT_TTL.
  args.push(`--kube-apiserver-arg=event-ttl=${EVENT_TTL}`);

  // Secrets encrypted in the datastore. See SecretsEncryption.ts.
  args.push(...buildSecretsEncryptionArgs(context));

  return [...args, ...(extraServerArgs !== undefined ? extraServerArgs : [])].join(" ");
}

/**
 * Build the environment the install script runs with.
 *
 * K3s reads most of what it needs from the environment, so settings go
 * here rather than into flags wherever it offers the choice. None of
 * this is secret: it's the release to install, the name to register
 * under and the server to join.
 *
 * @param config
 * @param context
 * @returns
 */
function buildInstallEnv(config: CloudConfig, context: any): Record<string, string | undefined> {
  const { version, channel } = getK3sConfig(config);
  const installationType = getInstallationType(context);

  const env: Record<string, string | undefined> = {
    // The subcommand and everything with no environment variable
    INSTALL_K3S_EXEC: buildInstallExec(config, context),

    // Otherwise K3s takes whatever the machine calls itself
    K3S_NODE_NAME: getNodeName(context),

    // Left unset unless the configuration pins a release
    INSTALL_K3S_VERSION: version,
    INSTALL_K3S_CHANNEL: channel,
  };

  if (installationType === K3SInstallationType.Agent) {
    // Where to find the cluster to join
    env["K3S_URL"] = config.getControlPlaneUrl();
  }

  // Nothing sets K3S_KUBECONFIG_MODE. The kubeconfig holds
  // cluster-admin and stays readable by root alone, as K3s writes it;
  // what talks to the cluster goes through sudo instead. See
  // buildClusterToolPrelude.

  return env;
}

/**
 * The part of the environment that has to stay off the command line.
 *
 * The cluster token is the whole of the cluster's security: anything
 * holding it can join a node, and a node can read every secret
 * scheduled onto it. Written into the command it would be in the
 * shell's own arguments, which every user on the machine can read from
 * a process listing, and in any error message quoting the command
 * back. Passing it as a secret sends it over standard input instead,
 * where the shell reads it and exports it without it ever appearing in
 * an argument list.
 *
 * @param config
 * @returns
 */
function buildInstallSecrets(config: CloudConfig): Record<string, string> {
  return {
    // Shared by the server and every agent that joins it
    K3S_TOKEN: getToken(config),
  };
}

/**
 * Fetch the install script and run it.
 *
 * The script works out that it isn't root and uses sudo for the parts
 * that need it, so this runs as the connecting user and the
 * environment survives to reach it.
 *
 * It is fetched to a file first rather than piped straight into a
 * shell. In a pipeline the shell's exit status is the one that counts,
 * so a curl that fails hands an empty script to a shell that reads
 * nothing, does nothing, and reports success. That is a miserable
 * thing to debug: the install looks like it worked and the node never
 * comes up.
 */
const INSTALL_SCRIPT = [
  "installer=$(mktemp)",
  `curl -fsSL ${K3S_INSTALL_URL} -o "$installer" || { echo "Couldn't download the K3s install script from ${K3S_INSTALL_URL}" >&2; rm -f "$installer"; exit 1; }`,
  `test -s "$installer" || { echo "The K3s install script came back empty" >&2; rm -f "$installer"; exit 1; }`,
  'sh "$installer"',
  "code=$?",
  'rm -f "$installer"',
  "exit $code",
];

// Where K3s can be told to hand the API server a flag: the unit the
// install script writes, with its arguments in it, and K3s's own
// configuration files
const K3S_FLAG_SOURCES = [
  "/etc/systemd/system/k3s.service",
  "/etc/rancher/k3s/config.yaml",
  "/etc/rancher/k3s/config.yaml.d/*.yaml",
];

/**
 * Writing the API server's sign in settings, and checking it reads
 * them.
 *
 * Part of the k3s bundle, ahead of the server that's told to read
 * them, and the whole of the cluster-sign-in bundle. That one is for a
 * cluster that's already running: the file is rewritten on every run
 * and reread by the API server when it changes, so a client added to
 * the configuration, or a package like Meteorologist that brings one,
 * needs only this, and not K3s installed again.
 *
 * The check is what makes that true rather than hopeful. A file the
 * API server was never told about is read by nobody, and a cluster
 * whose sign in was first set up by hand can be handing it another
 * file from somewhere else — which wins, whatever this one says.
 *
 * @returns
 */
function signInCommands(): CommandSpec[] {
  const path = AUTHENTICATION_CONFIG_PATH;
  const skipWhen = (config: CloudConfig, context: any) =>
    getInstallationType(context) !== K3SInstallationType.Server || !signsInThroughAuthentik(config);
  const stdin = (config: CloudConfig) => buildAuthenticationConfig(config) ?? "";

  return [
    {
      name: "write-authentication-config",
      description: "Write the API server's settings for signing in through Authentik",
      scope: CommandScope.EachServer,
      skipWhen,
      command: [
        `sudo mkdir -p ${dirname(path)} || { echo "Couldn't create ${dirname(path)}" >&2; exit 1; }`,
        ...writeFileCommand(path, { asRoot: true }),
        `echo "wrote ${path}"`,
      ],
      stdin,
      output: OutputType.Raw,
    },
    {
      name: "verify-authentication-config",
      purpose: CommandPurpose.Verify,
      description: "Verify the API server reads the sign in settings, and that they're current",
      scope: CommandScope.EachServer,
      skipWhen,
      command: [
        `sudo test -f ${path} || { echo "${path} isn't there, so nobody can sign in to the cluster through Authentik. Run the cluster-sign-in bundle to write it." >&2; exit 1; }`,
        `sudo cmp -s - ${path} || { echo "${path} isn't what the configuration says: a sign in client has been added or taken away since it was written. Run the cluster-sign-in bundle to rewrite it; the API server rereads it without restarting." >&2; exit 1; }`,
        // Every authentication-config K3s is given, and where from
        `found=$(for f in ${K3S_FLAG_SOURCES.join(" ")}; do [ -f "$f" ] && sudo grep -Ho "authentication-config=[^\\"'[:space:],]*" "$f"; done | sort -u)`,
        `others=$(printf '%s\\n' "$found" | grep -v ":authentication-config=${path}$" | grep . || true)`,
        `[ -z "$others" ] || { echo "K3s also hands the API server another authentication-config, which it reads in place of ${path}:" >&2; printf '%s\\n' "$others" >&2; echo "Take that out of wherever it's written, then run the k3s bundle on this server, which restarts K3s with ${path}." >&2; exit 1; }`,
        `[ -n "$found" ] || { echo "K3s isn't started with authentication-config=${path}, so the API server never reads it. Run the k3s bundle on this server, which restarts K3s with it." >&2; exit 1; }`,
        `echo "the API server reads ${path}, and it's current:"`,
        `printf '%s\\n' "$found"`,
      ],
      stdin,
      output: OutputType.Raw,
    },
  ];
}

/**
 * The cluster-sign-in bundle: the sign in settings alone, on every
 * server, for a cluster that's already running. See signInCommands.
 */
export const ClusterSignInCommands: CommandSpec[] = signInCommands();

export const K3sCommands: CommandSpec[] = [
  /**
   * Work out which address the node registers on, before anything is
   * installed with it.
   *
   * A "nodeIp" in the configuration is checked rather than trusted:
   * K3s told to use an address the machine doesn't have fails to start,
   * and says so only in its own logs. Without one, a cluster on Nebula
   * uses the node's address on the mesh, and a node that isn't on the
   * mesh stops here — registering it on its local address instead
   * would install cleanly and leave it unable to reach anything at
   * another site.
   *
   * Changes nothing, so the doctor asks it too.
   */
  {
    name: "find-node-ip",
    purpose: CommandPurpose.Require,
    description: "Find the address the node registers on in the cluster",
    skipWhen: (config: CloudConfig, context: any) =>
      getConfiguredNodeIp(context) === undefined && !usesNebula(config),
    command: (_config: CloudConfig, context: any) => {
      const configured = getConfiguredNodeIp(context);

      if (configured !== undefined) {
        const quoted = quoteForShell(configured);

        return [
          `ip -o addr show | awk '{ split($4, a, "/"); print a[1] }' | grep -qxF ${quoted} || { echo "\\"nodeIp\\" is ${configured}, which isn't an address this node has, so K3s would fail to start on it. These are the ones it has:" >&2; ip -o addr show >&2; exit 1; }`,
          `echo ${quoted}`,
        ];
      }

      return [
        `address=$(ip -o -4 addr show | awk '$2 ~ /^${NEBULA_INTERFACE_PREFIX}/ { split($4, a, "/"); print a[1]; exit }')`,
        `[ -n "$address" ] || { echo "The cluster is on a Nebula network and this node has no address on it — no ${NEBULA_INTERFACE_PREFIX}* interface with an IPv4 address. Registered on its local address instead, it couldn't reach nodes at other sites. The nebula steps should have put it there: check dnclient on it (sudo dnclient info), or set \\"nodeIp\\" on it to say which address to use." >&2; exit 1; }`,
        'echo "$address"',
      ];
    },
    output: OutputType.Raw,
    saveToContext: (output: any) => ({
      nodeIp: output.parsed.trim(),
    }),
  },

  ...signInCommands(),

  // Before the server is installed, which reads them as it starts
  ...PodSecurityCommands,
  ...AuditLogCommands,

  // While a server that has been running without it is still up, and
  // before the install restarts it with the flag
  SecretsEncryptionPrepare,

  /**
   * Give the kubelet Community Cloud's own settings, before K3s is
   * installed or restarted with them.
   *
   * Written ahead of the install so a new node's kubelet starts with
   * them. On a node already running, the install script only restarts
   * K3s when its unit changes, and this file isn't part of the unit,
   * so a changed file restarts K3s here instead. An unchanged one
   * leaves it be.
   */
  {
    name: "write-kubelet-config",
    description: "Write the kubelet's settings, and restart K3s if they changed",
    command: (_config: CloudConfig, context: any) => {
      const service = getServiceName(context);

      return [
        `sudo mkdir -p ${KUBELET_CONFIG_DIR} || { echo "Couldn't create ${KUBELET_CONFIG_DIR}" >&2; exit 1; }`,
        "staged=$(mktemp)",
        'cat > "$staged"',
        `if sudo cmp -s "$staged" ${KUBELET_CONFIG_PATH}; then changed=no; else sudo install -o root -g root -m 0644 "$staged" ${KUBELET_CONFIG_PATH} || { rm -f "$staged"; echo "Couldn't write ${KUBELET_CONFIG_PATH}" >&2; exit 1; }; changed=yes; fi`,
        'rm -f "$staged"',
        `if [ "$changed" = no ]; then echo "${KUBELET_CONFIG_PATH} is current"; elif systemctl is-active --quiet ${service}; then sudo systemctl restart ${service} || { echo "Wrote ${KUBELET_CONFIG_PATH}, but couldn't restart ${service} for the kubelet to read it" >&2; exit 1; }; echo "wrote ${KUBELET_CONFIG_PATH} and restarted ${service}"; else echo "wrote ${KUBELET_CONFIG_PATH}"; fi`,
      ];
    },
    stdin: () => KUBELET_CONFIG,
    output: OutputType.Raw,
  },

  // Before the server is restarted with K3s's CoreDNS disabled, so
  // that K3s leaves it running. See ClusterDns.ts.
  ...ReleaseK3sCoreDnsCommands,

  /**
   * Install the servers.
   *
   * Servers and agents are two steps rather than one because they are
   * genuinely ordered: an agent joins a server, so there has to be a
   * server listening before any agent tries. Running them as separate
   * scopes is what lets every server come up together, and then every
   * agent come up together, without either waiting on a node it
   * doesn't need.
   *
   * The shell is the same either way — the install script reads the
   * environment to know which it is building — so both share it.
   */
  {
    name: "install-k3s-server",
    description: "Install K3s and start it as a server",
    scope: CommandScope.EachServer,
    skipWhen: (_config: CloudConfig, context: any) =>
      getInstallationType(context) !== K3SInstallationType.Server,
    env: buildInstallEnv,
    secretEnv: buildInstallSecrets,
    command: INSTALL_SCRIPT,
    output: OutputType.Raw,
  },

  /**
   * And then the agents, which need one to join.
   */
  {
    name: "install-k3s-agent",
    description: "Install K3s and join it to the cluster as an agent",
    scope: CommandScope.EachAgent,
    skipWhen: (_config: CloudConfig, context: any) =>
      getInstallationType(context) !== K3SInstallationType.Agent,
    env: buildInstallEnv,
    secretEnv: buildInstallSecrets,
    command: INSTALL_SCRIPT,
    output: OutputType.Raw,
  },

  /**
   * Wait for the service to settle. The install script returns once
   * systemd has been told to start K3s, which is a good while before
   * an agent has actually talked to the server.
   */
  {
    name: "wait-for-k3s",
    purpose: CommandPurpose.Settle,
    description: "Wait for the K3s service to come up",
    command: (_config: CloudConfig, context: any) => {
      const service = getServiceName(context);

      return [
        waitUntil(`systemctl is-active --quiet ${service}`, getWaitSeconds(context, READY_TIMEOUT_SECONDS)),
        `systemctl is-active --quiet ${service} || { echo "${service} didn't come up within ${READY_TIMEOUT_SECONDS}s" >&2; systemctl status ${service} --no-pager --lines=20 >&2; exit 1; }`,
        `echo "${service} is active"`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Check the node is actually working rather than merely running.
   *
   * A server can be asked directly, since it has a kubeconfig. An
   * agent has no way to query the cluster, so we look for the
   * credentials the server issues it: they only appear once the agent
   * has reached the server, been accepted, and had its certificate
   * signed, which is the whole of what joining means.
   */
  {
    name: "verify-k3s",
    purpose: CommandPurpose.Verify,
    description: "Verify the node has joined and is working",
    command: (_config: CloudConfig, context: any) => {
      if (getInstallationType(context) === K3SInstallationType.Server) {
        const nodeName = getNodeName(context);

        return [
          waitUntil("sudo k3s kubectl get nodes >/dev/null 2>&1", getWaitSeconds(context, READY_TIMEOUT_SECONDS)),
          "sudo k3s kubectl get nodes -o wide",
          nodeName !== undefined
            ? `sudo k3s kubectl get node ${quoteForShell(nodeName)} >/dev/null || { echo "${nodeName} hasn't registered with the cluster" >&2; exit 1; }`
            : "true",
        ];
      }

      // Written by the agent only after the server has accepted it
      const kubeletConfig = "/var/lib/rancher/k3s/agent/kubelet.kubeconfig";
      const clientCert = "/var/lib/rancher/k3s/agent/client-kubelet.crt";

      return [
        waitUntil(`sudo test -s ${kubeletConfig} && sudo test -s ${clientCert}`, getWaitSeconds(context, READY_TIMEOUT_SECONDS)),
        `sudo test -s ${kubeletConfig} || { echo "The agent never got a kubelet config, so it hasn't joined the cluster" >&2; exit 1; }`,
        `sudo test -s ${clientCert} || { echo "The agent never got a signed client certificate, so the server hasn't accepted it" >&2; exit 1; }`,
        // The certificate is issued by the cluster CA and names the
        // node, so it says which cluster accepted it and as what
        `echo "joined as: $(sudo openssl x509 -in ${clientCert} -noout -subject 2>/dev/null)"`,
        `echo "server: $(sudo awk '/server:/ {print $2; exit}' ${kubeletConfig})"`,
        // Containers won't start without this
        `sudo test -S /run/k3s/containerd/containerd.sock || { echo "containerd isn't listening, so the agent can't run workloads" >&2; exit 1; }`,
        'echo "containerd is up"',
      ];
    },
    output: OutputType.Raw,
  },

  // Once the server is back and answering, with the flag
  SecretsEncryptionFinish,

  /**
   * Check the cluster has the node on the addresses it was meant to.
   *
   * The flags only say what K3s was asked for. A node installed before
   * they were set, or one whose flags were changed by hand, can be
   * running quite happily on another address — and the cluster's own
   * record of the node is what Cilium tunnels to, so that's the one
   * asked.
   */
  {
    name: "verify-node-ip",
    purpose: CommandPurpose.Verify,
    description: "Verify the node is registered on the addresses it should be",
    runOn: CommandTarget.ControlPlane,

    // kubectl, so it runs on a server, once for each node it asks about
    scope: CommandScope.EachNode,
    skipWhen: (_config: CloudConfig, context: any) =>
      getNodeIp(context) === undefined && getNodeExternalIp(context) === undefined,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      // A DNS label, so safe to print as it is inside the messages
      const nodeName = getClusterNodeName(context);
      const name = quoteForShell(nodeName);
      const checks = [
        waitUntil(`kubectl get node ${name} > /dev/null 2>&1`, getWaitSeconds(context, READY_TIMEOUT_SECONDS)),
        `kubectl get node ${name} > /dev/null || { echo "The cluster has no node called ${nodeName}" >&2; exit 1; }`,
      ];

      // An address of each type per IP family, space separated, so a
      // dual-stack node's IPv4 is found among its two
      const expected: [string, string | undefined, string][] = [
        ["InternalIP", getNodeIp(context), "nodeIp"],
        ["ExternalIP", getNodeExternalIp(context), "nodeExternalIp"],
      ];

      for (const [type, address, key] of expected) {
        if (address === undefined) {
          continue;
        }

        checks.push(
          `found=$(kubectl get node ${name} -o jsonpath='{.status.addresses[?(@.type=="${type}")].address}')`,
          `echo " $found " | grep -qF ${quoteForShell(` ${address} `)} || { echo "${nodeName} is registered with ${type} \${found:-none}, not ${address}. It was installed without \\"${key}\\", or its K3s flags were changed since — run the k3s bundle on it again." >&2; exit 1; }`,
          `echo "${type} ${address}"`,
        );
      }

      return checks;
    },
    output: OutputType.Raw,
  },

  /**
   * Check the node runs the K3s release the configuration pins.
   *
   * Asked of the cluster rather than of the binary on the node. The
   * kubelet reports the version it's running, so a node whose binary
   * was replaced without K3s restarting reads as what it still is.
   * Nothing to compare when no version is pinned: a channel moves, and
   * without either the install took whatever was current.
   */
  {
    name: "verify-k3s-version",
    purpose: CommandPurpose.Verify,
    description: "Verify the node runs the pinned K3s release",
    runOn: CommandTarget.ControlPlane,

    // kubectl, so it runs on a server, once for each node it asks about
    scope: CommandScope.EachNode,
    skipWhen: (config: CloudConfig) => getK3sConfig(config).version === undefined,
    env: buildKubeEnv,
    command: (config: CloudConfig, context: any) => {
      const nodeName = getClusterNodeName(context);
      const name = quoteForShell(nodeName);
      const version = getK3sConfig(config).version!;

      return [
        `running=$(kubectl get node ${name} -o jsonpath='{.status.nodeInfo.kubeletVersion}') || { echo "The cluster has no node called ${nodeName}" >&2; exit 1; }`,
        `[ "$running" = ${quoteForShell(version)} ] || { echo "${nodeName} is running K3s \${running:-unknown}, not ${version}, which \\"k3s.version\\" pins. Run the k3s bundle on it again to bring it in line." >&2; exit 1; }`,
        `echo "K3s $running"`,
      ];
    },
    output: OutputType.Raw,
  },

  /**
   * Check the node's kubelet gives pods the runtime's seccomp profile
   * when they don't name one.
   *
   * Asked of the kubelet itself, through the API server, since what it
   * ended up with is what counts. The file being there isn't enough: a
   * node installed before it, one whose K3s hasn't restarted since, or
   * one with another drop-in turning it back off all read as what they
   * are. A kubelet with the setting off may leave it out of what it
   * reports altogether, so missing counts as off. Waits a while first,
   * when it can, for a kubelet that has only just restarted.
   */
  {
    name: "verify-seccomp-default",
    purpose: CommandPurpose.Verify,
    description: "Verify the node's kubelet applies the default seccomp profile",
    runOn: CommandTarget.ControlPlane,

    // kubectl, so it runs on a server, once for each node it asks about
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const nodeName = getClusterNodeName(context);
      const name = quoteForShell(nodeName);

      const path = `/api/v1/nodes/${name}/proxy/configz`;

      return [
        waitUntil(
          `kubectl get --raw ${path} 2>/dev/null | grep -qF '"seccompDefault":true'`,
          getWaitSeconds(context, READY_TIMEOUT_SECONDS),
        ),
        `configz=$(kubectl get --raw ${path}) || { echo "Couldn't read ${nodeName}'s kubelet configuration" >&2; exit 1; }`,
        `setting=$(printf '%s' "$configz" | grep -o '${SECCOMP_DEFAULT_PATTERN}' | head -n 1 | cut -d: -f2)`,
        `[ "$setting" = true ] || { echo "${nodeName}'s kubelet has seccompDefault \${setting:-unset}, so a pod that names no seccomp profile runs with none and can make any system call. Run the k3s bundle on it again, which writes ${KUBELET_CONFIG_PATH} and restarts K3s, then drain it so its pods are recreated with the profile." >&2; exit 1; }`,
        'echo "seccompDefault true"',
      ];
    },
    output: OutputType.Raw,
  },

  PodSecurityVerify,
  AuditLogVerify,
  SecretsEncryptionVerify,
];
