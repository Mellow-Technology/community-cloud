/**
 * @file
 * Registering an application with Authentik, so it can sign people in
 * through it.
 *
 * Single sign on needs both ends to agree on a client: Authentik has
 * to know the application, where to send people back to, and the
 * secret it will present, and the application has to be given the
 * same. Done by hand that is a trip through Authentik's admin pages
 * per application, copying a generated secret from one browser tab
 * into a Kubernetes Secret, which is exactly the kind of step that
 * gets done once on the first cluster and never written down.
 *
 * So the installer makes the credentials — an ordinary generated
 * Secret, whose username is the client ID and whose password is the
 * client secret — and tells Authentik about them with a blueprint.
 * Blueprints are Authentik's own declarative format: each entry is
 * found by its identifiers and created or updated to match, so
 * applying one twice is the same as applying it once, and an
 * application's provider can be put back the way it should be by
 * running the install again.
 *
 * How the blueprint gets in is the part with a choice in it.
 * Authentik reads blueprints from files under /blueprints, and its
 * chart can mount ConfigMaps there — but Authentik may have been
 * installed by hand, with values this installer doesn't own, and a
 * mount listed in any values would have to know about every
 * application in advance. "ak apply_blueprint" doesn't help either:
 * it only reads paths inside /blueprints, which the worker can't
 * write to. What's left is the importer itself, run in the worker
 * through "ak shell" with the blueprint on standard input. It is the
 * same code "apply_blueprint" calls, and Authentik records each
 * change it makes as an event from "authentik-shell", so what the
 * installer did shows up in Authentik's own log.
 *
 * The client ID and secret travel the same way, ahead of the
 * blueprint, and reach it through "!Context". They're read out of
 * the Secret and piped straight into the worker without ever being
 * a word on a command line, here or there.
 *
 * Requires:
 * - Authentik running in cc-office, as the release "authentik"
 * - the client's Secret, made by the package's "secrets"
 */
import {
  CommandPurpose,
  CommandSpec,
  CommandTarget,
  OutputType,
} from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { quoteForShell } from "../../util/shell.ts";
import { renderInstallerFile } from "../../util/template.ts";

// Where Authentik runs. The authentik package installs it here, into
// the same namespace as the office applications it signs people into.
export const AUTHENTIK_NAMESPACE = "cc-office";

// The package that installs Authentik itself
export const AUTHENTIK_PACKAGE = "authentik";

// The chart names its worker after the release, and the release is
// "authentik". The worker rather than the server because blueprints
// are applied there, and because it's the one that isn't answering
// requests from people signing in.
export const AUTHENTIK_WORKER = "authentik-worker";

// What an application's own group in Authentik is called: this, then
// the application's slug. Each application lets in that group and the
// cluster's administrators, so being given one application says
// nothing about the others. Its own prefix, and not the "k8s-" one of
// a namespace's group, because those are the groups the API server
// lets in and Meteorologist opens to (see ClusterSignIn.ts): someone
// given Grafana shouldn't be given the cluster with it.
export const APPLICATION_GROUP_PREFIX = "app-";

/**
 * The Authentik group whose members may use an application.
 *
 * @param slug
 * @returns
 */
export function applicationGroup(slug: string): string {
  return `${APPLICATION_GROUP_PREFIX}${slug}`;
}

/**
 * The single sign on client a package needs.
 *
 * - blueprint: an Authentik blueprint describing the provider and the
 *   application. Rendered as a template first, like everything else
 *   in k8s/, so it can name the application's own domain. It refers
 *   to the credentials as "!Context client_id" and
 *   "!Context client_secret".
 * - secret: the generated Secret holding them, in the package's own
 *   namespace — the username is the client ID and the password the
 *   client secret
 * - slug: the application's slug in the blueprint, which is how the
 *   check afterwards finds it
 */
export interface AuthentikClient {
  blueprint: string;
  secret: string;
  slug: string;
}

// Run in the worker by "ak shell". Reads the client ID and secret off
// the first two lines of standard input and the blueprint from the
// rest, then does what "ak apply_blueprint" does: validate, say why if
// it isn't valid, and apply. Validation runs inside a transaction that
// is rolled back, so an invalid blueprint changes nothing at all
// rather than half of what it describes.
export const APPLY_BLUEPRINT = [
  "import sys",
  "from authentik.blueprints.v1.importer import Importer",
  "context = {",
  '    "client_id": sys.stdin.readline().strip(),',
  '    "client_secret": sys.stdin.readline().strip(),',
  "}",
  "importer = Importer.from_string(sys.stdin.read(), context)",
  "valid, logs = importer.validate()",
  "if not valid:",
  "    for log in logs:",
  '        print(f"  {log.event} {log.attributes}", file=sys.stderr)',
  "    sys.exit(1)",
  "if not importer.apply():",
  "    sys.exit(1)",
].join("\n");

/**
 * The Python that checks an application is there with a provider
 * behind it.
 *
 * @param slug
 * @returns
 */
function buildCheckApplication(slug: string): string {
  return [
    "import sys",
    "from authentik.core.models import Application",
    `application = Application.objects.filter(slug=${JSON.stringify(slug)}).first()`,
    "sys.exit(0 if application is not None and application.provider is not None else 1)",
  ].join("\n");
}

/**
 * The part of a command that runs something in the Authentik worker.
 *
 * @returns
 */
export function execInWorker(): string {
  return `kubectl -n ${AUTHENTIK_NAMESPACE} exec -i deployment/${AUTHENTIK_WORKER} --`;
}

/**
 * Check Authentik is there and up, before trying to tell it anything.
 *
 * Its own command rather than part of the apply, so that a cluster
 * without Authentik is told that in so many words — and so that it
 * says so before the application is installed, rather than leaving
 * one running that nobody can sign in to.
 *
 * @param owner the package asking
 * @returns
 */
export function buildRequireAuthentikCommand(owner: string): CommandSpec {
  return {
    name: `require-authentik-${owner}`,
    description: `Check Authentik is running, for ${owner} to sign in through`,
    purpose: CommandPurpose.Require,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `ready=$(kubectl -n ${AUTHENTIK_NAMESPACE} get deployment ${AUTHENTIK_WORKER} -o jsonpath='{.status.readyReplicas}' 2>/dev/null)`,
      `[ -n "$ready" ] && [ "$ready" -gt 0 ] || { echo "${owner} signs in through Authentik, and there's no ready ${AUTHENTIK_WORKER} in ${AUTHENTIK_NAMESPACE}. Install Authentik first — the authentik package, or its chart as the release \\"authentik\\"." >&2; exit 1; }`,
      `echo "Authentik is running in ${AUTHENTIK_NAMESPACE}"`,
    ],
    output: OutputType.Raw,
  };
}

// The chart names its server after the release too. Its image is how
// the Authentik that's running is known before anything is changed.
export const AUTHENTIK_SERVER = "authentik-server";

// Authentik upgrades one release line at a time and refuses to start
// on a database from further back: each line here, and the only older
// line it can be reached from. A line that isn't here isn't checked,
// so add the next one with the version that pins it (packages.ts).
export const AUTHENTIK_UPGRADES_FROM: Record<string, string> = {
  "2026.8": "2026.5",
  "2026.11": "2026.8",
};

/**
 * A release line as one number that sorts, in shell arithmetic: the
 * year times a hundred, plus the month.
 *
 * @param line such as "2026.11"
 * @returns
 */
function lineNumber(line: string): string {
  const [year, month] = line.split(".");

  return `$(( ${year} * 100 + ${month} ))`;
}

/**
 * Check the Authentik that's running can be upgraded to the one about
 * to be installed, before anything is changed.
 *
 * Authentik won't skip a release line. A new server pointed at a
 * database from two lines back exits as it starts, and since the old
 * pods are only replaced once new ones are ready, what the person
 * running the install would see is the chart waiting until it gives
 * up, with the reason in a pod's log. This says it in so many words
 * instead, with what to do. Going back a line is refused too:
 * Authentik has no way to migrate its database down.
 *
 * Asked of the server's image, not of Authentik itself, so it answers
 * when Authentik is down. An image whose tag isn't a version is let
 * through, since somebody chose it.
 *
 * @param version the chart version about to be installed
 * @returns
 */
export function buildRequireUpgradePathCommand(version: string): CommandSpec {
  const line = version.split(".").slice(0, 2).join(".");
  const from = AUTHENTIK_UPGRADES_FROM[line];

  return {
    name: "require-authentik-upgrade-path",
    description: `Check the Authentik that's running can be upgraded to ${version}`,
    purpose: CommandPurpose.Require,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `image=$(kubectl -n ${AUTHENTIK_NAMESPACE} get deployment ${AUTHENTIK_SERVER} -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null)`,
      `[ -n "$image" ] || { echo "Authentik isn't installed yet, so there's nothing to upgrade from"; exit 0; }`,
      'running="${image##*:}"',
      `case "$running" in [0-9][0-9][0-9][0-9].[0-9]*.[0-9]*) ;; *) echo "Authentik is running $image, which doesn't say its version, so the way to ${version} isn't checked"; exit 0 ;; esac`,
      'has=$(( $(echo "$running" | cut -d. -f1) * 100 + $(echo "$running" | cut -d. -f2) ))',
      `[ "$has" -le ${lineNumber(line)} ] || { echo "Authentik is running $running, which is newer than the ${version} this would install, and Authentik can't migrate its database back. Pin the version it's on, packages.authentik.version in the configuration, or restore a backup of its database from before it was upgraded." >&2; exit 1; }`,
      ...(from !== undefined
        ? [
            `[ "$has" -ge ${lineNumber(from)} ] || { echo "Authentik is running $running, and ${version} can only be reached from ${from}: Authentik upgrades one release line at a time and won't start on a database from further back. Install the newest ${from} release first, by setting packages.authentik.version to it in the configuration and running the authentik package, then take that out and run it again. k8s/apps/README.md has the steps under \\"Upgrading Authentik\\"." >&2; exit 1; }`,
          ]
        : []),
      `echo "Authentik $running can be upgraded to ${version}"`,
    ],
    output: OutputType.Raw,
  };
}

// Run in the worker by "ak shell": stop people renaming themselves,
// and print how many rows that changed.
//
// Where the setting lives is Authentik's own business and has moved:
// 2026.11 keeps it with the rest of its system settings, and before
// that it was a setting of each tenant, of which a stock Authentik
// had one. Both are looked for, newest first, because a cluster on its
// way to the pinned version passes through 2026.8 with this installer
// (k8s/apps/README.md, "Upgrading Authentik"). An Authentik it can't
// be read from is said to be that, not passed.
const FIND_USERNAME_SETTING = [
  "try:",
  "    from authentik.admin.models import SystemSettings as Settings",
  "except ImportError:",
  "    from authentik.tenants.models import Tenant as Settings",
];

const FIX_USERNAMES = [
  ...FIND_USERNAME_SETTING,
  "print(Settings.objects.filter(default_user_change_username=True).update(default_user_change_username=False))",
].join("\n");

// Exits 1 when people are let rename themselves and 2 when this
// Authentik doesn't keep the setting where it's looked for
const CHECK_USERNAMES = [
  "import sys",
  "try:",
  ...FIND_USERNAME_SETTING.map((line) => `    ${line}`),
  "    allowed = Settings.objects.filter(default_user_change_username=True).exists()",
  "except Exception:",
  "    sys.exit(2)",
  "sys.exit(1 if allowed else 0)",
].join("\n");

/**
 * Stop people changing their own username in Authentik.
 *
 * The cluster knows a person by their Authentik username
 * (ClusterSignIn.ts), and so do the role bindings that say what they
 * may do. Someone able to rename themselves could take a name a
 * binding was made for: a colleague's who has since left, or one an
 * administrator is about to be given. Authentik has it off unless
 * someone turns it on; this keeps it off, since nothing on the
 * cluster would say so if it weren't.
 *
 * The username is kept as the cluster's name for a person, and this
 * setting held, in place of naming people by Authentik's unchanging
 * ID: that's a hash, and a binding to one tells nobody who it's for.
 * Administrators can still rename people, and a binding to a name
 * nobody has any more is theirs to remove. Binding groups in place
 * of people avoids the question.
 *
 * @returns
 */
export function buildFixUsernamesCommand(): CommandSpec {
  return {
    name: "authentik-fixed-usernames",
    description: "Keep people from changing their own username in Authentik, which is who they are to the cluster",
    purpose: CommandPurpose.Apply,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `kubectl -n ${AUTHENTIK_NAMESPACE} rollout status deployment/${AUTHENTIK_WORKER} --timeout=600s > /dev/null || { echo "Authentik's worker didn't come up, so its settings weren't checked" >&2; exit 1; }`,
      `changed=$(${execInWorker()} ak shell -c ${quoteForShell(FIX_USERNAMES)} | tail -n 1) || { echo "Couldn't read Authentik's settings" >&2; exit 1; }`,
      `if [ "$changed" = 0 ]; then echo "people can't change their own username in Authentik"; else echo "turned off changing your own username in Authentik, which was on"; fi`,
    ],
    output: OutputType.Raw,
  };
}

/**
 * Check people still can't rename themselves. See
 * buildFixUsernamesCommand.
 *
 * @returns
 */
export function buildVerifyUsernamesCommand(): CommandSpec {
  return {
    name: "verify-authentik-fixed-usernames",
    description: "Verify people can't change their own username in Authentik",
    purpose: CommandPurpose.Verify,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `${execInWorker()} ak shell -c ${quoteForShell(CHECK_USERNAMES)} > /dev/null; answered=$?`,
      `[ "$answered" != 1 ] || { echo "Authentik lets people change their own username (System > Settings, \"Allow users to change username\"). The cluster knows people by that name, so someone could rename themselves into a role binding made for somebody else. Turn it off there, or run the authentik package again, which does." >&2; exit 1; }`,
      `[ "$answered" = 0 ] || { echo "Couldn't read whether Authentik lets people change their own username: this Authentik may keep the setting somewhere the installer doesn't look. Check System > Settings, \"Allow users to change username\", is off." >&2; exit 1; }`,
      `echo "people can't change their own username in Authentik"`,
    ],
    output: OutputType.Raw,
  };
}

/**
 * What produces a blueprint: a rendered file for an application's own
 * client, or one built in code for a gate.
 */
export type BlueprintSource = (config: CloudConfig, context: any) => string;

/**
 * A blueprint that is a template file, rendered against the
 * configuration like everything else in k8s/.
 *
 * @param path
 * @returns
 */
export function blueprintFromFile(path: string): BlueprintSource {
  return (config: CloudConfig, context: any) => renderInstallerFile(config, path, context);
}

/**
 * Register a client with Authentik.
 *
 * @param owner what asked, which names the command
 * @param client the Secret holding the client's credentials, and the
 *   application's slug
 * @param namespace where the client's Secret is
 * @param blueprint what to hand Authentik
 * @returns
 */
export function buildApplyBlueprintCommand(
  owner: string,
  client: Pick<AuthentikClient, "secret" | "slug">,
  namespace: string,
  blueprint: BlueprintSource,
): CommandSpec {
  const quotedNamespace = quoteForShell(namespace);
  const quotedSecret = quoteForShell(client.secret);
  const read = (key: string) =>
    `kubectl -n ${quotedNamespace} get secret ${quotedSecret} -o jsonpath='{.data.${key}}' | base64 -d`;

  return {
    name: `authentik-blueprint-${owner}`,
    description: `Register ${owner} with Authentik, so it can sign people in`,
    purpose: CommandPurpose.Apply,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `kubectl -n ${quotedNamespace} get secret ${quotedSecret} > /dev/null 2>&1 || { echo "The client credentials ${client.secret} aren't in ${namespace}, so there's nothing to give Authentik" >&2; exit 1; }`,

      // The credentials first, a line each, then the rendered
      // blueprint this command was handed on its own standard input
      "{",
      `  ${read("username")}`,
      "  echo",
      `  ${read("password")}`,
      "  echo",
      "  cat",
      `} | ${execInWorker()} ak shell -c ${quoteForShell(APPLY_BLUEPRINT)} || { echo "Authentik wouldn't take the blueprint for ${owner}" >&2; exit 1; }`,
      `echo "${owner} is registered with Authentik as ${client.slug}"`,
    ],
    stdin: blueprint,
    output: OutputType.Raw,
  };
}

// How Authentik looks, which isn't any application's: its name, and
// the stylesheet that makes it one of Community Cloud's own pages
const BRANDING_BLUEPRINT = "embed://apps/authentik/Authentik.blueprint.yaml";

// Whether Authentik has made the flow people sign in through
const CHECK_SIGN_IN_FLOW = [
  "import sys",
  "from authentik.flows.models import Flow",
  'sys.exit(0 if Flow.objects.filter(slug="default-authentication-flow").exists() else 1)',
].join("\n");

// How many times to look for that flow, ten seconds apart: a new
// Authentik has it within a minute or two of its worker starting, and
// five minutes is past where waiting longer would help
const BRANDING_TRIES = 30;

/**
 * Give Authentik Community Cloud's name and look. The same way in as
 * an application's blueprint, with no client: the two lines the
 * importer reads credentials from are left empty, and the blueprint
 * refers to neither.
 *
 * @returns
 */
export function buildApplyBrandingCommand(): CommandSpec {
  return {
    name: "authentik-branding",
    description: "Give Authentik Community Cloud's name and look",
    purpose: CommandPurpose.Apply,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      // A new Authentik makes its sign in flow a little after it
      // starts, and the blueprint changes that flow's title: applied
      // before the flow is there, it would be refused for trying to
      // make one. The look is given nothing to read, or it would take
      // the blueprint waiting on this command's standard input.
      `tries=0; until ${execInWorker()} ak shell -c ${quoteForShell(CHECK_SIGN_IN_FLOW)} < /dev/null > /dev/null 2>&1; do tries=$((tries + 1)); [ "$tries" -lt ${BRANDING_TRIES} ] || { echo "Authentik hasn't made its sign in flow, so its branding can't be applied yet. Run the authentik package again once it has." >&2; exit 1; }; sleep 10; done`,
      "{",
      "  echo",
      "  echo",
      "  cat",
      `} | ${execInWorker()} ak shell -c ${quoteForShell(APPLY_BLUEPRINT)} || { echo "Authentik wouldn't take its branding" >&2; exit 1; }`,
      'echo "Authentik has Community Cloud\'s name and look"',
    ],
    stdin: blueprintFromFile(BRANDING_BLUEPRINT),
    output: OutputType.Raw,
  };
}

/**
 * One of the blueprints that are Authentik's own, not an
 * application's: how its recovery behaves, and who is told what.
 *
 * - name: the command's name
 * - file: the template under k8s/
 * - description: what the command says it is doing
 * - done: what it says once it has
 * - needs: the stages of Authentik's own making the blueprint refers
 *   to, which a new Authentik takes a minute or two to make
 */
export interface OwnBlueprint {
  name: string;
  file: string;
  description: string;
  done: string;
  needs: string[];
}

// Applied in this order after the branding, each on its own so that
// one Authentik won't take doesn't hold up the others' report of why
export const OWN_BLUEPRINTS: OwnBlueprint[] = [
  {
    name: "authentik-recovery",
    file: "embed://apps/authentik/Authentik.recovery.blueprint.yaml",
    description: "Give Authentik a password reset that never mails an administrator",
    done: "Authentik's password reset is the installer's, and leaves administrators alone",
    needs: [
      "default-authentication-identification",
      "default-password-change-prompt",
      "default-password-change-write",
    ],
  },
  {
    name: "authentik-notifications",
    file: "embed://apps/authentik/Authentik.notifications.blueprint.yaml",
    description: "Have Authentik tell the cluster's administrators when sign in is being probed",
    done: "Authentik tells the cluster's administrators when sign in is being probed, or is broken",
    needs: [],
  },
  {
    name: "authentik-second-factor",
    file: "embed://apps/authentik/Authentik.secondfactor.blueprint.yaml",
    description: "Have Authentik's administrators set up a second factor as they sign in",
    done: "an administrator without a second factor sets one up the next time they sign in to Authentik",
    needs: ["default-authenticator-totp-setup", "default-authenticator-webauthn-setup"],
  },
];

// The recovery flow Authentik.recovery.blueprint.yaml makes
export const RECOVERY_FLOW = "community-cloud-recovery";

/**
 * The Python that says whether Authentik has made its sign in flow and
 * the stages a blueprint refers to.
 *
 * @param stages
 * @returns
 */
function buildCheckDefaults(stages: string[]): string {
  return [
    "import sys",
    "from authentik.flows.models import Flow, Stage",
    `stages = ${JSON.stringify(stages)}`,
    'flow = Flow.objects.filter(slug="default-authentication-flow").exists()',
    "sys.exit(0 if flow and Stage.objects.filter(name__in=stages).count() == len(stages) else 1)",
  ].join("\n");
}

/**
 * Apply one of Authentik's own blueprints. The same way in as its
 * branding: no client, so the two lines the importer reads
 * credentials from are left empty.
 *
 * Rendered for Authentik's namespace, which the branding had no need
 * of: whether there is a mail server is said per namespace, and these
 * blueprints differ by it.
 *
 * @param blueprint
 * @returns
 */
export function buildApplyOwnBlueprintCommand(blueprint: OwnBlueprint): CommandSpec {
  const check = buildCheckDefaults(blueprint.needs);

  return {
    name: blueprint.name,
    description: blueprint.description,
    purpose: CommandPurpose.Apply,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      // A blueprint that refers to a stage Authentik hasn't made yet
      // is refused. The look is given nothing to read, or it would
      // take the blueprint waiting on this command's standard input.
      `tries=0; until ${execInWorker()} ak shell -c ${quoteForShell(check)} < /dev/null > /dev/null 2>&1; do tries=$((tries + 1)); [ "$tries" -lt ${BRANDING_TRIES} ] || { echo "Authentik hasn't made the flows and stages of its own that ${blueprint.name} builds on. Run the authentik package again once it has." >&2; exit 1; }; sleep 10; done`,
      "{",
      "  echo",
      "  echo",
      "  cat",
      `} | ${execInWorker()} ak shell -c ${quoteForShell(APPLY_BLUEPRINT)} || { echo "Authentik wouldn't take the blueprint ${blueprint.name}" >&2; exit 1; }`,
      `echo ${quoteForShell(blueprint.done)}`,
    ],
    stdin: (config: CloudConfig, context: any) =>
      renderInstallerFile(config, blueprint.file, {
        ...(context ?? {}),
        templateNamespace: AUTHENTIK_NAMESPACE,
      }),
    output: OutputType.Raw,
  };
}

// Run in the worker by "ak shell": print the recovery flows that
// aren't the installer's, on one line after a word that shows the
// line is this script's and not something Authentik said on the way
const CHECK_RECOVERY_FLOWS = [
  "from authentik.flows.models import Flow",
  `others = Flow.objects.filter(designation="recovery").exclude(slug=${JSON.stringify(RECOVERY_FLOW)})`,
  'print("recovery-flows:" + " ".join(others.values_list("slug", flat=True)))',
].join("\n");

/**
 * Check the only way to reset a password by email is the installer's.
 *
 * Its flow never mails an administrator. One made by hand beside it
 * has no such rule unless somebody gave it one, and a flow answers at
 * its address whether or not anything links to it: the sign in page
 * pointing at the installer's flow doesn't stop a person who knows the
 * other's address from opening it.
 *
 * @returns
 */
export function buildVerifyRecoveryCommand(): CommandSpec {
  return {
    name: "verify-authentik-recovery",
    description: "Verify Authentik has no password reset besides the installer's",
    purpose: CommandPurpose.Verify,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `found=$(${execInWorker()} ak shell -c ${quoteForShell(CHECK_RECOVERY_FLOWS)} < /dev/null 2> /dev/null | tail -n 1)`,
      `case "$found" in recovery-flows:*) others=\${found#recovery-flows:} ;; *) echo "Couldn't read Authentik's flows" >&2; exit 1 ;; esac`,
      `[ -z "$others" ] || { echo "Authentik has a recovery flow the installer didn't make: $others. The installer's, ${RECOVERY_FLOW}, never mails an administrator; another answers at its own address, /if/flow/<slug>/, and may. Remove it in Authentik under Flows and Stages > Flows, or give it the same rule." >&2; exit 1; }`,
      `echo "the only password reset in Authentik is the installer's, if there's one at all"`,
    ],
    output: OutputType.Raw,
  };
}

/**
 * Check the application made it into Authentik.
 *
 * Asks Authentik rather than trusting the apply's exit status: the
 * application is what a person signing in is sent to, and one that
 * exists without a provider behind it fails at exactly that moment.
 *
 * @param owner the package asking
 * @param client
 * @returns
 */
export function buildVerifyAuthentikCommand(
  owner: string,
  client: Pick<AuthentikClient, "slug">,
): CommandSpec {
  return {
    name: `verify-authentik-${owner}`,
    description: `Verify ${owner} is registered with Authentik`,
    purpose: CommandPurpose.Verify,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `${execInWorker()} ak shell -c ${quoteForShell(buildCheckApplication(client.slug))} > /dev/null || { echo "Authentik has no application ${client.slug} with a provider behind it. Run the install again to register ${owner}." >&2; exit 1; }`,
      `echo "${owner} is registered with Authentik as ${client.slug}"`,
    ],
    output: OutputType.Raw,
  };
}
