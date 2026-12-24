/**
 * @file
 * Upgrading a node's operating system without losing what runs on it.
 *
 * Two kinds of update, handled apart:
 *
 * - Security fixes to ordinary packages install themselves, through
 *   Ubuntu's unattended-upgrades. The "os-updates" bundle turns that
 *   on.
 * - The kernel, graphics drivers and what the cluster runs on are held
 *   back from it. A kernel takes effect at the next restart, whoever
 *   causes it, so one that installed itself is first tried by accident
 *   and on any number of nodes at once. Those are for "upgrade-os",
 *   which takes one node at a time and checks it before the next.
 *
 * kured and Rancher's system-upgrade-controller both coordinate
 * restarts from inside the cluster. Neither knows the things that
 * decide whether a restart is safe here: that every Postgres is a
 * single instance whose disruption budget never lets it be evicted,
 * or that a kernel can boot, go Ready and still hang Postgres, as one
 * did by having AppArmor deny a signal it uses.
 *
 * An upgrade is several runs of commands with a restart in the middle,
 * so what has to survive it is kept on the Node, in an annotation:
 * which databases were put into maintenance, and what was already
 * unwell. An upgrade that stops partway is carried on by running it
 * again, from any machine.
 *
 * NVIDIA's driver is a kernel module, built for one kernel. Ubuntu
 * ships it for each of its kernels as a package of its own, and a new
 * kernel only brings its module with it when the package that follows
 * the kernels is installed, which installing a driver by name doesn't
 * always do. Without it the node restarts into a kernel its card has
 * no driver for, goes Ready, and offers no GPU. So the module for the
 * new kernel is installed before the restart, and a node it can't be
 * found for isn't restarted. See GPU_MODULE.
 *
 * The bundles here are the pieces; runners/upgradeOs.ts puts them in
 * order. Moving between Ubuntu releases isn't one of them.
 */
import {
  CommandContext,
  CommandPurpose,
  CommandScope,
  CommandSpec,
  CommandTarget,
  OutputType,
} from "./Command.ts";
import { apt, APT_LOCK_TIMEOUT_SECONDS } from "./BasePackages.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { getClusterNodeName } from "./K3s.ts";
import { quoteForShell } from "../../util/shell.ts";

// After Ubuntu's own 50unattended-upgrades, whose list of where
// updates may come from (security only) is left as it is
const UNATTENDED_CONFIG = "/etc/apt/apt.conf.d/52community-cloud-upgrades";

// Matched from the start of a package's name. The kernel and drivers
// need a restart to work together again: a driver's library upgraded
// under a running kernel module stops every GPU pod on the node.
const HELD_FROM_AUTOMATIC = ["linux-", ".*nvidia", "containerd", "dnclient", "nebula", "k3s"];

// On the Node while it's being upgraded, holding an UpgradeRecord
export const UPGRADE_ANNOTATION = "community-cloud.technology/os-upgrade";

// What the upgrade runs as, so it outlives the connection that started
// it: the packages can include the SSH server, or the mesh it came over
const UPGRADE_UNIT = "community-cloud-os-upgrade";

// A kernel, its modules and an initramfs that's built beside the old
// one before replacing it
const BOOT_FREE_MB = 300;
const ROOT_FREE_MB = 2048;

// An API server that's the only one starts with everything else on its
// node, and has the datastore to open first
const API_TIMEOUT_SECONDS = 300;
const NODE_READY_TIMEOUT_SECONDS = 600;

// A model server loads tens of gigabytes before it says it's ready
const WORKLOADS_TIMEOUT_SECONDS = 900;

// Cilium probes every node about once a minute
const CILIUM_TIMEOUT_SECONDS = 300;

/**
 * What's kept on the Node while it's being upgraded.
 *
 * - databases: the Postgres clusters put into maintenance, to take out
 *   of it afterwards, as "namespace/name"
 * - unready: the workloads that already weren't ready, which the
 *   upgrade isn't to be blamed for
 * - denials: the kinds of thing AppArmor was already denying containers
 * - nvidia: whether the NVIDIA driver was working
 */
export interface UpgradeRecord {
  databases: string[];
  unready: string[];
  denials: string[];
  nvidia: boolean;
}

/**
 * What a node has to say about its own operating system.
 *
 * - driverless: the kernel the node would next start on, when it has
 *   an NVIDIA driver and that kernel has no module for it
 */
export interface OsState {
  release: string;
  kernel: string;
  bootId: string;
  packages: string[];
  security: number;
  held: string[];
  restartNeeded: boolean;
  nvidia: boolean;
  driverless: string;
  denials: string[];
}

/**
 * The shell that reports what AppArmor denied containers since boot,
 * one "denied operation profile" to a line.
 *
 * Kinds rather than lines: a container that probes for something it
 * can't have is denied it every few seconds and always has been. A
 * kind that wasn't there before a kernel was is what matters.
 */
const DENIALS =
  `sudo journalctl -k -b --no-pager -q 2>/dev/null | grep 'apparmor="DENIED"' | grep 'profile="cri-containerd'` +
  ` | sed -n 's/.*operation="\\([^"]*\\)".*profile="\\([^"]*\\)".*/denied \\1 \\2/p' | sort -u || true`;

// The first Ubuntu kernel with its fix for CVE-2026-90231, which labels
// a container's processes in a way containerd's AppArmor profile didn't
// allow for. They can't signal each other, and Postgres, which wakes its
// own processes that way, hangs while its pod says it's running.
const SIGNALS_DENIED_SINCE = "7.0.0-41";

// Where somebody puts a corrected profile of their own. AppArmor loads
// what's in this directory at boot, ahead of containerd, and the name
// is the one containerd's own profile goes by.
const OWN_PROFILE = "/etc/apparmor.d/cri-containerd.apparmor.d";

/**
 * The shell that sets "unfixed" to the version of containerd a node
 * has, when that version's profile has the problem above and nobody has
 * put a better one in its place. Defines at_least, for comparing
 * versions.
 *
 * The fix is in containerd 2.3.8 and 2.4.3, which K3s has from 1.36.8
 * and 1.37.4. A profile already loaded is one containerd leaves alone,
 * which is how one written by hand takes its place.
 */
const FIND_UNFIXED = [
  `at_least() { [ "$(printf '%s\\n%s\\n' "$1" "$2" | sort -V | head -n 1)" = "$1" ]; }`,
  "unfixed=",
  `if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_unconfined 2>/dev/null)" = 1 ] && ! grep -qs "//&unconfined" ${OWN_PROFILE}; then`,
  "  unfixed=$(sudo /var/lib/rancher/k3s/data/current/bin/containerd --version 2>/dev/null | sed -n 's/.* v\\([0-9][0-9.]*\\).*/\\1/p')",
  '  if [ -n "$unfixed" ] && at_least 2.3.8 "$unfixed"; then case "$unfixed" in 2.4.[012]) ;; *) unfixed= ;; esac; fi',
  "fi",
];

/**
 * The shell that sets "leftover" to the version of containerd a node
 * has, when that version has the fix and a profile written by hand is
 * still on the node. Run after FIND_UNFIXED, for at_least.
 *
 * The hand-written one was the way round the problem before K3s had a
 * containerd with the fix, and it goes on being loaded in place of
 * containerd's own for as long as the file is there: nothing breaks,
 * but the node is on a copy of a profile from an older containerd that
 * nothing will ever update.
 */
const FIND_LEFTOVER = [
  "leftover=",
  `if [ -z "$unfixed" ] && grep -qs "//&unconfined" ${OWN_PROFILE}; then`,
  "  leftover=$(sudo /var/lib/rancher/k3s/data/current/bin/containerd --version 2>/dev/null | sed -n 's/.* v\\([0-9][0-9.]*\\).*/\\1/p')",
  '  if [ -n "$leftover" ]; then if at_least 2.3.8 "$leftover"; then case "$leftover" in 2.4.[012]) leftover= ;; esac; else leftover=; fi; fi',
  "fi",
];

// How to take the hand-written profile away. Only the file: the copy
// the kernel has loaded stays until the node restarts, which is when
// containerd, finding none, loads its own. Unloading it by hand would
// be pulling a profile out from under every container on the node.
const LEFTOVER_REMEDY = `Remove the file (sudo rm ${OWN_PROFILE}) and containerd's own takes over the next time the node restarts.`;

// What to do about it, for a message
const SIGNALS_ADVICE = "Upgrade K3s first, to 1.36.8, 1.37.4 or later.";

// And on a node that has the problem already, where the release K3s is
// installed at comes from
const SIGNALS_REMEDY =
  'Set "k3s.version" in the configuration to v1.36.8+k3s1, v1.37.4+k3s1 or later, or take it out to follow the stable channel, and run the k3s bundle on the servers and then the agents.';

// Prints an OsState, a "key value" to a line. Asks apt what it would
// do without doing it, and for new packages too, since that's how a
// new kernel arrives.
const OS_STATE: string[] = [
  "export LC_ALL=C",
  'command -v apt-get > /dev/null 2>&1 || { echo "This node has no apt, and only Ubuntu nodes can be upgraded from here." >&2; exit 1; }',
  'echo "release $(. /etc/os-release && echo "$PRETTY_NAME")"',
  "running=$(uname -r)",
  'echo "kernel $running"',
  'echo "boot $(cat /proc/sys/kernel/random/boot_id)"',
  'pending=$(apt-get -s -o Debug::NoLocking=true --with-new-pkgs upgrade 2>&1) || { echo "apt couldn\'t work out what to upgrade:" >&2; echo "$pending" >&2; exit 1; }',
  `printf '%s\\n' "$pending" | sed -n 's/^Inst \\([^ ]*\\).*/package \\1/p'`,
  `echo "security $(printf '%s\\n' "$pending" | grep '^Inst ' | grep -c -- '-security')"`,
  "apt-mark showhold | sed 's/^/held /'",
  // Installed and not running, of the kind that is: a machine can have
  // more than one flavour of kernel
  'newest=$(linux-version list 2>/dev/null | grep -- "-${running##*-}\\$" | linux-version sort 2>/dev/null | tail -n 1)',
  'if [ -e /var/run/reboot-required ] || { [ -n "$newest" ] && [ "$newest" != "$running" ]; }; then echo "restart needed"; fi',
  "if command -v nvidia-smi > /dev/null 2>&1 && nvidia-smi > /dev/null 2>&1; then echo 'nvidia working'; fi",
  // The driver's programs are there and the kernel the node starts on
  // next has nothing for them to talk to
  'if command -v nvidia-smi > /dev/null 2>&1 && ! modinfo -k "${newest:-$running}" nvidia > /dev/null 2>&1; then echo "driverless ${newest:-$running}"; fi',
  DENIALS,
];

// How dpkg marks a package that's installed, in front of its name
const INSTALLED = "^ii  *";

/**
 * The shell that lists the installed packages matching a pattern, as
 * what a sed substitution makes of each name.
 *
 * @param pattern a dpkg name pattern
 * @param match what sed is to find in the name
 * @param replacement what sed is to print in its place
 * @returns
 */
function installedPackages(pattern: string, match: string, replacement: string): string {
  return `dpkg-query -W -f '\${db:Status-Abbrev} \${Package}\\n' '${pattern}' 2>/dev/null | sed -n 's/${INSTALLED}${match}/${replacement}/p'`;
}

// A kernel's version as it ends a package's name: "7.0.0-48-generic"
const KERNEL_IN_NAME = "[0-9][0-9]*\\.[0-9][0-9]*\\.[0-9].*";

// What's said when no module could be found, with the node drained
// and still on the kernel its card works with
const GPU_MODULE_MISSING =
  "No NVIDIA module could be installed for kernel $target, so the node hasn't been restarted into it: " +
  "it would come back with no GPU. It's drained, and still running $running. " +
  "Install a driver for that kernel by hand (sudo ubuntu-drivers install puts in Ubuntu's, and 'dkms status' and " +
  "'apt-cache policy linux-modules-nvidia-${variant:-<driver>}-$target' say what there is), then run this again.";

/**
 * The shell that gives the kernel a node is about to start on its
 * NVIDIA module, on a node that has NVIDIA's driver.
 *
 * In the order that lasts longest:
 *
 * 1. The package that follows the kernels
 *    (linux-modules-nvidia-<driver>-<flavour>), so that every later
 *    kernel brings its module with it and this has nothing to do.
 * 2. The one package for this kernel, where there's no such follower.
 * 3. A build, where the driver is DKMS's: the kernel's headers, which
 *    are what a build that didn't happen was usually missing.
 *
 * The driver itself is left as it is: the same one, of the same
 * version, for another kernel. "ubuntu-drivers install" would do all
 * of this, and may also choose a newer driver, which is somebody's
 * decision to make and not an upgrade's.
 */
const GPU_MODULE: string[] = [
  "export LC_ALL=C",
  'command -v nvidia-smi > /dev/null 2>&1 || { echo "No NVIDIA driver on this node"; exit 0; }',
  "running=$(uname -r)",
  // The newest installed, of the kind that's running, as OS_STATE has it
  'find_target() { target=$(linux-version list 2>/dev/null | grep -- "-${running##*-}\\$" | linux-version sort 2>/dev/null | tail -n 1); target=${target:-$running}; }',
  'has_module() { modinfo -k "$target" nvidia > /dev/null 2>&1; }',
  "find_target",
  'if has_module; then echo "Kernel $target has its NVIDIA module"; exit 0; fi',
  `install="sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_SECONDS} -y install"`,

  // Which driver: "570", "570-open", "570-server". From the driver's
  // own package, or from the modules already here for another kernel.
  `variant=$(${installedPackages("nvidia-driver-*", "nvidia-driver-\\(.*\\)$", "\\1")} | sort -V | tail -n 1)`,
  `[ -n "$variant" ] || variant=$(${installedPackages("linux-modules-nvidia-*", `linux-modules-nvidia-\\(.*\\)-${KERNEL_IN_NAME}$`, "\\1")} | sort -V | tail -n 1)`,

  'if [ -n "$variant" ]; then',
  // A kernel's own followers are named linux-image-<flavour>; the
  // kernels themselves have a version there, and match nothing
  `  for flavour in $(${installedPackages("linux-image-*", "linux-image-\\([a-z].*\\)$", "\\1")}); do`,
  '    follower="linux-modules-nvidia-$variant-$flavour"',
  '    apt-cache show "$follower" > /dev/null 2>&1 || continue',
  '    if said=$($install "$follower" 2>&1); then echo "Installed $follower, so each new kernel brings its NVIDIA module"; else echo "Couldn\'t install $follower:"; printf "%s\\n" "$said" | tail -n 5; fi',
  "  done",
  // It can have brought a newer kernel with it
  "  find_target",
  '  package="linux-modules-nvidia-$variant-$target"',
  '  if ! has_module && apt-cache show "$package" > /dev/null 2>&1; then',
  '    if said=$($install "$package" 2>&1); then echo "Installed $package"; else echo "Couldn\'t install $package:"; printf "%s\\n" "$said" | tail -n 5; fi',
  "  fi",
  "fi",

  'if ! has_module && command -v dkms > /dev/null 2>&1 && dkms status 2>/dev/null | grep -qi "^nvidia"; then',
  '  $install "linux-headers-$target" > /dev/null 2>&1 || echo "Couldn\'t install linux-headers-$target"',
  '  if said=$(sudo dkms autoinstall -k "$target" 2>&1); then echo "Built the NVIDIA module for $target"; else echo "The NVIDIA module didn\'t build for $target:"; printf "%s\\n" "$said" | tail -n 10; fi',
  "fi",

  `has_module || { echo "${GPU_MODULE_MISSING}" >&2; exit 1; }`,
  'echo "Kernel $target has its NVIDIA module"',
];

/**
 * Read what OS_STATE printed.
 *
 * @param text
 * @returns
 */
export function parseOsState(text: string): OsState {
  const values = new Map<string, string[]>();

  for (const line of text.split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0) {
      const key = line.slice(0, at);
      values.set(key, [...(values.get(key) ?? []), line.slice(at + 1).trim()]);
    }
  }

  const all = (key: string) => values.get(key) ?? [];
  const one = (key: string) => all(key)[0] ?? "";

  return {
    release: one("release"),
    kernel: one("kernel"),
    bootId: one("boot"),
    packages: all("package"),
    security: Number(one("security")) || 0,
    held: all("held"),
    restartNeeded: all("restart").length > 0,
    nvidia: all("nvidia").length > 0,
    driverless: one("driverless"),
    denials: all("denied"),
  };
}

/**
 * A node's operating system in a line.
 *
 * @param state
 * @returns
 */
export function describeOsState(state: OsState): string {
  const count = state.packages.length;
  const updates =
    count === 0
      ? "nothing to update"
      : `${count} update${count === 1 ? "" : "s"}, ${state.security} of them security`;

  return [
    `${state.release}, kernel ${state.kernel}: ${updates}`,
    ...(state.restartNeeded ? ["needs restarting for what's already installed"] : []),
    ...(state.driverless !== "" ? [`kernel ${state.driverless} has no NVIDIA module`] : []),
    ...(state.held.length > 0 ? [`held back: ${state.held.join(", ")}`] : []),
  ].join("; ");
}

/**
 * The shell that lists every workload with fewer pods ready than it
 * asks for, as "Kind namespace/name".
 *
 * Fails when the API can't be asked, rather than answering with an
 * empty list that reads as everything being well.
 *
 * @param into the variable to put them in
 * @returns
 */
function findUnready(into: string): string[] {
  const row = (...fields: string[]) =>
    quoteForShell(
      `{range .items[*]}{.kind}{"|"}{.metadata.namespace}{"/"}{.metadata.name}${fields.map((field) => `{"|"}{${field}}`).join("")}{"\\n"}{end}`,
    );
  const workloads = row(
    ".spec.replicas",
    ".status.readyReplicas",
    ".status.desiredNumberScheduled",
    ".status.numberReady",
  );
  const databases = row(".spec.instances", ".status.readyInstances");

  return [
    `all=$(kubectl get deployments,statefulsets,daemonsets --all-namespaces -o jsonpath=${workloads}) || all=unknown`,
    // A cluster without CloudNativePG has no such resource
    `postgres=$(kubectl get clusters.postgresql.cnpg.io --all-namespaces -o jsonpath=${databases} 2>/dev/null) || postgres=`,
    `${into}=$(printf '%s\\n%s\\n' "$all" "$postgres" | awk -F'|' 'NF > 2 { want = $3 != "" ? $3 : $5; have = $4 != "" ? $4 : $6; if (want + 0 > have + 0) print $1 " " $2 }' | sort)`,
  ];
}

/**
 * What an earlier command in this upgrade recorded.
 *
 * @param context
 * @returns
 */
function getRecord(context: CommandContext): UpgradeRecord {
  return {
    databases: [],
    unready: [],
    denials: [],
    nvidia: false,
    ...context?.osUpgradeRecord,
  };
}

/**
 * Whether this is carrying on with an upgrade that stopped.
 *
 * @param context
 * @returns
 */
function isResuming(context: CommandContext): boolean {
  return context?.osUpgradeResuming === true;
}

/**
 * The lines of some output, without the empty ones.
 *
 * @param output
 * @returns
 */
function linesOf(output: any): string[] {
  return String(output.parsed ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * A command about a node, run with kubectl from the control plane.
 *
 * @param spec
 * @returns
 */
function aboutNode(spec: {
  name: string;
  description: string;
  purpose?: CommandPurpose;
  skipWhen?: (config: CloudConfig, context: CommandContext) => boolean;
  saveToContext?: Function;
  command: (name: string, context: CommandContext) => string | string[];
}): CommandSpec {
  return {
    ...spec,
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.EachNode,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: CommandContext) =>
      spec.command(getClusterNodeName(context), context),
    output: OutputType.Raw,
  };
}

/**
 * Security fixes that install themselves, and how up to date a node is.
 */
export const OsUpdatesCommands: CommandSpec[] = [
  {
    name: "install-unattended-upgrades",
    description: "Install what applies Ubuntu's security updates by itself",
    command: apt("install -y unattended-upgrades", "Couldn't install unattended-upgrades"),
    output: OutputType.Raw,
  },
  {
    name: "configure-unattended-upgrades",
    description: "Have security updates install themselves, all but the kernel and drivers",
    command: [
      `sudo tee ${UNATTENDED_CONFIG} > /dev/null || { echo "Couldn't write ${UNATTENDED_CONFIG}." >&2; exit 1; }`,
      `apt-config dump > /dev/null || { echo "apt can't read ${UNATTENDED_CONFIG}, so it's been taken away again." >&2; sudo rm -f ${UNATTENDED_CONFIG}; exit 1; }`,
      "sudo systemctl enable --now apt-daily.timer apt-daily-upgrade.timer",
    ],
    stdin: [
      "// Written by the Community Cloud installer's os-updates bundle",
      'APT::Periodic::Update-Package-Lists "1";',
      'APT::Periodic::Unattended-Upgrade "1";',
      "",
      "// These wait for `community-cloud upgrade-os`, which drains and",
      "// restarts one node at a time and checks it",
      "Unattended-Upgrade::Package-Blacklist {",
      ...HELD_FROM_AUTOMATIC.map((name) => `  "${name}";`),
      "};",
      'Unattended-Upgrade::Automatic-Reboot "false";',
      "",
    ].join("\n"),
    output: OutputType.Raw,
  },
  {
    name: "verify-unattended-upgrades",
    purpose: CommandPurpose.Verify,
    description: "Verify security updates install themselves, and kernels don't",
    command: [
      "settings=$(apt-config dump 2>/dev/null)",
      `printf '%s' "$settings" | grep -q 'APT::Periodic::Unattended-Upgrade "1"' && command -v unattended-upgrade > /dev/null 2>&1 && systemctl is-enabled --quiet apt-daily-upgrade.timer || { echo "Security updates don't install themselves on this node." >&2; exit 1; }`,
      `printf '%s' "$settings" | grep -q 'Package-Blacklist:: "linux-"' || { echo "Kernels install themselves on this node, and take effect whenever it next restarts." >&2; exit 1; }`,
      'echo "Security updates install themselves. Kernels and drivers wait for upgrade-os"',
    ],
    output: OutputType.Raw,
  },
  {
    name: "report-os",
    purpose: CommandPurpose.Inspect,
    description: "Say what this node runs, and what's waiting to be installed",
    command: OS_STATE,
    output: OutputType.Raw,
    saveToContext: (output: any) => {
      console.log(describeOsState(parseOsState(String(output.parsed ?? ""))));
      return {};
    },
  },
];

/**
 * Whether this node's kernel and K3s's containerd are a pair that
 * hangs Postgres.
 *
 * Part of the k3s bundle and not os-updates, though it's about a
 * kernel. Upgrading K3s is what puts it right, and install and
 * add-node run os-updates long before k3s: checked there, a node that
 * failed it could never reach the step that would fix it.
 */
export const ContainerSignalsCommands: CommandSpec[] = [
  {
    name: "verify-container-signals",
    purpose: CommandPurpose.Verify,
    description: "Verify processes in a container can signal each other on this kernel",
    command: [
      ...FIND_UNFIXED,
      "running=$(uname -r)",
      `if [ -n "$unfixed" ] && at_least ${SIGNALS_DENIED_SINCE} "\${running%-*}"; then echo "On kernel $running, AppArmor stops processes in a container signalling each other with K3s's containerd $unfixed, and Postgres hangs. ${SIGNALS_REMEDY}" >&2; exit 1; fi`,
      ...FIND_LEFTOVER,
      // Said, not failed on: the hand-written profile works, and a
      // doctor that fails on a tidy-up is one people stop reading
      `if [ -n "$leftover" ]; then echo "K3s's containerd $leftover has the fix for containers signalling each other, and ${OWN_PROFILE} is still here from before it did, being used in place of containerd's own. ${LEFTOVER_REMEDY}"; exit 0; fi`,
      'echo "Nothing known to be wrong with this kernel and containerd"',
    ],
    remedy: false,
    output: OutputType.Raw,
  },
];

/**
 * Whether a node has anything to upgrade, and can be spared while it
 * does. Changes nothing but the package index.
 */
export const OsUpgradeCheckCommands: CommandSpec[] = [
  {
    name: "refresh-package-index",
    description: "Update the package index",
    command: apt("update -q", "Couldn't update the package index"),
    output: OutputType.Raw,
  },
  {
    name: "check-os",
    purpose: CommandPurpose.Require,
    description: "Find what there is to upgrade, and that there's room for it",
    command: [
      'broken=$(dpkg --audit 2>&1); [ -z "$broken" ] || { echo "An earlier package install on this node never finished, so nothing should be added to it. Put it right first (sudo dpkg --configure -a):" >&2; echo "$broken" >&2; exit 1; }',
      ...[
        ["/boot", BOOT_FREE_MB],
        ["/", ROOT_FREE_MB],
      ].map(
        ([path, megabytes]) =>
          `free=$(df -Pm ${path} | awk 'NR == 2 { print $4 }'); [ "$free" -ge ${megabytes} ] || { echo "${path} has \${free} MB free, and an upgrade wants ${megabytes}. Old kernels are the usual reason (sudo apt-get autoremove --purge)." >&2; exit 1; }`,
      ),
      ...OS_STATE,
      // Only when it's this upgrade that would bring it about. A node
      // that has the problem already is no worse for being upgraded.
      ...FIND_UNFIXED,
      `next=$({ echo "$newest"; printf '%s\\n' "$pending" | sed -n 's/^Inst linux-image-\\([0-9][^ ]*\\).*/\\1/p'; } | grep . | sort -V | tail -n 1)`,
      `if [ -n "$unfixed" ] && ! at_least ${SIGNALS_DENIED_SINCE} "\${running%-*}" && at_least ${SIGNALS_DENIED_SINCE} "\${next%-*}"; then echo "This would move the node from kernel $running to $next, where AppArmor stops processes in a container signalling each other with K3s's containerd $unfixed, and Postgres hangs. ${SIGNALS_ADVICE}" >&2; exit 1; fi`,
    ],
    output: OutputType.Raw,
    saveToContext: (output: any) => {
      const state = parseOsState(String(output.parsed ?? ""));
      console.log(describeOsState(state));

      return {
        osState: state,
        osUpgradeRecord: { databases: [], unready: [], denials: state.denials, nvidia: state.nvidia },
      };
    },
  },
  aboutNode({
    name: "check-upgrade-under-way",
    purpose: CommandPurpose.Require,
    description: "Find out whether this node is already out of service, and why",
    command: (name) => {
      const node = quoteForShell(name);
      const annotation = UPGRADE_ANNOTATION.replaceAll(".", "\\.");

      return [
        `cordoned=$(kubectl get node ${node} -o jsonpath='{.spec.unschedulable}') || { echo "The cluster has no node called ${name}." >&2; exit 1; }`,
        `record=$(kubectl get node ${node} -o jsonpath='{.metadata.annotations.${annotation}}') || exit 1`,
        `[ "$cordoned" != "true" ] || [ -n "$record" ] || { echo "${name} is cordoned, and not by an upgrade that stopped. Somebody took it out of service, and an upgrade would put it back. Uncordon it first if that's right: kubectl uncordon ${name}" >&2; exit 1; }`,
        `printf '%s\\n' "$record"`,
      ];
    },
    saveToContext: (output: any, context: CommandContext) => {
      const [kept] = linesOf(output);
      if (kept === undefined) {
        return { osUpgradeResuming: false };
      }

      console.log("An upgrade of this node stopped partway. Carrying on with it");
      return {
        osUpgradeResuming: true,
        osUpgradeRecord: { ...getRecord(context), ...JSON.parse(kept) },
      };
    },
  }),
  aboutNode({
    name: "check-other-nodes",
    purpose: CommandPurpose.Require,
    description: "Check every other node is up, before taking this one down",
    command: (name) => [
      `nodes=$(kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.spec.unschedulable}{"|"}{.status.conditions[?(@.type=="Ready")].status}{"\\n"}{end}') || exit 1`,
      `away=$(printf '%s\\n' "$nodes" | awk -F'|' -v self=${quoteForShell(name)} '$1 != "" && $1 != self && ($2 == "true" || $3 != "True") { print $1 }')`,
      `[ -z "$away" ] || { echo "These nodes are down or cordoned already, and taking ${name} away as well could leave storage without a majority:" >&2; echo "$away" >&2; exit 1; }`,
    ],
  }),
  aboutNode({
    name: "find-unready-workloads",
    purpose: CommandPurpose.Require,
    description: "Note what already isn't working, and check storage is",
    skipWhen: (_config, context) => isResuming(context),
    command: () => [
      ...findUnready("unready"),
      '[ "$all" != unknown ] || exit 1',
      `storage=$(printf '%s\\n' "$unready" | grep ' seaweedfs/' || true)`,
      `[ -z "$storage" ] || { echo "SeaweedFS isn't whole, and it stops taking writes when it loses a majority of its masters. Put it right before restarting anything:" >&2; echo "$storage" >&2; exit 1; }`,
      `printf '%s\\n' "$unready"`,
    ],
    saveToContext: (output: any, context: CommandContext) => {
      const unready = linesOf(output);
      if (unready.length > 0) {
        console.log(`Already not ready, so not waited for afterwards: ${unready.join(", ")}`);
      }

      return { osUpgradeRecord: { ...getRecord(context), unready } };
    },
  }),
  aboutNode({
    name: "find-databases",
    purpose: CommandPurpose.Inspect,
    description: "Find the single instance Postgres clusters on this node",
    skipWhen: (_config, context) => isResuming(context),
    command: (name) => [
      `here=$(kubectl get pods --all-namespaces -l cnpg.io/cluster --field-selector spec.nodeName=${quoteForShell(name)} -o jsonpath='{range .items[*]}{.metadata.namespace}{"/"}{.metadata.labels.cnpg\\.io/cluster}{"\\n"}{end}' | sort -u)`,
      // One somebody has put into maintenance is theirs to take out
      `single=$(kubectl get clusters.postgresql.cnpg.io --all-namespaces -o jsonpath='{range .items[*]}{.metadata.namespace}{"/"}{.metadata.name}{"|"}{.spec.instances}{"|"}{.spec.nodeMaintenanceWindow.inProgress}{"\\n"}{end}' 2>/dev/null | awk -F'|' '$2 == 1 && $3 != "true" { print $1 }')`,
      `for database in $here; do printf '%s\\n' "$single" | grep -xF "$database"; done || true`,
    ],
    saveToContext: (output: any, context: CommandContext) => {
      const databases = linesOf(output);
      if (databases.length > 0) {
        console.log(`Down while this node restarts: ${databases.join(", ")}`);
      }

      return { osUpgradeRecord: { ...getRecord(context), databases } };
    },
  }),
];

/**
 * Put the Postgres clusters an upgrade recorded in or out of
 * maintenance.
 *
 * @param context
 * @param patch
 * @param failure
 * @returns
 */
function patchDatabases(context: CommandContext, patch: object, failure: string): string[] {
  return getRecord(context).databases.map((database) => {
    const [namespace = "", name = ""] = database.split("/");

    return `kubectl -n ${quoteForShell(namespace)} patch clusters.postgresql.cnpg.io ${quoteForShell(name)} --type merge -p ${quoteForShell(JSON.stringify(patch))} || { echo "${failure} ${database}." >&2; exit 1; }`;
  });
}

/**
 * Everything that can be done while the node is still working, then
 * taking it out of service.
 */
export const OsUpgradePrepareCommands: CommandSpec[] = [
  {
    name: "download-updates",
    description: "Download the updates while the node is still working",
    command: apt("--with-new-pkgs -y --download-only upgrade", "Couldn't download the updates"),
    output: OutputType.Raw,
  },
  aboutNode({
    name: "take-out-of-service",
    description: "Cordon the node, with a note of what to put back",
    // In one request, so there's never a cordon with nothing to say
    // whose it is
    command: (name, context) => {
      const patch = {
        metadata: { annotations: { [UPGRADE_ANNOTATION]: JSON.stringify(getRecord(context)) } },
        spec: { unschedulable: true },
      };

      return `kubectl patch node ${quoteForShell(name)} --type merge -p ${quoteForShell(JSON.stringify(patch))}`;
    },
  }),
  aboutNode({
    name: "start-database-maintenance",
    description: "Let the single instance Postgres clusters here be stopped",
    skipWhen: (_config, context) => getRecord(context).databases.length === 0,
    // CloudNativePG keeps a disruption budget on a primary that, with
    // no replica to take over, never lets it be evicted. In a
    // maintenance window it takes that away, and waits for the same
    // volume rather than making an empty one elsewhere.
    command: (_name, context) => [
      ...patchDatabases(
        context,
        { spec: { nodeMaintenanceWindow: { inProgress: true, reusePVC: true } } },
        "Couldn't put this database into maintenance:",
      ),
      ...getRecord(context).databases.map((database) => {
        const [namespace = "", name = ""] = database.split("/");
        const budget = `kubectl -n ${quoteForShell(namespace)} get pdb ${quoteForShell(`${name}-primary`)}`;

        return `for attempt in $(seq 60); do ${budget} > /dev/null 2>&1 || break; sleep 1; done`;
      }),
    ],
  }),
];

/**
 * Installing what was downloaded, and restarting.
 */
export const OsUpgradeCommands: CommandSpec[] = [
  {
    name: "install-updates",
    description: "Install the updates",
    command: [
      // One an earlier run started and lost sight of
      `for attempt in $(seq 1800); do systemctl is-active --quiet ${UPGRADE_UNIT} || break; sleep 1; done`,
      `sudo systemctl reset-failed ${UPGRADE_UNIT} 2> /dev/null || true`,
      // needrestart would restart services one by one under what's
      // left running; the restart that follows does all of them
      `sudo systemd-run --quiet --wait --collect --unit=${UPGRADE_UNIT} -E DEBIAN_FRONTEND=noninteractive -E NEEDRESTART_SUSPEND=1 apt-get -o DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_SECONDS} -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold --with-new-pkgs -y upgrade || { echo "The updates didn't install. The node is drained and hasn't been restarted. The end of what apt said:" >&2; sudo journalctl -u ${UPGRADE_UNIT} -n 40 --no-pager -o cat >&2; exit 1; }`,
      'echo "Installed"',
    ],
    output: OutputType.Raw,
  },
  {
    name: "install-gpu-module",
    description: "Give the new kernel its NVIDIA module, where the node has NVIDIA's driver",
    command: GPU_MODULE,
    output: OutputType.Raw,
  },
  {
    name: "restart-node",
    description: "Restart the node",
    // In a few seconds rather than now, so this can be seen to work
    // before the connection goes
    command: "sudo systemd-run --quiet --collect --on-active=5 --timer-property=AccuracySec=1s systemctl reboot",
    output: OutputType.Raw,
  },
];

/**
 * Back into service, and the checks the next node waits for.
 *
 * Run again for an upgrade that stopped here, so each has to be as
 * good the second time.
 */
export const OsUpgradeFinishCommands: CommandSpec[] = [
  aboutNode({
    name: "wait-for-node",
    purpose: CommandPurpose.Settle,
    description: "Wait for the cluster to see the node back and Ready",
    // Ready alone can be what the node said before it went down, so
    // it has to be Ready as the boot it's on now
    command: (name, context) => {
      const node = quoteForShell(name);
      const bootId = quoteForShell(String(context?.osBootId ?? ""));
      const ready = `[ "$(kubectl get node ${node} -o jsonpath='{.status.nodeInfo.bootID}{"|"}{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)" = ${bootId}"|True" ]`;

      return [
        `for attempt in $(seq ${API_TIMEOUT_SECONDS}); do kubectl get --raw=/readyz > /dev/null 2>&1 && break; sleep 1; done`,
        `kubectl get --raw=/readyz > /dev/null 2>&1 || { echo "The Kubernetes API hasn't answered for ${API_TIMEOUT_SECONDS} seconds." >&2; exit 1; }`,
        `for attempt in $(seq ${Math.ceil(NODE_READY_TIMEOUT_SECONDS / 5)}); do ${ready} && exit 0; sleep 5; done`,
        `echo "${name} restarted, and hasn't gone Ready in the cluster after ${NODE_READY_TIMEOUT_SECONDS / 60} minutes. It's still cordoned. Its log says why: sudo journalctl -b -u k3s -u k3s-agent" >&2`,
        `kubectl get node ${node} -o wide >&2`,
        "exit 1",
      ];
    },
  }),
  {
    name: "verify-gpu-driver",
    purpose: CommandPurpose.Verify,
    description: "Verify the NVIDIA driver still works, where it did",
    skipWhen: (_config: CloudConfig, context: CommandContext) => !getRecord(context).nvidia,
    command:
      'nvidia-smi > /dev/null 2>&1 || { echo "The NVIDIA driver worked before this upgrade and doesn\'t now, on kernel $(uname -r). That kernel has a module for it, so it may be one Secure Boot refuses (mokutil --sb-state), or one that won\'t load (sudo modprobe nvidia; sudo dmesg | tail). It says:" >&2; nvidia-smi >&2; exit 1; }',
    output: OutputType.Raw,
  },
  aboutNode({
    name: "put-back-in-service",
    description: "Let pods onto the node again",
    command: (name) => `kubectl uncordon ${quoteForShell(name)}`,
  }),
  aboutNode({
    name: "end-database-maintenance",
    description: "Take the Postgres clusters here out of maintenance",
    skipWhen: (_config, context) => getRecord(context).databases.length === 0,
    command: (_name, context) =>
      patchDatabases(context, { spec: { nodeMaintenanceWindow: null } }, "Couldn't take this database out of maintenance:"),
  }),
  aboutNode({
    name: "wait-for-workloads",
    purpose: CommandPurpose.Settle,
    description: "Wait for everything that was working to be working again",
    command: (name, context) => {
      const known = getRecord(context).unready.map((workload) => ` -e ${quoteForShell(workload)}`);
      const exceptKnown = known.length > 0 ? ` | grep -vxF${known.join("")}` : "";

      return [
        "settled=0",
        `for attempt in $(seq ${WORKLOADS_TIMEOUT_SECONDS / 10})`,
        "do",
        ...findUnready("unready"),
        `  waiting=$(printf '%s\\n' "$unready"${exceptKnown} | grep . || true)`,
        '  if [ "$all" = unknown ] || [ -n "$waiting" ]; then settled=0; else settled=$((settled + 1)); fi',
        // Twice in a row, since a count can be a moment behind its pods
        '  [ "$settled" -lt 2 ] || exit 0',
        "  sleep 10",
        "done",
        `echo "${name} is back and in service, and after ${WORKLOADS_TIMEOUT_SECONDS / 60} minutes these aren't ready, which were before:" >&2`,
        'echo "${waiting:-the API stopped answering}" >&2',
        "exit 1",
      ];
    },
  }),
  aboutNode({
    name: "wait-for-cilium",
    purpose: CommandPurpose.Settle,
    description: "Wait for the node to reach every other node over Cilium",
    command: (name) => [
      `agent=$(kubectl -n kube-system get pods -l k8s-app=cilium --field-selector spec.nodeName=${quoteForShell(name)} -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)`,
      '[ -n "$agent" ] || { echo "No Cilium here to ask"; exit 0; }',
      `for attempt in $(seq ${CILIUM_TIMEOUT_SECONDS / 10})`,
      "do",
      `  health=$(kubectl -n kube-system exec "$agent" -c cilium-agent -- cilium-dbg status 2>/dev/null | sed -n 's/^Cluster health:[[:space:]]*//p')`,
      `  reached=$(echo "$health" | sed -n 's|^\\([0-9]*\\)/\\([0-9]*\\) reachable.*|\\1 \\2|p')`,
      '  [ -z "$reached" ] || [ "${reached% *}" != "${reached#* }" ] || { echo "Cilium: $health"; exit 0; }',
      "  sleep 10",
      "done",
      `echo "${name} doesn't reach every other node over Cilium: \${health:-no answer}. Ask it which: kubectl -n kube-system exec $agent -c cilium-agent -- cilium-health status" >&2`,
      "exit 1",
    ],
  }),
  aboutNode({
    name: "verify-databases",
    purpose: CommandPurpose.Verify,
    description: "Verify each Postgres on the node takes a write",
    // A checkpoint has its processes signal each other, which is what
    // a kernel once broke while Postgres went on answering. The table
    // is the session's own and goes with it. The time limit is inside
    // the container: kubectl here is a shell function (CLUSTER_TOOLS),
    // which "timeout" can't run.
    command: (name) => [
      `primaries=$(kubectl get pods --all-namespaces -l cnpg.io/instanceRole=primary --field-selector spec.nodeName=${quoteForShell(name)} -o jsonpath='{range .items[*]}{.metadata.namespace}{"/"}{.metadata.name}{"\\n"}{end}') || exit 1`,
      "for primary in $primaries",
      "do",
      `  answer=$(kubectl -n "\${primary%/*}" exec "\${primary#*/}" -c postgres -- timeout 60 psql -v ON_ERROR_STOP=1 -qtAc 'CREATE TEMPORARY TABLE os_upgrade_check (n int)' -c 'INSERT INTO os_upgrade_check VALUES (1)' -c 'CHECKPOINT' 2>&1) || { echo "$primary is running and didn't take a write within a minute: $answer" >&2; echo "Look for what the kernel denied it: sudo journalctl -k -b | grep DENIED" >&2; exit 1; }`,
      '  echo "$primary takes writes"',
      "done",
    ],
  }),
  {
    name: "verify-nothing-new-denied",
    purpose: CommandPurpose.Verify,
    description: "Verify the kernel isn't denying containers something it used to allow",
    command: (_config: CloudConfig, context: CommandContext) => {
      const known = getRecord(context).denials.map((denial) => ` -e ${quoteForShell(`denied ${denial}`)}`);
      const exceptKnown = known.length > 0 ? ` | grep -vxF${known.join("")}` : "";

      return [
        `denied=$(${DENIALS})`,
        `new=$(printf '%s\\n' "$denied"${exceptKnown} | grep . || true)`,
        `[ -z "$new" ] || { echo "AppArmor is denying containers something it didn't before this upgrade, on kernel $(uname -r):" >&2; echo "$new" >&2; echo "It may be harmless, but this is how a kernel once hung Postgres on one node after another. See what's being denied (sudo journalctl -k -b | grep DENIED). Running this again carries on if it's nothing." >&2; exit 1; }`,
      ];
    },
    // Asked once. Somebody who has looked and runs it again has
    // answered.
    skipWhen: (_config: CloudConfig, context: CommandContext) => isResuming(context) && context.osRestarted !== true,
    output: OutputType.Raw,
  },
  aboutNode({
    name: "finish-upgrade",
    description: "Take the note of the upgrade off the node",
    command: (name) => `kubectl annotate node ${quoteForShell(name)} ${UPGRADE_ANNOTATION}-`,
  }),
];
