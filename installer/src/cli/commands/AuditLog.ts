/**
 * @file
 * The API server's audit log: who did what through the Kubernetes API.
 *
 * Without one, nothing records who deleted something, who read a
 * Secret, or what a token did before it was taken away. On a cluster
 * other people have roles in, that's the question that gets asked
 * after anything goes wrong, and the API server is the only place that
 * can answer it: every change goes through it, as whoever made it.
 *
 * The log is a file on each server, which the API server rotates
 * itself. What goes in it is k8s/k3s-config/Audit.policy.yaml, which
 * keeps who, what and when and never the contents of anything, and
 * leaves out the cluster's own reading and heartbeats. The numbers are
 * the ones K3s's hardening guide uses.
 *
 * A file rather than a webhook to somewhere else, since there's
 * nowhere else yet. Someone with root on a server can change it, as
 * they can change anything there; what it's for is everyone who
 * hasn't.
 *
 * The API server reads the policy only when it starts, and won't
 * start when it's told of one that isn't there. So the policy is
 * written before K3s is installed or restarted with the flags, and a
 * changed one restarts K3s on that server.
 */
import { CommandPurpose, CommandScope, CommandSpec, OutputType } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { K3SInstallationType } from "../../util/types.ts";
import { renderInstallerFile } from "../../util/template.ts";

// Where the policy is written, beside the API server's other settings
export const AUDIT_POLICY_PATH = "/etc/rancher/k3s/audit-policy.yaml";

// Where the log goes: with the server's own state, which is root's
// alone and is what a backup of the server takes
export const AUDIT_LOG_DIRECTORY = "/var/lib/rancher/k3s/server/logs";
export const AUDIT_LOG_PATH = `${AUDIT_LOG_DIRECTORY}/audit.log`;

// How long a rotated file is kept, in days: long enough to look back
// over a month's worth of "when did that change"
export const AUDIT_LOG_MAX_AGE_DAYS = 30;

// How many rotated files are kept, and how big each gets before it's
// rotated, in megabytes. Together they cap the log at a little over a
// gigabyte on each server, however busy it is.
export const AUDIT_LOG_MAX_BACKUPS = 10;
export const AUDIT_LOG_MAX_SIZE_MB = 100;

// What the policy is filled in from
const AUDIT_POLICY_TEMPLATE = "embed://k3s-config/Audit.policy.yaml";

// The API server writes a line for nearly every request, and the
// doctor's own count, so a log this many minutes stale isn't being
// written
const STALE_AFTER_MINUTES = 15;

// K3s's unit, which says what the running API server was started with
const K3S_UNIT = "/etc/systemd/system/k3s.service";

/**
 * The audit policy, from the template in k8s/k3s-config.
 *
 * @param config
 * @returns
 */
export function buildAuditPolicy(config: CloudConfig): string {
  return renderInstallerFile(config, AUDIT_POLICY_TEMPLATE);
}

/**
 * The flags that have the API server keep the log.
 *
 * @returns
 */
export function buildAuditLogArgs(): string[] {
  return [
    `--kube-apiserver-arg=audit-policy-file=${AUDIT_POLICY_PATH}`,
    `--kube-apiserver-arg=audit-log-path=${AUDIT_LOG_PATH}`,
    `--kube-apiserver-arg=audit-log-maxage=${AUDIT_LOG_MAX_AGE_DAYS}`,
    `--kube-apiserver-arg=audit-log-maxbackup=${AUDIT_LOG_MAX_BACKUPS}`,
    `--kube-apiserver-arg=audit-log-maxsize=${AUDIT_LOG_MAX_SIZE_MB}`,
  ];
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

export const AuditLogCommands: CommandSpec[] = [
  /**
   * Write the policy and make the log's directory on each server,
   * before K3s is installed or restarted with the flags.
   *
   * K3s is only restarted here when it's already running with the
   * flag: then a changed policy needs a restart to be read, and
   * nothing else will give it one. The first time, the unit doesn't
   * have the flag yet, and the install that follows restarts K3s with
   * it, once.
   */
  {
    name: "write-audit-policy",
    description: "Write the API server's audit policy, and restart K3s if a policy it's using changed",
    scope: CommandScope.EachServer,
    skipWhen: (_config: CloudConfig, context: any) => !isServer(context),
    command: [
      `sudo mkdir -p /etc/rancher/k3s || { echo "Couldn't create /etc/rancher/k3s" >&2; exit 1; }`,
      `sudo install -d -o root -g root -m 0700 ${AUDIT_LOG_DIRECTORY} || { echo "Couldn't create ${AUDIT_LOG_DIRECTORY} for the audit log" >&2; exit 1; }`,
      "staged=$(mktemp)",
      'cat > "$staged"',
      `if sudo cmp -s "$staged" ${AUDIT_POLICY_PATH}; then changed=no; else sudo install -o root -g root -m 0600 "$staged" ${AUDIT_POLICY_PATH} || { rm -f "$staged"; echo "Couldn't write ${AUDIT_POLICY_PATH}" >&2; exit 1; }; changed=yes; fi`,
      'rm -f "$staged"',
      `if sudo grep -qs "audit-policy-file=${AUDIT_POLICY_PATH}" ${K3S_UNIT}; then used=yes; else used=no; fi`,
      `if [ "$changed" = no ]; then echo "${AUDIT_POLICY_PATH} is current"; elif [ "$used" = yes ] && systemctl is-active --quiet k3s; then sudo systemctl restart k3s || { echo "Wrote ${AUDIT_POLICY_PATH}, but couldn't restart k3s for the API server to read it" >&2; exit 1; }; echo "wrote ${AUDIT_POLICY_PATH} and restarted k3s"; else echo "wrote ${AUDIT_POLICY_PATH}"; fi`,
    ],
    stdin: buildAuditPolicy,
    output: OutputType.Raw,
  },
];

/**
 * Check each server is keeping the log.
 *
 * Looked at on the server itself, since the log is a file there: K3s
 * has to have been started with the policy, and the log has to have
 * been written to lately. The API server answers requests all the
 * time, the doctor's own among them, so a log that's gone quiet is one
 * nothing is writing.
 */
export const AuditLogVerify: CommandSpec = {
  name: "verify-audit-log",
  purpose: CommandPurpose.Verify,
  description: "Verify each server's API server is keeping an audit log",
  scope: CommandScope.EachServer,
  skipWhen: (_config: CloudConfig, context: any) => !isServer(context),
  command: [
    `sudo grep -qs "audit-policy-file=${AUDIT_POLICY_PATH}" ${K3S_UNIT} || { echo "K3s isn't started with an audit policy here, so nothing records who does what through the API. Run the k3s bundle on this server, which writes ${AUDIT_POLICY_PATH} and restarts K3s with it." >&2; exit 1; }`,
    `sudo test -s ${AUDIT_LOG_PATH} || { echo "K3s is started with an audit policy, but ${AUDIT_LOG_PATH} is empty or missing. Check K3s restarted since the k3s bundle ran (systemctl status k3s), and that ${AUDIT_LOG_DIRECTORY} is root's to write." >&2; exit 1; }`,
    `fresh=$(sudo find ${AUDIT_LOG_PATH} -mmin -${STALE_AFTER_MINUTES} 2>/dev/null)`,
    `[ -n "$fresh" ] || { echo "${AUDIT_LOG_PATH} hasn't been written to in ${STALE_AFTER_MINUTES} minutes, though the API server is answering requests. Check the disk isn't full (df -h ${AUDIT_LOG_DIRECTORY}) and K3s's log (journalctl -u k3s) for why." >&2; exit 1; }`,
    `echo "the audit log is being kept: $(sudo du -sh ${AUDIT_LOG_DIRECTORY} | cut -f1) in ${AUDIT_LOG_DIRECTORY}"`,
  ],
  output: OutputType.Raw,
};
