/**
 * @file
 * Secrets encrypted where the cluster keeps them.
 *
 * Kubernetes stores a Secret as it's given: base64, readable by anyone
 * who can read the datastore. On K3s that's a file on the server, so a
 * copy of the disk, a backup of it, or a snapshot taken by whoever
 * rents out the machine holds every password and key the cluster has.
 * With encryption on, the API server encrypts each Secret before it's
 * stored, with a key K3s makes and keeps beside its other credentials.
 *
 * This doesn't protect against someone with root on a running server,
 * who can read the key as easily as the datastore. It protects the
 * datastore once it's somewhere else.
 *
 * A new server is simply started with the flag, and never stores a
 * Secret any other way. A server that has been running without it is
 * the harder case, since the Secrets it already holds have to be
 * rewritten, and K3s wants it done in an order:
 *
 * 1. "k3s secrets-encrypt enable", while it's still running without
 *    the flag
 * 2. a restart with the flag, which the install does
 * 3. "k3s secrets-encrypt rotate-keys", which makes the key and
 *    rewrites every Secret with it
 * 4. another restart
 *
 * The steps here are the first, third and fourth, on either side of
 * the install. Each looks at where the server has got to, so running
 * the bundle again after any of them failed carries on from there.
 *
 * Step 1 needs a K3s from March 2026 or later (v1.34.6, v1.35.3). On
 * an older one it fails, and then the server is installed without the
 * flag, not stopped: a server given the flag with unencrypted Secrets
 * and no "enable" first isn't something K3s supports. The install
 * upgrades K3s as it goes, so running the bundle a second time turns
 * encryption on. The check at the end fails until it is.
 *
 * Not tried with more than one server. K3s wants "enable" and
 * "rotate-keys" run on one server and every server restarted between
 * them, which these steps don't arrange.
 */
import { CommandPurpose, CommandScope, CommandSpec, OutputType } from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { K3SInstallationType } from "../../util/types.ts";
import { getWaitSeconds, waitUntil } from "../../util/shell.ts";

// XSalsa20 and Poly1305, not K3s's default of AES-CBC, which
// Kubernetes's own documentation calls weak for its padding and
// recommends against. K3s takes this from v1.30.12.
export const SECRETS_ENCRYPTION_PROVIDER = "secretbox";

// The key, and the settings the API server is given. With the
// server's other credentials, root's alone, and what has to be kept
// with any copy of the datastore for the copy to be readable.
export const SECRETS_ENCRYPTION_CONFIG = "/var/lib/rancher/k3s/server/cred/encryption-config.json";

// Written the first time a server starts, so its being there says
// this one has run before and may hold Secrets
const SERVER_TOKEN = "/var/lib/rancher/k3s/server/token";

// K3s's unit, which says what the running server was started with
const K3S_UNIT = "/etc/systemd/system/k3s.service";

// What the first step leaves in the context for the install to read
const CONTEXT_KEY = "secretsEncryption";

// How long to wait for the API server to answer after a restart
const READY_TIMEOUT_SECONDS = 180;

// "rotate-keys" is refused for the first moments after a restart,
// until the server has marked itself a control plane node. This many
// tries, ten seconds apart, is a couple of minutes.
const ROTATE_ATTEMPTS = 12;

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

/**
 * Whether this server is being installed without encryption, because
 * it couldn't be prepared for it.
 *
 * @param context
 * @returns
 */
function isDeferred(context: any): boolean {
  return context !== undefined && context !== null && context[CONTEXT_KEY] === "off";
}

/**
 * The flags that have the API server encrypt Secrets.
 *
 * None for a server the first step couldn't prepare; see the top of
 * this file.
 *
 * @param context
 * @returns
 */
export function buildSecretsEncryptionArgs(context: any): string[] {
  if (isDeferred(context)) {
    return [];
  }

  return ["--secrets-encryption", `--secrets-encryption-provider=${SECRETS_ENCRYPTION_PROVIDER}`];
}

/**
 * Get a running server ready to be restarted with encryption, before
 * the install restarts it.
 *
 * Says "on" or "off" on its last line for the install to read: "off"
 * only when the server holds unencrypted Secrets and K3s wouldn't
 * take "enable".
 */
export const SecretsEncryptionPrepare: CommandSpec = {
  name: "prepare-secrets-encryption",
  description: "Get a server that's been running without it ready to encrypt its Secrets",
  scope: CommandScope.EachServer,
  skipWhen: (_config: CloudConfig, context: any) => !isServer(context),
  command: [
    `if ! sudo test -e ${SERVER_TOKEN}; then echo "K3s hasn't run as a server here, so it starts with its Secrets encrypted"; echo "secrets-encryption=on"`,
    `elif sudo grep -qs -e "--secrets-encryption" ${K3S_UNIT}; then echo "K3s is already started with secrets encryption"; echo "secrets-encryption=on"`,
    // "enable" writes this file, and until the restart K3s answers
    // nothing about encryption but an error, so the file is how a
    // second run knows the first got this far
    `elif sudo test -e ${SECRETS_ENCRYPTION_CONFIG}; then echo "K3s has been told to encrypt its Secrets, and does once it's restarted"; echo "secrets-encryption=on"`,
    "else",
    `  systemctl is-active --quiet k3s || { echo "K3s has run here without secrets encryption and isn't running now, so it can't be asked to turn it on. Start it (sudo systemctl start k3s), then run the k3s bundle again." >&2; exit 1; }`,
    `  ${waitUntil("sudo k3s secrets-encrypt status >/dev/null 2>&1", READY_TIMEOUT_SECONDS)}`,
    `  state=$(sudo k3s secrets-encrypt status 2>&1) || { echo "Couldn't ask K3s whether it encrypts its Secrets, so nothing was changed: $state" >&2; echo "Check it's answering (sudo k3s kubectl get nodes), then run the k3s bundle again." >&2; exit 1; }`,
    `  if printf '%s' "$state" | grep -q "Encryption Status: Enabled"; then echo "K3s already encrypts its Secrets"; echo "secrets-encryption=on"`,
    `  elif answer=$(sudo k3s secrets-encrypt enable 2>&1) || sudo test -e ${SECRETS_ENCRYPTION_CONFIG}; then echo "K3s will encrypt its Secrets once it's restarted"; echo "secrets-encryption=on"`,
    `  else echo "K3s here wouldn't turn on secrets encryption: $answer" >&2; echo "That takes a K3s from March 2026 or later (v1.34.6, v1.35.3), and this is $(k3s --version | head -n 1). It's being left off for now, so Secrets stay readable in the datastore. Run the k3s bundle again once this one has upgraded K3s." >&2; echo "secrets-encryption=off"; fi`,
    "fi",
  ],
  output: OutputType.Raw,
  saveToContext: (output: any) => ({
    [CONTEXT_KEY]: /secrets-encryption=off\s*$/.test(String(output.parsed)) ? "off" : "on",
  }),
};

/**
 * Make the key and rewrite the Secrets a server already held, once
 * it's running with the flag.
 *
 * Nothing to do on a server that started with the flag from new, or
 * that has been through this before: both already report encryption
 * as on. "rotate-keys" returns when every Secret has been rewritten,
 * about five a second.
 */
export const SecretsEncryptionFinish: CommandSpec = {
  name: "finish-secrets-encryption",
  description: "Encrypt the Secrets a server already held",
  scope: CommandScope.EachServer,
  skipWhen: (_config: CloudConfig, context: any) => !isServer(context) || isDeferred(context),
  command: (_config: CloudConfig, context: any) => {
    const seconds = getWaitSeconds(context, READY_TIMEOUT_SECONDS);

    return [
      waitUntil("sudo k3s secrets-encrypt status >/dev/null 2>&1", seconds),
      `state=$(sudo k3s secrets-encrypt status 2>&1) || { echo "Couldn't ask K3s whether it encrypts its Secrets: $state" >&2; exit 1; }`,
      `if printf '%s' "$state" | grep -q "Encryption Status: Enabled"; then echo "Secrets are encrypted in the datastore"`,
      "else",
      `  printf '%s' "$state" | grep -q "Current Rotation Stage: start" || { echo "K3s is started with secrets encryption but isn't ready to make its key. It says:" >&2; printf '%s\\n' "$state" >&2; exit 1; }`,
      `  tries=0; until answer=$(sudo k3s secrets-encrypt rotate-keys 2>&1); do tries=$((tries + 1)); [ "$tries" -lt ${ROTATE_ATTEMPTS} ] || { echo "K3s wouldn't make its encryption key and rewrite its Secrets: $answer" >&2; echo "Its log says why (sudo journalctl -u k3s | grep secret-encrypt). Nothing is lost: Secrets are as they were, and running the k3s bundle again tries again." >&2; exit 1; }; sleep 10; done`,
      '  echo "$answer"',
      `  sudo systemctl restart k3s || { echo "Secrets are encrypted, but K3s couldn't be restarted afterwards, which it asks for. Restart it (sudo systemctl restart k3s)." >&2; exit 1; }`,
      `  ${waitUntil('sudo k3s secrets-encrypt status 2>/dev/null | grep -q "Encryption Status: Enabled"', seconds)}`,
      `  sudo k3s secrets-encrypt status 2>/dev/null | grep -q "Encryption Status: Enabled" || { echo "K3s made its key and was restarted, but doesn't report encryption as on. It says:" >&2; sudo k3s secrets-encrypt status >&2; exit 1; }`,
      `  echo "Secrets are encrypted in the datastore, the ones already there included"`,
      "fi",
    ];
  },
  output: OutputType.Raw,
};

/**
 * Check each server encrypts its Secrets.
 *
 * Asked of K3s itself, which answers for what the API server is
 * really doing: the flag being in the unit says only what was asked
 * for. A rewrite that never finished counts as a problem, since some
 * Secrets are then still as they were.
 */
export const SecretsEncryptionVerify: CommandSpec = {
  name: "verify-secrets-encryption",
  purpose: CommandPurpose.Verify,
  description: "Verify each server encrypts Secrets in its datastore",
  scope: CommandScope.EachServer,
  skipWhen: (_config: CloudConfig, context: any) => !isServer(context),
  command: [
    `state=$(sudo k3s secrets-encrypt status 2>&1) || { echo "Couldn't ask K3s whether it encrypts its Secrets: $state" >&2; exit 1; }`,
    `printf '%s' "$state" | grep -q "Encryption Status: Enabled" || { echo "K3s doesn't encrypt Secrets here, so every password and key in the cluster is readable in the datastore, and in any copy or backup of it. Run the k3s bundle on this server, which turns it on and restarts K3s twice. It says:" >&2; printf '%s\\n' "$state" >&2; exit 1; }`,
    `stage=$(printf '%s\\n' "$state" | sed -n 's/^Current Rotation Stage: //p')`,
    `case "$stage" in start|reencrypt_finished) ;; *) echo "K3s encrypts new Secrets, but rewriting the ones it already held stopped at \\"$stage\\", so some are still readable in the datastore. Run the k3s bundle on this server again." >&2; exit 1 ;; esac`,
    `printf '%s' "$state" | grep -q "Server Encryption Hashes: All hashes match" || { echo "The servers don't agree on the encryption key. K3s says:" >&2; printf '%s\\n' "$state" >&2; echo "Restarting K3s on each server brings them in line." >&2; exit 1; }`,
    `echo "Secrets are encrypted in the datastore; the key is in ${SECRETS_ENCRYPTION_CONFIG}"`,
  ],
  output: OutputType.Raw,
};
