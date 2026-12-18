/**
 * @file
 * Cirrus's own account in Authentik, for looking after organizations'
 * people.
 *
 * An Organization lists its people, and Cirrus puts them in the groups
 * that let them in, and invites the ones with no account. That takes
 * something nothing on the cluster had: a credential that can change
 * Authentik. So it's kept to as little as will do, by the blueprint
 * that makes it (k8s/operators/cirrus/Cirrus.blueprint.yaml), and made
 * only where that can be relied on.
 *
 * Which is the part with a choice in it. Older Authentiks let an
 * account this narrow make itself a superuser, so on one of those the
 * account isn't made, and that's said. It isn't a failure: Cirrus does
 * the rest of its work without, and an organization that lists people
 * says what's missing. The same goes for a cluster with no Authentik.
 *
 * The token is a generated Secret, "cirrus-authentik", made before the
 * account that answers to it. Its being there is what tells Cirrus
 * there's an Authentik to use, so nothing makes it on a cluster where
 * the account won't follow.
 */
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";
import { quoteForShell } from "../../util/shell.ts";
import { renderInstallerFile } from "../../util/template.ts";
import {
  APPLY_BLUEPRINT,
  applicationGroup,
  AUTHENTIK_NAMESPACE,
  AUTHENTIK_WORKER,
  execInWorker,
} from "./Authentik.ts";
import { CommandPurpose, CommandSpec, CommandTarget, OutputType, TerminalCommandSpec } from "./Command.ts";
import { getGateClient } from "./OAuth2Proxy.ts";
import { packageCatalogue } from "./packages.ts";
import { buildCreateSecretCommand, SecretDefinition } from "./Secrets.ts";

// The package all of this is part of
export const CIRRUS_PACKAGE = "cirrus";

// What Cirrus looks for, beside itself:
// operators/cirrus/src/organizations/authentik.rs
export const CIRRUS_AUTHENTIK_SECRET: SecretDefinition = {
  name: "cirrus-authentik",
  description: "Cirrus's token for Authentik",
  username: "community-cloud-cirrus",
  // Nobody types it, and it guards who gets in to every organization
  keyBytes: 32,
};

const BLUEPRINT = "embed://operators/cirrus/Cirrus.blueprint.yaml";

// The client every environment's sign-in uses, which Cirrus's proxies
// read from beside it: operators/cirrus/src/reconcile/gate.rs. Its
// application and provider in Authentik both go by the username, and
// so does the client's ID.
export const CIRRUS_ENVIRONMENTS_SECRET: SecretDefinition = {
  name: "cirrus-environments-oidc",
  description: "The client environments' sign-in uses in Authentik",
  username: "community-cloud-environments",
};

const ENVIRONMENTS_BLUEPRINT = "embed://operators/cirrus/Cirrus.environments.blueprint.yaml";

// Exits 0 when Authentik has the client, and Cirrus's account may keep
// the addresses it sends people back to
const CHECK_ENVIRONMENTS = [
  "import sys",
  "from authentik.core.models import Application, User",
  "from authentik.providers.oauth2.models import OAuth2Provider",
  `name = "${CIRRUS_ENVIRONMENTS_SECRET.username}"`,
  "provider = OAuth2Provider.objects.filter(name=name).first()",
  'cirrus = User.objects.filter(username="community-cloud-cirrus").first()',
  "ok = provider is not None and cirrus is not None",
  "ok = ok and Application.objects.filter(slug=name, provider=provider).exists()",
  'ok = ok and cirrus.has_perm("authentik_providers_oauth2.change_oauth2provider", provider)',
  "sys.exit(0 if ok else 1)",
].join("\n");

// Exits 0 when this Authentik keeps a narrow account narrow, and 3 when
// it doesn't. Two advisories decide it: GHSA-h6c5-mpvq-j4jc, by which
// the account could make itself a superuser, and GHSA-jw8g-8f5p-9pwm,
// by which a flow could go on past a check that failed, which the one
// people join through relies on. The later of their fixes is 2026.5.9,
// and 2026.8.7 for those on 2026.8.
const CHECK_VERSION = [
  "import sys",
  "from authentik import authentik_version",
  'version = tuple(int(part) for part in authentik_version().split("-")[0].split(".")[:3])',
  "sys.exit(0 if (2026, 5, 9) <= version < (2026, 6, 0) or version >= (2026, 8, 7) else 3)",
].join("\n");

// Exits 0 when Authentik has the account's token and the flow
const CHECK_ACCOUNT = [
  "import sys",
  "from authentik.core.models import Token",
  "from authentik.flows.models import Flow",
  'token = Token.objects.filter(identifier="community-cloud-cirrus").first()',
  "key = sys.stdin.readline().strip()",
  'sys.exit(0 if token is not None and token.key == key and Flow.objects.filter(slug="community-cloud-join").exists() else 1)',
].join("\n");

/**
 * Every application's group, whether or not the application is
 * installed. Cirrus's account can make a group by any name that's
 * free, and these are names that let people in.
 *
 * @returns
 */
export function applicationGroups(): string[] {
  return packageCatalogue
    .flatMap((definition) => [
      ...(definition.authentik !== undefined ? [definition.authentik.slug] : []),
      ...(definition.gate !== undefined ? [getGateClient(definition.gate).slug] : []),
    ])
    .map(applicationGroup)
    .sort();
}

/**
 * The blueprint, rendered.
 *
 * @param config
 * @param context
 * @returns
 */
export function renderCirrusBlueprint(config: CloudConfig, context: any = {}): string {
  return renderInstallerFile(config, BLUEPRINT, {
    ...context,
    templateValues: { ...context.templateValues, applicationGroups: applicationGroups() },
  });
}

/**
 * Make Cirrus's token, on a cluster whose Authentik can be trusted
 * with it.
 *
 * @param namespace
 * @returns
 */
export function buildCirrusTokenCommand(namespace: string): CommandSpec {
  const create = buildCreateSecretCommand(CIRRUS_AUTHENTIK_SECRET, namespace);
  const without = "so Cirrus won't put organizations' people in their groups or invite them";

  return {
    ...create,
    command: [
      `if ! kubectl -n ${AUTHENTIK_NAMESPACE} get deployment ${AUTHENTIK_WORKER} > /dev/null 2>&1; then echo "There's no Authentik in ${AUTHENTIK_NAMESPACE}, ${without}. Run the cirrus package again once there is."; exit 0; fi`,
      `kubectl -n ${AUTHENTIK_NAMESPACE} rollout status deployment/${AUTHENTIK_WORKER} --timeout=600s > /dev/null || { echo "Authentik's worker didn't come up, so Cirrus couldn't be given an account" >&2; exit 1; }`,
      // Given nothing to read, or it would take the Secret waiting on
      // this command's standard input
      `${execInWorker()} ak shell -c ${quoteForShell(CHECK_VERSION)} < /dev/null > /dev/null 2>&1; answered=$?`,
      `if [ "$answered" = 3 ]; then echo "This Authentik is older than 2026.5.9 (or 2026.8.7), ${without}: on it, an account able to would be able to take over. Upgrade the authentik package, then run the cirrus package again."; exit 0; fi`,
      `[ "$answered" = 0 ] || { echo "Couldn't ask Authentik its version" >&2; exit 1; }`,
      ...((create as TerminalCommandSpec).command as string[]),
    ],
  };
}

/**
 * Make the account the token is for, and the flow people join through.
 *
 * @param namespace
 * @returns
 */
export function buildCirrusAccountCommand(namespace: string): CommandSpec {
  const secret = `kubectl -n ${quoteForShell(namespace)} get secret ${CIRRUS_AUTHENTIK_SECRET.name}`;
  const read = (key: string) => `${secret} -o jsonpath='{.data.${key}}' | base64 -d`;

  return {
    name: "cirrus-authentik-account",
    description: "Give Cirrus an account in Authentik, to look after organizations' people",
    purpose: CommandPurpose.Apply,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `if ! ${secret} > /dev/null 2>&1; then echo "Cirrus has no token for Authentik, so it gets no account there"; exit 0; fi`,
      "{",
      `  ${read("username")}`,
      "  echo",
      `  ${read("password")}`,
      "  echo",
      "  cat",
      `} | ${execInWorker()} ak shell -c ${quoteForShell(APPLY_BLUEPRINT)} || { echo "Authentik wouldn't take the blueprint for Cirrus's account" >&2; exit 1; }`,
      'echo "Cirrus can look after organizations\' people in Authentik"',
    ],
    stdin: renderCirrusBlueprint,
    output: OutputType.Raw,
  };
}

/**
 * The environments' blueprint, rendered.
 *
 * @param config
 * @param context
 * @returns
 */
export function renderEnvironmentsBlueprint(config: CloudConfig, context: any = {}): string {
  return renderInstallerFile(config, ENVIRONMENTS_BLUEPRINT, context);
}

/**
 * Make the credentials environments' sign-in uses, where Cirrus has an
 * account to keep the client with. Without one the client would be
 * there with nowhere to send people back to.
 *
 * @param namespace
 * @returns
 */
export function buildEnvironmentsSecretCommand(namespace: string): CommandSpec {
  const create = buildCreateSecretCommand(CIRRUS_ENVIRONMENTS_SECRET, namespace);

  return {
    ...create,
    command: [
      `if ! kubectl -n ${quoteForShell(namespace)} get secret ${CIRRUS_AUTHENTIK_SECRET.name} > /dev/null 2>&1; then echo "Cirrus has no account in Authentik, so environments get no sign-in and one that isn't public won't be served"; exit 0; fi`,
      ...((create as TerminalCommandSpec).command as string[]),
    ],
  };
}

/**
 * Register the client with Authentik, and give Cirrus's account the
 * keeping of where it sends people back to.
 *
 * @param namespace
 * @returns
 */
export function buildEnvironmentsClientCommand(namespace: string): CommandSpec {
  const secret = `kubectl -n ${quoteForShell(namespace)} get secret ${CIRRUS_ENVIRONMENTS_SECRET.name}`;
  const read = (key: string) => `${secret} -o jsonpath='{.data.${key}}' | base64 -d`;

  return {
    name: "cirrus-authentik-environments",
    description: "Register the sign-in in front of environments with Authentik",
    purpose: CommandPurpose.Apply,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `if ! ${secret} > /dev/null 2>&1; then echo "There are no credentials for environments' sign-in, so Authentik isn't told of it"; exit 0; fi`,
      "{",
      `  ${read("username")}`,
      "  echo",
      `  ${read("password")}`,
      "  echo",
      "  cat",
      `} | ${execInWorker()} ak shell -c ${quoteForShell(APPLY_BLUEPRINT)} || { echo "Authentik wouldn't take the blueprint for environments' sign-in" >&2; exit 1; }`,
      'echo "Environments can be put behind a sign-in"',
    ],
    stdin: renderEnvironmentsBlueprint,
    output: OutputType.Raw,
  };
}

/**
 * Check Authentik has the environments' client, and that Cirrus may
 * keep it.
 *
 * @param namespace
 * @returns
 */
export function buildVerifyEnvironmentsClientCommand(namespace: string): CommandSpec {
  const secret = `kubectl -n ${quoteForShell(namespace)} get secret ${CIRRUS_ENVIRONMENTS_SECRET.name}`;

  return {
    name: "verify-cirrus-authentik-environments",
    description: "Verify Authentik has the sign-in in front of environments, if there is one",
    purpose: CommandPurpose.Verify,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `if ! ${secret} > /dev/null 2>&1; then echo "Environments have no sign-in, so only public ones are served"; exit 0; fi`,
      `${execInWorker()} ak shell -c ${quoteForShell(CHECK_ENVIRONMENTS)} < /dev/null > /dev/null || { echo "Authentik hasn't got the client environments sign in through, or Cirrus can't keep it. Run the cirrus package again." >&2; exit 1; }`,
      'echo "Environments can be put behind a sign-in"',
    ],
    output: OutputType.Raw,
  };
}

/**
 * Check Authentik knows the token Cirrus has.
 *
 * @param namespace
 * @returns
 */
export function buildVerifyCirrusAccountCommand(namespace: string): CommandSpec {
  const secret = `kubectl -n ${quoteForShell(namespace)} get secret ${CIRRUS_AUTHENTIK_SECRET.name}`;

  return {
    name: "verify-cirrus-authentik-account",
    description: "Verify Authentik knows Cirrus's account, if it has one",
    purpose: CommandPurpose.Verify,
    runOn: CommandTarget.ControlPlane,
    env: buildKubeEnv,
    command: [
      `if ! ${secret} > /dev/null 2>&1; then echo "Cirrus has no account in Authentik, so organizations' people are looked after by hand"; exit 0; fi`,
      `{ ${secret} -o jsonpath='{.data.password}' | base64 -d; echo; } | ${execInWorker()} ak shell -c ${quoteForShell(CHECK_ACCOUNT)} > /dev/null || { echo "Authentik doesn't know the token Cirrus has, or has lost the flow people join through. Run the cirrus package again." >&2; exit 1; }`,
      'echo "Cirrus can look after organizations\' people in Authentik"',
    ],
    output: OutputType.Raw,
  };
}
