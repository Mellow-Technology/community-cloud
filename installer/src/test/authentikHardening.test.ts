/**
 * @file
 * Authentik's own blueprints: a password reset that leaves
 * administrators alone, and rules that tell somebody when sign in is
 * being probed.
 *
 * What these pin is the shape that makes each one safe, since a
 * blueprint that renders and applies can still be one edit away from
 * doing nothing: a rule with nobody to tell, a flow whose check sits
 * after the email it was meant to stop. Whether Authentik then behaves
 * as the shape promises is checked against a running Authentik, not
 * here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";

import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { getPackage } from "../cli/commands/packages.ts";
import {
  AUTHENTIK_NAMESPACE,
  buildApplyOwnBlueprintCommand,
  buildVerifyRecoveryCommand,
  OWN_BLUEPRINTS,
  RECOVERY_FLOW,
} from "../cli/commands/Authentik.ts";
import type CloudConfig from "../util/CloudConfig.ts";
import { renderInstallerFile } from "../util/template.ts";
import { loadFixtureConfig } from "./helpers.ts";

const RECOVERY = "embed://apps/authentik/Authentik.recovery.blueprint.yaml";
const NOTIFICATIONS = "embed://apps/authentik/Authentik.notifications.blueprint.yaml";
const SECOND_FACTOR = "embed://apps/authentik/Authentik.secondfactor.blueprint.yaml";

// Authentik's own YAML tags, read as what they point at so a test can
// follow a reference: "!KeyOf x" is another entry's id, and "!Find"
// looks an object up by model and field
const BLUEPRINT_TAGS = [
  { tag: "!KeyOf", resolve: (id: string) => ({ keyOf: id }) },
  { tag: "!Find", collection: "seq" as const, resolve: (found: any) => ({ find: found.toJSON() }) },
];

/**
 * A blueprint's entries, rendered for Authentik's namespace as the
 * installer renders them.
 *
 * @param config
 * @param file
 * @returns
 */
function entries(config: CloudConfig, file: string): any[] {
  const rendered = renderInstallerFile(config, file, { templateNamespace: AUTHENTIK_NAMESPACE });

  return parse(rendered, { customTags: BLUEPRINT_TAGS }).entries;
}

/**
 * The fixture, which gives cc-office a mail server, and the same
 * without one.
 *
 * @param values merged over the fixture's
 * @returns
 */
async function configs(values: Record<string, unknown> = {}) {
  const base = await loadFixtureConfig();
  const merged = { ...base.getConfig().values, ...values };

  return {
    mail: await loadFixtureConfig({ values: merged }),
    none: await loadFixtureConfig({ values: merged, smtp: null }),
  };
}

/**
 * The names of the rules bound to a stage's place in a flow.
 *
 * @param all the blueprint's entries
 * @param binding the id of the stage's binding
 * @returns
 */
function rulesOn(all: any[], binding: string): string[] {
  return all
    .filter((entry) => entry.model === "authentik_policies.policybinding")
    .filter((entry) => entry.identifiers.target.keyOf === binding)
    .map((entry) => all.find((each) => each.id === entry.identifiers.policy.keyOf).identifiers.name);
}

describe("Authentik's password reset", async () => {
  const { mail, none } = await configs();
  const all = entries(mail, RECOVERY);
  const byId = (id: string) => all.find((entry) => entry.id === id);
  const bindings = all
    .filter((entry) => entry.model === "authentik_flows.flowstagebinding")
    .sort((a, b) => a.identifiers.order - b.identifiers.order);

  it("is a flow of the installer's own, for people who aren't signed in", () => {
    const flow = byId("flow");
    assert.equal(flow.identifiers.slug, RECOVERY_FLOW);
    assert.equal(flow.attrs.designation, "recovery");
    assert.equal(flow.attrs.authentication, "require_unauthenticated");

    // Every stage in it is bound by this file, as the stage is reached
    for (const binding of bindings) {
      assert.deepEqual(binding.identifiers.target, { keyOf: "flow" });
      assert.equal(binding.attrs.evaluate_on_plan, false);
      assert.equal(binding.attrs.re_evaluate_policies, true);
    }
  });

  it("answers the same for a name nobody has, and shows nothing of the account it found", () => {
    const { attrs } = byId("identification");
    assert.equal(attrs.pretend_user_exists, true);
    assert.equal(attrs.show_matched_user, false);
    assert.deepEqual(attrs.user_fields, ["username", "email"]);

    // And takes as long: the rule that evens it out looks the name up
    // the way the stage does
    assert.deepEqual(rulesOn(all, "identification-binding"), ["community-cloud-recovery-even"]);
    assert.match(byId("even").attrs.expression, /username__iexact=asked\) \| Q\(email__iexact=asked\)/);
    assert.match(byId("even").attrs.expression, /make_password\(make_password\(None\)\)/);
  });

  it("never mails a superuser or a cluster administrator", () => {
    const { expression } = byId("protected").attrs;
    assert.match(expression, /filter\(is_superuser=True\)/);
    assert.match(expression, /filter\(name="k8s-admins"\)/);
    // Groups inside the administrators' group count
    assert.match(expression, /all_groups\(\)/);
    // Nor someone deactivated, nor an account that isn't a person's
    assert.match(expression, /not user\.is_active/);
    assert.match(expression, /user\.type not in \("internal", "external"\)/);

    // The swap is made as the email stage is reached, by the rule on
    // that stage's own binding, and it asks the rule above who
    assert.deepEqual(rulesOn(all, "email-binding"), ["community-cloud-recovery-spare"]);
    const spare = byId("spare").attrs.expression;
    assert.match(spare, /ak_call_policy\("community-cloud-recovery-protected"\)/);
    assert.match(spare, /context\["pending_user"\] = User\(username=asked, email=asked\)/);
    // Whatever it finds, the email stage runs: it's the stage that
    // answers the same for nobody
    assert.doesNotMatch(spare, /return False/);
  });

  it("follows a different administrator group", async () => {
    const custom = entries((await configs({ clusterAdminGroup: "k8s-operators" })).mail, RECOVERY);
    const { expression } = custom.find((entry) => entry.id === "protected").attrs;
    assert.match(expression, /filter\(name="k8s-operators"\)/);
    assert.doesNotMatch(expression, /k8s-admins/);
  });

  it("lets nobody choose a password without the link, or for a protected account with one", () => {
    const stages = bindings.map((binding) => binding.identifiers.stage);
    assert.deepEqual(
      stages.map((stage) => stage.keyOf ?? stage.find[1][1]),
      ["identification", "email", "deny", "default-password-change-prompt", "default-password-change-write"],
    );

    // Authentik passes over a stage whose rule fails, so the two that
    // take and write the password each ask for the proof themselves
    assert.deepEqual(rulesOn(all, "prompt-binding"), ["community-cloud-recovery-proven"]);
    assert.deepEqual(rulesOn(all, "write-binding"), ["community-cloud-recovery-proven"]);
    const proven = byId("proven").attrs.expression;
    assert.match(proven, /"is_restored" not in plan\.context:\s+return False/);
    assert.match(proven, /return not ak_call_policy\("community-cloud-recovery-protected"\)\.passing/);

    // And a protected account with a link from somewhere else is told no
    assert.deepEqual(rulesOn(all, "deny-binding"), ["community-cloud-recovery-protected"]);
  });

  it("doesn't sign anyone in, or switch a deactivated account back on", () => {
    assert.ok(!all.some((entry) => entry.model === "authentik_stages_user_login.userloginstage"));
    assert.equal(byId("email").attrs.activate_user_on_success, false);
  });

  it("is what the sign in page and the brand point at", () => {
    const page = all.find((entry) => entry.identifiers?.name === "default-authentication-identification");
    assert.deepEqual(page.attrs.recovery_flow, { keyOf: "flow" });
    const brand = all.find((entry) => entry.model === "authentik_brands.brand");
    assert.deepEqual(brand.identifiers, { domain: "authentik-default" });
    assert.deepEqual(brand.attrs, { flow_recovery: { keyOf: "flow" } });
  });

  it("takes away the flow made by hand before it, mail or no mail", () => {
    for (const config of [mail, none]) {
      const old = entries(config, RECOVERY).find((entry) => entry.identifiers.slug === "password-reset");
      assert.equal(old.model, "authentik_flows.flow");
      assert.equal(old.state, "absent");
    }
  });

  it("isn't there without a mail server, and is taken away if it was", () => {
    const without = entries(none, RECOVERY);
    assert.ok(without.every((entry) => entry.state === "absent"));
    assert.ok(without.some((entry) => entry.model === "authentik_flows.flow" && entry.identifiers.slug === RECOVERY_FLOW));

    // Everything the flow is made of when there is one, bar what is
    // Authentik's own
    const made = all
      .filter((entry) => entry.state === undefined && entry.identifiers.name?.startsWith("community-cloud-"))
      .map((entry) => entry.identifiers.name);
    const removed = without.map((entry) => entry.identifiers.name);
    assert.ok(made.length >= 7);
    for (const name of made) {
      assert.ok(removed.includes(name), name);
    }
  });
});

describe("Authentik's notifications", async () => {
  const { mail, none } = await configs();
  const rules = (all: any[]) => all.filter((entry) => entry.model === "authentik_events.notificationrule" && entry.state !== "absent");

  it("go to the cluster administrators' group, which is made but never changed", async () => {
    for (const [config, name] of [
      [mail, "k8s-admins"],
      [(await configs({ clusterAdminGroup: "k8s-operators" })).mail, "k8s-operators"],
    ] as const) {
      const all = entries(config, NOTIFICATIONS);
      const group = all.find((entry) => entry.model === "authentik_core.group");
      assert.equal(group.identifiers.name, name);
      assert.equal(group.state, "created");
      assert.equal(group.attrs, undefined);

      for (const rule of rules(all)) {
        // "group" is what Authentik's own blueprint sets, and why its
        // rules tell nobody
        assert.deepEqual(rule.attrs.destination_group, { keyOf: group.id }, rule.identifiers.name);
        assert.ok(!("group" in rule.attrs), rule.identifiers.name);
      }

      // And an administrator is whoever that group says
      const administrator = all.find((entry) => entry.id === "administrator-match").attrs.expression;
      assert.match(administrator, new RegExp(`filter\\(name="${name}"\\)`));
    }
  });

  it("are sent in Authentik always, and by email where there's a mail server", () => {
    for (const [config, expected] of [
      [mail, ["local", "email"]],
      [none, ["local"]],
    ] as const) {
      const all = entries(config, NOTIFICATIONS);
      const found = rules(all);
      assert.ok(found.length >= 5);
      for (const rule of found) {
        assert.deepEqual(rule.attrs.transports.map((each: any) => each.keyOf), expected, rule.identifiers.name);
      }

      const transports = all.filter((entry) => entry.model === "authentik_events.notificationtransport");
      assert.equal(transports.find((entry) => entry.id === "local").attrs.mode, "local");
      const email = transports.find((entry) => entry.identifiers.name === "community-cloud-notify-email");
      assert.equal(email.state, expected.length > 1 ? undefined : "absent");
    }
  });

  it("each have something to match, and say so once an hour at most", () => {
    for (const config of [mail, none]) {
      const all = entries(config, NOTIFICATIONS);
      for (const rule of rules(all)) {
        const bound = all.filter(
          (entry) => entry.model === "authentik_policies.policybinding" && entry.identifiers.target.keyOf === rule.id,
        );
        assert.equal(bound.length, 1, rule.identifiers.name);
        const { expression } = all.find((entry) => entry.id === bound[0].identifiers.policy.keyOf).attrs;
        assert.match(expression, /event\.created\.replace\(minute=0, second=0, microsecond=0\)/, rule.identifiers.name);
        assert.match(expression, /created__gte=hour/, rule.identifiers.name);
      }
    }
  });

  it("cover a failed administrator sign in, recovery, suspicious requests, broken rules and a burst", () => {
    const expressions = entries(mail, NOTIFICATIONS)
      .filter((entry) => entry.model === "authentik_policies_expression.expressionpolicy")
      .map((entry) => entry.attrs.expression)
      .join("\n");
    for (const action of [
      "login_failed",
      "custom_recovery_refused",
      "custom_recovery_asked",
      "suspicious_request",
      "policy_exception",
      "configuration_error",
    ]) {
      assert.match(expressions, new RegExp(`"${action}"`), action);
    }
    assert.match(expressions, /\.count\(\) != 20/);

    // The events the recovery flow writes are the ones listened for
    const recovery = entries(mail, RECOVERY).find((entry) => entry.id === "spare").attrs.expression;
    for (const kind of ["recovery_refused", "recovery_asked", "recovery_unknown"]) {
      assert.match(recovery, new RegExp(`"${kind}"`));
      assert.match(expressions, new RegExp(`"custom_${kind}"`));
    }
  });

  it("drop the rule about links sent when no link can be", () => {
    const asked = (config: CloudConfig) =>
      entries(config, NOTIFICATIONS).find(
        (entry) =>
          entry.model === "authentik_events.notificationrule" &&
          entry.identifiers.name === "community-cloud-notify-recovery-asked",
      );
    assert.equal(asked(mail).state, undefined);
    assert.equal(asked(none).state, "absent");
  });
});

describe("a second factor for Authentik's administrators", async () => {
  const { mail, none } = await configs();
  const all = entries(mail, SECOND_FACTOR);
  const stage = all.find((entry) => entry.id === "enrol");

  it("sets one up as they sign in, and never refuses", () => {
    assert.equal(stage.model, "authentik_stages_authenticator_validate.authenticatorvalidatestage");
    assert.equal(stage.attrs.not_configured_action, "configure");
    assert.deepEqual(stage.attrs.device_classes, ["totp", "webauthn"]);
    assert.deepEqual(
      stage.attrs.configuration_stages.map((each: any) => each.find[1][1]),
      ["default-authenticator-totp-setup", "default-authenticator-webauthn-setup"],
    );
  });

  it("is a stage of its own, and changes none of Authentik's", () => {
    // Authentik's blueprint puts its own stages back when Authentik is
    // upgraded, so nothing here is one of them
    for (const entry of all) {
      const name = entry.identifiers.name;
      assert.ok(name === undefined || name.startsWith("community-cloud-"), name);
    }
    assert.ok(!all.some((entry) => entry.model === "authentik_flows.flow"));

    // After the password and Authentik's own second factor stage, and
    // before the stage that signs the person in
    const binding = all.find((entry) => entry.model === "authentik_flows.flowstagebinding");
    assert.deepEqual(binding.identifiers.target.find, ["authentik_flows.flow", ["slug", "default-authentication-flow"]]);
    assert.deepEqual(binding.identifiers.stage, { keyOf: "enrol" });
    assert.ok(binding.identifiers.order > 30 && binding.identifiers.order < 100);
    assert.equal(binding.attrs.evaluate_on_plan, false);
    assert.equal(binding.attrs.re_evaluate_policies, true);
  });

  it("stops only an administrator who has neither kind, and follows the group's name", async () => {
    assert.deepEqual(rulesOn(all, "enrol-binding"), ["community-cloud-administrators-without-second-factor"]);
    const { expression } = all.find((entry) => entry.id === "without").attrs;
    assert.match(expression, /filter\(is_superuser=True\)/);
    assert.match(expression, /filter\(name="k8s-admins"\)/);
    assert.match(expression, /return not \(ak_user_has_authenticator\(user, "totp"\) or ak_user_has_authenticator\(user, "webauthn"\)\)/);

    const custom = entries((await configs({ clusterAdminGroup: "k8s-operators" })).mail, SECOND_FACTOR);
    assert.match(custom.find((entry) => entry.id === "without").attrs.expression, /filter\(name="k8s-operators"\)/);
  });

  it("is the same with or without a mail server", () => {
    assert.deepEqual(entries(none, SECOND_FACTOR), all);
  });

  it("is applied with the others", () => {
    assert.ok(OWN_BLUEPRINTS.some((each) => each.file === SECOND_FACTOR));
    assert.ok(
      buildPackageCommands(getPackage("authentik")!).some((command) => command.name === "authentik-second-factor"),
    );
  });
});

describe("applying Authentik's own blueprints", async () => {
  const AUTHENTIK = getPackage("authentik")!;
  const { mail, none } = await configs();
  const commands = buildPackageCommands(AUTHENTIK);
  const names = commands.map((command) => command.name);

  it("comes after its branding, which waits for Authentik to be up", () => {
    const branding = names.indexOf("authentik-branding");
    assert.ok(branding >= 0);
    for (const blueprint of OWN_BLUEPRINTS) {
      assert.ok(names.indexOf(blueprint.name) > branding, blueprint.name);
    }
    assert.ok(names.includes("authentik-recovery"));
    assert.ok(names.includes("authentik-notifications"));

    // Nobody else's package changes how Authentik behaves
    const other = buildPackageCommands(getPackage("forgejo")!).map((command) => command.name);
    assert.ok(!other.some((name) => OWN_BLUEPRINTS.some((blueprint) => blueprint.name === name)));
  });

  it("renders each for Authentik's namespace, where its mail is said", () => {
    for (const blueprint of OWN_BLUEPRINTS) {
      const command = buildApplyOwnBlueprintCommand(blueprint) as any;

      // With no namespace in the context, as these commands are run
      for (const [config, context] of [
        [mail, undefined],
        [mail, {}],
        [none, undefined],
      ] as const) {
        assert.equal(
          command.stdin(config, context),
          renderInstallerFile(config, blueprint.file, { templateNamespace: AUTHENTIK_NAMESPACE }),
          blueprint.name,
        );
      }
    }

    const recovery = buildApplyOwnBlueprintCommand(OWN_BLUEPRINTS.find((each) => each.name === "authentik-recovery")!) as any;
    assert.match(recovery.stdin(mail, undefined), /designation: recovery/);
    assert.doesNotMatch(recovery.stdin(none, undefined), /designation: recovery/);
  });

  it("waits for the stages of Authentik's own that a blueprint refers to, reading nothing meanwhile", () => {
    for (const blueprint of OWN_BLUEPRINTS) {
      const command = (buildApplyOwnBlueprintCommand(blueprint) as any).command.join("\n");
      assert.match(command, /default-authentication-flow.*< \/dev\/null/s, blueprint.name);

      // Every stage found by name in the blueprint is one waited for
      const rendered = renderInstallerFile(mail, blueprint.file, { templateNamespace: AUTHENTIK_NAMESPACE });
      const found = [
        ...[...rendered.matchAll(/!Find \[authentik_stages_[a-z_.]+, \[name, ([a-z-]+)\]\]/g)].map((match) => match[1]!),
        ...[...rendered.matchAll(/^ {6}name: (default-[a-z-]+)$/gm)].map((match) => match[1]!),
      ];
      for (const stage of found) {
        assert.ok(blueprint.needs.includes(stage), `${blueprint.name}: ${stage}`);
      }
    }
  });

  it("checks afterwards that no other password reset is left", () => {
    assert.ok(names.includes("verify-authentik-recovery"));
    const verify = (buildVerifyRecoveryCommand() as any).command.join("\n");
    assert.match(verify, /designation="recovery"\)\.exclude\(slug="community-cloud-recovery"\)/);
    assert.match(verify, /never mails an administrator/);
    // An Authentik it can't read isn't passed
    assert.match(verify, /Couldn't read Authentik's flows/);
  });
});
