/**
 * @file
 * A node kept for builds.
 *
 * Builds run whatever a repository's Dockerfile says, in a looser
 * sandbox than anything else on the cluster: BuildKit needs to mount
 * filesystems, so its pod runs with AppArmor's default profile off
 * (see docs/builds.md). On any node, a kernel bug reached from a build
 * puts everything else on that node at risk. A node with the "build"
 * role keeps builds apart:
 *
 * - it's tainted, community-cloud.technology/builds=true:NoSchedule
 *   (by the nodeLabels bundle, with its role), so nothing but builds is
 *   scheduled there;
 * - it gets cc-buildkit, an AppArmor profile that's containerd's
 *   default with only mount and pivot_root added, written to
 *   /etc/apparmor.d so it's loaded again at boot, and loaded now;
 * - it's labelled as having the profile, which is what tells Cirrus it
 *   can use it rather than running builds with AppArmor off.
 *
 * Cirrus puts every namespace's builder on build nodes when there are
 * any, and anywhere when there aren't.
 *
 * Requires:
 * - AppArmor, as Ubuntu has it
 */
import { CommandPurpose, CommandScope, CommandSpec, CommandTarget, OutputType } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { NodeRole } from "../../util/types.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { quoteForShell, writeFileCommand } from "../../util/shell.ts";
import { readInstallerFile } from "../../util/template.ts";
import { getClusterNodeName } from "./K3s.ts";

// The profile, its name, and where it's kept on the node
export const BUILDKIT_PROFILE = "cc-buildkit";
const PROFILE_FILE = "embed://nodes/apparmor/cc-buildkit";
const PROFILE_PATH = `/etc/apparmor.d/${BUILDKIT_PROFILE}`;

// What tells Cirrus the profile is loaded on a node, and the taint that
// keeps everything but builds off it
export const PROFILE_LABEL = "community-cloud.technology/buildkit-apparmor";
export const BUILDS_TAINT = "community-cloud.technology/builds";

/**
 * Whether the node being set up has the build role.
 *
 * @param context
 * @returns
 */
export function isBuildNode(context: any): boolean {
  const roles = context?.node?.roles;
  return Array.isArray(roles) && roles.includes(NodeRole.Build);
}

const notBuildNode = (_config: unknown, context: any) => !isBuildNode(context);

export const BuildNodeCommands: CommandSpec[] = [
  /**
   * The profile, on the node, where apparmor.service loads it at boot.
   */
  {
    name: "write-buildkit-apparmor",
    description: "Write the cc-buildkit AppArmor profile onto a build node",
    runOn: CommandTarget.Node,
    scope: CommandScope.EachNode,
    skipWhen: notBuildNode,
    command: [...writeFileCommand(PROFILE_PATH, { mode: "0644", asRoot: true }), `echo "wrote ${PROFILE_PATH}"`],
    stdin: () => readInstallerFile(PROFILE_FILE),
    output: OutputType.Raw,
  },

  /**
   * Loaded now, replacing an older copy. The path is given, since the
   * parser otherwise waits for a profile on standard input.
   */
  {
    name: "load-buildkit-apparmor",
    description: "Load the cc-buildkit AppArmor profile",
    runOn: CommandTarget.Node,
    scope: CommandScope.EachNode,
    skipWhen: notBuildNode,
    command: [
      `command -v apparmor_parser > /dev/null || { echo "This node has no AppArmor (apparmor_parser), so builds here would run with it off anyway" >&2; exit 1; }`,
      `sudo apparmor_parser -r -W ${PROFILE_PATH}`,
      `sudo grep -qx '${BUILDKIT_PROFILE} (enforce)' /sys/kernel/security/apparmor/profiles || { echo "${BUILDKIT_PROFILE} isn't loaded in enforce mode" >&2; exit 1; }`,
      `echo "${BUILDKIT_PROFILE} is loaded"`,
    ],
    output: OutputType.Raw,
  },

  /**
   * Tell Cirrus the profile is there to be used.
   */
  {
    name: "label-buildkit-apparmor",
    description: "Mark the build node as having the cc-buildkit profile",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    skipWhen: notBuildNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) =>
      `kubectl label node ${quoteForShell(getClusterNodeName(context))} --overwrite ${quoteForShell(`${PROFILE_LABEL}=${BUILDKIT_PROFILE}`)}`,
    output: OutputType.Raw,
  },

  /**
   * And check it's so, for the doctor too.
   */
  {
    name: "verify-buildkit-apparmor",
    purpose: CommandPurpose.Verify,
    description: "Check a build node has the cc-buildkit profile loaded",
    runOn: CommandTarget.Node,
    scope: CommandScope.EachNode,
    skipWhen: notBuildNode,
    command: [
      `sudo grep -qx '${BUILDKIT_PROFILE} (enforce)' /sys/kernel/security/apparmor/profiles || { echo "${BUILDKIT_PROFILE} isn't loaded: builds here run with AppArmor off until the build-node bundle runs again" >&2; exit 1; }`,
      `echo "${BUILDKIT_PROFILE} is loaded"`,
    ],
    output: OutputType.Raw,
  },
];
