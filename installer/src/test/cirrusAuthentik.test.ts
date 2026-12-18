/**
 * @file
 * Cirrus's account in Authentik, and the flow people join an
 * organization through.
 *
 * The account is the one credential on the cluster that can change who
 * gets in, so what's held here is mostly what it isn't given. That
 * Authentik keeps it to that was tried against a real one; this keeps
 * the blueprint saying it. The names Cirrus and the installer have to
 * agree on are read from Cirrus's source.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

import { AUTHENTIK_NAMESPACE } from "../cli/commands/Authentik.ts";
import {
  applicationGroups,
  buildCirrusAccountCommand,
  buildCirrusTokenCommand,
  buildEnvironmentsClientCommand,
  buildEnvironmentsSecretCommand,
  CIRRUS_AUTHENTIK_SECRET,
  CIRRUS_ENVIRONMENTS_SECRET,
  renderCirrusBlueprint,
  renderEnvironmentsBlueprint,
} from "../cli/commands/CirrusAuthentik.ts";
import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { getPackage, packageCatalogue, resolveInstallOrder } from "../cli/commands/packages.ts";
import { renderInstallerFile } from "../util/template.ts";
import { configFrom, loadFixtureConfig } from "./helpers.ts";

const CIRRUS = getPackage("cirrus")!;

const source = (file: string) =>
  readFileSync(new URL(`../../../operators/cirrus/src/${file}`, import.meta.url), "utf8");

const constant = (text: string, name: string) =>
  text.match(new RegExp(`const ${name}: &str = "([^"]*)"`))?.[1];

/** The blueprint's entries, with its own tags left as what they name. */
async function entries(): Promise<any[]> {
  const rendered = renderCirrusBlueprint(await loadFixtureConfig());
  return parse(rendered.replace(/!(Context|Find|KeyOf)/g, "")).entries;
}

const ofModel = async (model: string) => (await entries()).filter((entry) => entry.model === model);

describe("Cirrus's account in Authentik", () => {
  it("may make groups and invitations and look people up, and nothing else everywhere", async () => {
    const [role, ...others] = await ofModel("authentik_rbac.role");
    assert.equal(others.length, 0);
    assert.deepEqual(role.attrs.permissions, [
      "authentik_core.add_group",
      "authentik_core.view_user",
      "authentik_stages_invitation.add_invitation",
    ]);
  });

  it("is given rights over what it made by app as well as name", async () => {
    // Django's own groups have permissions of the same names, which
    // Authentik takes without a word and which do nothing
    const [initial] = await ofModel("authentik_rbac.initialpermissions");
    const found = initial.attrs.permissions.map(([, [, codename], [field, app]]: any) => {
      assert.equal(field, "content_type__app_label");
      return `${app}.${codename}`;
    });
    assert.deepEqual(found, [
      "authentik_core.view_group",
      "authentik_core.change_group",
      "authentik_core.delete_group",
      "authentik_core.add_user_to_group",
      "authentik_core.remove_user_from_group",
      "authentik_stages_invitation.view_invitation",
      "authentik_stages_invitation.change_invitation",
      "authentik_stages_invitation.delete_invitation",
    ]);
  });

  it("can't take the name of a group that lets people in", async () => {
    const groups = await ofModel("authentik_core.group");
    const names = groups.map((group) => group.identifiers.name);
    assert.deepEqual(names, ["k8s-admins", ...applicationGroups()]);
    for (const definition of packageCatalogue) {
      const slug = definition.authentik?.slug ?? definition.gate?.name;
      if (slug !== undefined) assert.ok(names.includes(`app-${slug}`), definition.name);
    }
    // Made, and then left alone, members and all
    for (const group of groups) {
      assert.equal(group.state, "created");
      assert.equal(group.attrs, undefined);
    }
  });

  it("has a token the API takes, that never reaches the blueprint itself", async () => {
    const [token] = await ofModel("authentik_core.token");
    assert.equal(token.attrs.intent, "api");
    assert.equal(token.attrs.expiring, false);
    assert.match(renderCirrusBlueprint(await loadFixtureConfig()), /key: !Context client_secret/);
  });

  it("is made only on an Authentik that keeps it narrow, and before anything is created", () => {
    const { command } = buildCirrusTokenCommand("community-cloud") as any;
    const text: string = command.join("\n");
    assert.ok(text.indexOf("authentik_version") < text.indexOf("kubectl create -f -"));
    assert.match(text, /\(2026, 5, 9\) <= version < \(2026, 6, 0\) or version >= \(2026, 8, 7\)/);
    // It has the Secret on its standard input, which asking the
    // version mustn't take
    assert.match(text, /ak shell -c [\s\S]*? < \/dev\/null/);
  });

  it("is made with Cirrus, after its token, and after Authentik when both are being installed", () => {
    const names = buildPackageCommands(CIRRUS).map((command) => command.name);
    const token = names.indexOf(buildCirrusTokenCommand(CIRRUS.namespace).name);
    assert.ok(token >= 0 && token < names.indexOf(buildCirrusAccountCommand(CIRRUS.namespace).name));
    assert.ok(names.includes("verify-cirrus-authentik-account"));

    const order = resolveInstallOrder(configFrom({ packages: { cirrus: true, authentik: true } })).map(
      (each) => each.name,
    );
    assert.ok(order.indexOf("authentik") < order.indexOf("cirrus"));
    // But not pulled in: Cirrus does the rest without it
    const alone = resolveInstallOrder(configFrom({ packages: { cirrus: true } })).map((each) => each.name);
    assert.ok(!alone.includes("authentik"));
  });

  it("is where Cirrus looks for it", async () => {
    const client = source("organizations/authentik.rs");
    const [flow] = await ofModel("authentik_flows.flow");
    assert.equal(constant(client, "SECRET_NAMESPACE"), CIRRUS.namespace);
    assert.equal(constant(client, "SECRET_NAME"), CIRRUS_AUTHENTIK_SECRET.name);
    assert.equal(constant(client, "JOIN_FLOW"), flow.identifiers.slug);
    assert.match(source("settings.rs"), new RegExp(`http://authentik-server\\.${AUTHENTIK_NAMESPACE}\\.svc`));

    const config = await loadFixtureConfig();
    const manifest = renderInstallerFile(config, "embed://operators/cirrus/Cirrus.yaml", {
      templateNamespace: CIRRUS.namespace,
    });
    assert.match(manifest, /CIRRUS_AUTHENTIK_PUBLIC_URL\n\s+value: "https:\/\/auth\./);
  });
});

describe("joining an organization", () => {
  it("asks for a name and a password, shows the address, and never asks who to be", async () => {
    const fields = (await ofModel("authentik_stages_prompt.prompt")).map((prompt) => prompt.attrs.field_key);
    assert.deepEqual(fields, ["invited_email", "name", "password", "password_repeat"]);

    const [flow] = await ofModel("authentik_flows.flow");
    const { branding } = (await loadFixtureConfig()).getConfig().values;
    assert.equal(flow.attrs.title, `Join ${branding.title}`);
  });

  it("takes the group and the address from the invitation, and only an organization's group", async () => {
    const policies = await ofModel("authentik_policies_expression.expressionpolicy");
    const [usable, place] = policies;
    assert.deepEqual(policies.map((policy) => policy.id), ["usable", "place", "lands"]);
    const start = constant(source("organizations/objects.rs"), "GROUP_START");
    assert.ok(usable.attrs.expression.includes(`group.name.startswith("${start}")`));
    assert.match(place.attrs.expression, /"username": email,/);
    // What was typed is read for these two and nothing else
    assert.deepEqual(
      [...place.attrs.expression.matchAll(/given\.get\("(\w+)"/g)].map(([, name]: any) => name),
      ["name", "password"],
    );
  });

  it("is checked as the account is about to be made, not when the flow is planned", async () => {
    const bindings = await ofModel("authentik_flows.flowstagebinding");
    const write = bindings.find((binding) => binding.id === "write-binding");
    assert.equal(write.attrs.re_evaluate_policies, true);
    assert.equal(write.attrs.evaluate_on_plan, false);

    // "any" would let in with one check what the other refused
    assert.equal(write.attrs.policy_engine_mode, "all");
    const checks = (await ofModel("authentik_policies.policybinding")).map(({ identifiers, attrs }) => [
      ...[identifiers.target, identifiers.policy].flat(),
      attrs.negate ?? false,
    ]);
    assert.deepEqual(checks, [
      ["deny-binding", "usable", true],
      ["write-binding", "usable", false],
      ["write-binding", "place", false],
      ["land-joined", "lands", false],
      ["land-signed-in", "lands", false],
    ]);
    const [stage] = await ofModel("authentik_stages_invitation.invitationstage");
    assert.equal(stage.attrs.continue_flow_without_invitation, false);
  });
});

describe("where an organization's people land", () => {
  it("is Meteorologist, by the slug its own blueprint gives it", async () => {
    const config = await loadFixtureConfig();
    const blueprint = renderInstallerFile(config, "embed://apps/meteorologist/Meteorologist.blueprint.yaml", {});
    const application = parse(blueprint.replace(/!(Context|Find|KeyOf)/g, "")).entries.find(
      (entry: any) => entry.model === "authentik_core.application",
    );
    const [stage] = await ofModel("authentik_stages_redirect.redirectstage");
    assert.equal(stage.attrs.target_static, `/application/launch/${application.identifiers.slug}/`);

    const lands = (await ofModel("authentik_policies_expression.expressionpolicy")).find(({ id }) => id === "lands");
    assert.ok(lands.attrs.expression.includes(`filter(slug="${application.identifiers.slug}")`));
  });

  it("is only theirs, and only when they weren't going somewhere else", async () => {
    const lands = (await ofModel("authentik_policies_expression.expressionpolicy")).find(({ id }) => id === "lands");
    const start = constant(source("organizations/objects.rs"), "GROUP_START");
    assert.ok(lands.attrs.expression.includes(`name__startswith="${start}"`));
    assert.match(lands.attrs.expression, /"application" in plan\.context/);
    assert.match(lands.attrs.expression, /\.get\("next"\)/);
  });

  // A rule on the step that signs people in would keep everyone out
  // when it failed; on one after it, it only leaves that step out
  it("is decided after they're signed in, in a step of its own", async () => {
    const bindings = await ofModel("authentik_flows.flowstagebinding");
    const landing = bindings.filter((binding) => [binding.identifiers.stage].flat().includes("land"));
    assert.deepEqual(landing.map((binding) => binding.id), ["land-joined", "land-signed-in"]);
    for (const binding of landing) {
      assert.equal(binding.attrs.evaluate_on_plan, false);
      assert.equal(binding.attrs.re_evaluate_policies, true);
    }

    const [joined, signedIn] = landing;
    const login = bindings.find((binding) => [binding.identifiers.stage].flat().includes("login"));
    assert.ok(joined.identifiers.order > login.identifiers.order);
    // Authentik's own flow signs in at 100
    assert.ok(signedIn.identifiers.order > 100);
  });
});

/** The environments' blueprint's entries, tags left as what they name. */
async function environmentEntries(): Promise<any[]> {
  const rendered = renderEnvironmentsBlueprint(await loadFixtureConfig());
  return parse(rendered.replace(/!(Context|Find|KeyOf)/g, "")).entries;
}

describe("The client environments sign in through", () => {
  it("is where Cirrus's proxies look for it, by the name Cirrus finds it by", async () => {
    const settings = source("settings.rs");
    assert.match(settings, new RegExp(`gate_secret: "${CIRRUS_ENVIRONMENTS_SECRET.name}"`));
    assert.match(settings, new RegExp(`gate_slug: "${CIRRUS_ENVIRONMENTS_SECRET.username}"`));
    assert.match(settings, new RegExp(`gate_namespace: "${CIRRUS.namespace}"`));

    const entries = await environmentEntries();
    const providers = entries.filter((entry) => entry.model === "authentik_providers_oauth2.oauth2provider");
    const [application] = entries.filter((entry) => entry.model === "authentik_core.application");
    for (const provider of providers) {
      assert.equal(provider.identifiers.name, CIRRUS_ENVIRONMENTS_SECRET.username);
    }
    assert.equal(application.identifiers.slug, CIRRUS_ENVIRONMENTS_SECRET.username);
  });

  it("is made once with nowhere to send people, and never told where again", async () => {
    // Authentik won't make a provider without the list, and Cirrus
    // keeps it: an install that named it would empty it
    const [made, kept, ...others] = (await environmentEntries()).filter(
      (entry) => entry.model === "authentik_providers_oauth2.oauth2provider",
    );
    assert.equal(others.length, 0);
    assert.equal(made.state, "created");
    assert.deepEqual(made.attrs.redirect_uris, []);
    assert.equal(kept.state, undefined);
    assert.ok(!("redirect_uris" in kept.attrs));
    // Without one a provider signs nobody in
    assert.deepEqual(kept.attrs.grant_types, ["authorization_code"]);
  });

  it("is Cirrus's to see and change, and the only provider that is", async () => {
    const entries = await environmentEntries();
    const granted = entries.flatMap((entry) => (entry.permissions ?? []).map((each: any) => each.permission));
    assert.deepEqual(granted.toSorted(), [
      "authentik_providers_oauth2.change_oauth2provider",
      "authentik_providers_oauth2.view_oauth2provider",
    ]);
    // And nothing about providers anywhere, in its own blueprint
    const [role] = await ofModel("authentik_rbac.role");
    assert.ok(!role.attrs.permissions.some((permission: string) => permission.includes("provider")));
  });

  it("keeps nobody out itself, which is each namespace's proxy's to do", async () => {
    const entries = await environmentEntries();
    assert.ok(!entries.some((entry) => entry.model.startsWith("authentik_policies")));
  });

  it("is made after Cirrus's account, and only where there is one", () => {
    const names = buildPackageCommands(CIRRUS).map((command) => command.name);
    const account = names.indexOf(buildCirrusAccountCommand(CIRRUS.namespace).name);
    const secret = names.indexOf(buildEnvironmentsSecretCommand(CIRRUS.namespace).name);
    const client = names.indexOf(buildEnvironmentsClientCommand(CIRRUS.namespace).name);
    assert.ok(account >= 0 && account < secret && secret < client);
    assert.ok(names.includes("verify-cirrus-authentik-environments"));

    const { command } = buildEnvironmentsSecretCommand(CIRRUS.namespace) as any;
    const text: string = command.join("\n");
    assert.ok(text.indexOf(`get secret ${CIRRUS_AUTHENTIK_SECRET.name}`) < text.indexOf("kubectl create -f -"));
  });

  it("tells Cirrus which group the cluster's admins are in", async () => {
    const config = await loadFixtureConfig();
    const manifest = renderInstallerFile(config, "embed://operators/cirrus/Cirrus.yaml", {
      templateNamespace: CIRRUS.namespace,
    });
    assert.match(manifest, /name: CIRRUS_ADMIN_GROUP\n\s+value: "k8s-admins"/);
    assert.match(source("settings.rs"), /admin_group: "k8s-admins"/);
  });
});
