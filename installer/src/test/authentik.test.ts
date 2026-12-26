/**
 * @file
 * Authentik as a package of the installer's own.
 *
 * It used to come from a plugin, and the applications that sign in
 * through it still accept one installed by hand. What matters here is
 * that everything its pods read as they start is there before the
 * chart is, and that nothing about it is left to change by accident:
 * the chart's version, and the key its sessions are signed with.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parse, parseAllDocuments } from "yaml";

import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { getPackage, packageCatalogue, resolveInstallOrder, resolvePackage } from "../cli/commands/packages.ts";
import {
  applicationGroup,
  AUTHENTIK_NAMESPACE,
  AUTHENTIK_UPGRADES_FROM,
  buildApplyBrandingCommand,
  buildRequireUpgradePathCommand,
} from "../cli/commands/Authentik.ts";
import { CLUSTER_GROUP_PREFIX, METEOROLOGIST_CLIENT_ID } from "../cli/commands/ClusterSignIn.ts";
import { buildGateBlueprint } from "../cli/commands/OAuth2Proxy.ts";
import { buildTemplateValues } from "../util/template.ts";
import { renderInstallerFile } from "../util/template.ts";
import { configFrom, loadFixtureConfig } from "./helpers.ts";

const AUTHENTIK = getPackage("authentik")!;

describe("the authentik package", () => {
  it("is where blueprints are applied, as the release they expect", () => {
    assert.equal(AUTHENTIK.namespace, AUTHENTIK_NAMESPACE);
    assert.equal(AUTHENTIK.releaseName ?? AUTHENTIK.name, "authentik");
  });

  it("pins its chart, since Authentik can't migrate back down", () => {
    assert.match(AUTHENTIK.version ?? "", /^\d+\.\d+\.\d+$/);
  });

  it("runs an Authentik that Cirrus's account is safe in, at least as new as its chart", async () => {
    // Older ones let an account with any rights over groups become a
    // superuser; see CirrusAuthentik.ts, whose rule this is
    const values = parse(
      renderInstallerFile(await loadFixtureConfig(), "embed://apps/authentik/Authentik.values.yaml"),
    );
    const parts = (version: string) => version.split(".").map(Number) as [number, number, number];
    const chart = parts(AUTHENTIK.version!);
    // The chart's own Authentik, unless the values name a later patch
    const running = parts(values.global.image?.tag ?? AUTHENTIK.version!);
    const number = ([year, month, patch]: [number, number, number]) => year * 10000 + month * 100 + patch;
    const safe =
      (number(running) >= 20260509 && number(running) < 20260600) || number(running) >= 20260807;
    assert.ok(safe, running.join("."));
    assert.deepEqual(running.slice(0, 2), chart.slice(0, 2));
    assert.ok(chart[2] <= running[2]);
  });

  it("is told where people reach it, which Authentik won't start without", async () => {
    const values = parse(
      renderInstallerFile(await loadFixtureConfig(), "embed://apps/authentik/Authentik.values.yaml"),
    );
    assert.equal(values.authentik.web.base_url, "https://auth.example.test");
  });

  it("checks the Authentik that's running can be upgraded to this one, before touching anything", () => {
    const commands = buildPackageCommands(AUTHENTIK);
    const check = commands[0] as any;
    assert.equal(check.name, "require-authentik-upgrade-path");
    assert.equal(check.purpose, "require");

    // The pinned line can be reached, and from one line only
    const line = AUTHENTIK.version!.split(".").slice(0, 2).join(".");
    const from = AUTHENTIK_UPGRADES_FROM[line];
    assert.ok(from !== undefined, `${line} isn't in AUTHENTIK_UPGRADES_FROM`);

    const text = check.command.join("\n");
    assert.ok(text.includes(`can only be reached from ${from}`), text);
    assert.ok(text.includes("packages.authentik.version"), text);
    // Reads the Deployment and nothing else
    assert.deepEqual(
      text.match(/kubectl [^|;&>]*/g).map((call: string) => call.split(" ").slice(0, 5).join(" ")),
      [`kubectl -n ${AUTHENTIK_NAMESPACE} get deployment`],
    );
  });

  it("lets a configuration pin the line in between, and checks that step the same way", () => {
    const stepped = resolvePackage("authentik", { version: "2026.8.7" });
    const check = buildPackageCommands(stepped)[0] as any;
    assert.equal(check.name, "require-authentik-upgrade-path");
    assert.ok(check.command.join("\n").includes("can only be reached from 2026.5"));

    // A line nobody has written down is installed without the check's
    // second half, and still never downwards
    const text = (buildRequireUpgradePathCommand("2031.2.0") as any).command as string[];
    assert.ok(!text.join("\n").includes("can only be reached from"));
    assert.ok(text.join("\n").includes("can't migrate its database back"));
  });

  it("answers the upgrade check for the versions a cluster could be on", () => {
    const answer = (version: string, image: string) => {
      const script = ((buildRequireUpgradePathCommand(version) as any).command as string[]).join("\n");
      // kubectl stood in for by a function that prints the image, so
      // nothing outside this process is asked
      const result = spawnSync("sh", ["-c", `kubectl() { printf %s "$IMAGE"; }\n${script}`], {
        env: { PATH: process.env["PATH"] ?? "", IMAGE: image },
        encoding: "utf8",
      });
      return result.status;
    };
    const image = (tag: string) => `ghcr.io/goauthentik/server:${tag}`;

    assert.equal(answer("2026.11.1", ""), 0);
    assert.equal(answer("2026.11.1", image("2026.5.10")), 1);
    assert.equal(answer("2026.11.1", image("2026.8.7")), 0);
    assert.equal(answer("2026.11.1", image("2026.11.0")), 0);
    assert.equal(answer("2026.11.1", image("2027.2.0")), 1);
    assert.equal(answer("2026.8.7", image("2026.5.10")), 0);
    assert.equal(answer("2026.8.7", image("2026.2.7")), 1);
    assert.equal(answer("2026.8.7", image("2026.11.1")), 1);
    // An image that doesn't say its version is somebody's choice
    assert.equal(answer("2026.11.1", "registry.example.test:5000/server@sha256:0123"), 0);
  });

  it("has its database and bucket before the chart that reads them", () => {
    const names = buildPackageCommands(AUTHENTIK).map((command) => command.name);
    const chart = names.findIndex((name) => name.startsWith("helm-install-authentik"));
    for (const manifest of ["authentik-database", "authentik-storage", "authentik-config"]) {
      const at = names.findIndex((name) => name.includes(manifest));
      assert.ok(at >= 0 && at < chart, manifest);
    }
  });

  it("is given Community Cloud's name and look once it's running", () => {
    const names = buildPackageCommands(AUTHENTIK).map((command) => command.name);
    assert.ok(names.indexOf("authentik-branding") > names.findIndex((name) => name.startsWith("helm-install-authentik")));

    // Waiting for the sign in flow reads nothing, or it would take the
    // blueprint off the command's standard input before it's applied
    const command = (buildApplyBrandingCommand() as any).command.join("\n");
    assert.match(command, /default-authentication-flow.*< \/dev\/null/s);
  });

  it("sets only the branding the configuration names", () => {
    const brand = (config: any) =>
      parse(renderInstallerFile(config, "embed://apps/authentik/Authentik.blueprint.yaml"), { logLevel: "silent" })
        .entries;

    const [plain, flow] = brand(configFrom({}));
    assert.deepEqual(plain.identifiers, { domain: "authentik-default" });
    assert.deepEqual(Object.keys(plain.attrs), ["branding_title", "branding_custom_css"]);
    assert.equal(plain.attrs.branding_title, "Community Cloud");
    assert.equal(flow.attrs.title, "Welcome to Community Cloud!");

    // The stylesheet carries both themes, and fetches nothing from
    // anywhere else
    const css: string = plain.attrs.branding_custom_css;
    assert.match(css, /html\[data-theme="dark"\]/);
    assert.doesNotMatch(css, /@import/);
    assert.doesNotMatch(css, /https?:\/\/(?!www\.w3\.org)/);

    // Its typefaces are files Authentik's own server hands out: each
    // one the stylesheet names is in the ConfigMap, which is mounted
    // where the stylesheet looks
    const config = configFrom({});
    const fonts = parse(renderInstallerFile(config, "embed://apps/authentik/Authentik.config.yaml"));
    const values = parse(renderInstallerFile(config, "embed://apps/authentik/Authentik.values.yaml"));
    const mount = values.server.volumeMounts.find((each: any) => each.name === "fonts");
    const volume = values.server.volumes.find((each: any) => each.name === "fonts");
    assert.equal(volume.configMap.name, fonts.metadata.name);
    assert.ok(mount.mountPath.startsWith("/web/dist/"));

    const named_files = [...css.matchAll(/url\("(\/static\/dist\/[^"]+)"\)/g)].map((match) => match[1]!);
    assert.equal(named_files.length, 3);
    for (const file of named_files) {
      const at = file.replace("/static/dist/", "/web/dist/");
      assert.ok(at.startsWith(`${mount.mountPath}/`), file);

      // And it's a font: WOFF2 files open with "wOF2"
      const bytes = Buffer.from(fonts.binaryData[at.slice(mount.mountPath.length + 1)], "base64");
      assert.equal(bytes.subarray(0, 4).toString("latin1"), "wOF2", file);
    }

    // Their licence asks to travel with them
    assert.match(fonts.data["OFL.txt"], /SIL OPEN FONT LICENSE Version 1\.1/);
    assert.match(fonts.data["OFL.txt"], /Space Grotesk Project Authors/);
    assert.match(fonts.data["OFL.txt"], /IBM Corp/);

    const [named, named_flow] = brand(
      configFrom({
        values: {
          branding: { title: "Example Cloud", logo: "https://example.test/logo.svg", background: "https://example.test/b.jpg" },
        },
      }),
    );
    assert.equal(named.attrs.branding_title, "Example Cloud");
    assert.equal(named.attrs.branding_logo, "https://example.test/logo.svg");
    assert.equal(named.attrs.branding_default_flow_background, "https://example.test/b.jpg");
    assert.ok(!("branding_favicon" in named.attrs));
    assert.equal(named_flow.attrs.title, "Welcome to Example Cloud!");
  });

  it("gives every application an icon and a group on the dashboard", async () => {
    const config = await loadFixtureConfig();
    const blueprints = [
      "apps/documenso/Documenso.blueprint.yaml",
      "apps/forgejo/Forgejo.blueprint.yaml",
      "apps/headlamp/Headlamp.blueprint.yaml",
      "apps/meteorologist/Meteorologist.blueprint.yaml",
      "apps/methods/Methods.blueprint.yaml",
      "apps/swetrix/Swetrix.blueprint.yaml",
      "apps/projectsend/ProjectSend.blueprint.yaml",
      "monitoring/Monitoring.blueprint.yaml",
    ];

    for (const path of blueprints) {
      // The blueprint's own tags (!Find, !KeyOf) aren't YAML's, and
      // nothing here reads what they stand for
      const rendered = renderInstallerFile(config, `embed://${path}`, {}).replace(/: ![A-Za-z]+ .*$/gm, ": null");
      const application = parse(rendered, { logLevel: "silent" }).entries.find(
        (entry: any) => entry.model === "authentik_core.application",
      );

      // Served by the application itself, from the address it opens at
      const opens = new URL(application.attrs.meta_launch_url);
      assert.equal(new URL(application.attrs.meta_icon).host, opens.host, path);
      assert.match(application.attrs.group, /^(Office|Cluster)$/, path);
    }
  });

  it("looks for the username setting where either Authentik keeps it, the newer first", () => {
    const commands = buildPackageCommands(AUTHENTIK);
    for (const name of ["authentik-fixed-usernames", "verify-authentik-fixed-usernames"]) {
      const text = ((commands.find((command) => command.name === name) as any).command as string[]).join("\n");
      const newer = text.indexOf("from authentik.admin.models import SystemSettings");
      const older = text.indexOf("from authentik.tenants.models import Tenant");
      assert.ok(newer >= 0 && older > newer, name);
    }
  });

  it("keeps people from renaming themselves, once it's installed, and checks they still can't", () => {
    const commands = buildPackageCommands(AUTHENTIK);
    const names = commands.map((command) => command.name);
    const chart = names.findIndex((name) => name.startsWith("helm-install-authentik"));
    const fix = commands.find((command) => command.name === "authentik-fixed-usernames") as any;
    const verify = commands.find((command) => command.name === "verify-authentik-fixed-usernames") as any;

    assert.ok(names.indexOf("authentik-fixed-usernames") > chart);
    assert.match(fix.command.join("\n"), /default_user_change_username=True\)\.update\(default_user_change_username=False\)/);
    assert.match(verify.command.join("\n"), /default_user_change_username=True\)\.exists\(\)/);
    assert.match(verify.command.join("\n"), /rename themselves into a role binding/);
    // An Authentik the setting can't be read from isn't passed
    assert.match(verify.command.join("\n"), /Couldn't read whether Authentik lets people change/);

    // Nobody else's package touches Authentik's settings
    const other = buildPackageCommands(getPackage("forgejo")!).map((command) => command.name);
    assert.ok(!other.includes("authentik-fixed-usernames"));
  });

  it("brings Postgres and SeaweedFS with it", () => {
    const order = resolveInstallOrder(configFrom({ packages: { authentik: true } })).map((each) => each.name);
    for (const dependency of ["cloudnative-pg", "seaweedfs"]) {
      assert.ok(order.indexOf(dependency) < order.indexOf("authentik"), dependency);
    }
  });

  it("lets browsers fetch its icons by URL, since Authentik doesn't sign them", async () => {
    const config = configFrom({ values: { domain: { storage: "s3.example.test" } } });
    const bucket = parseAllDocuments(renderInstallerFile(config, "embed://apps/authentik/Authentik.storage.yaml"))
      .map((document) => document.toJS())
      .find((document) => document?.kind === "Bucket");
    assert.equal(bucket.spec.anonymousRead, true);

    // Read by name only: nobody without keys lists what's there
    assert.ok(!bucket.spec.access.some((grant: any) => grant.user === "anonymous"));
  });

    it("needs its secret key from the configuration, so it's never replaced", () => {
    assert.ok(AUTHENTIK.values?.includes("authentik.secretKey"));
  });
});

// Authentik 2026 starts a provider made by a blueprint with no grant
// types at all, and then turns every sign in away as "Invalid
// grant_type", so each blueprint has to name the ones its client uses
describe("every package's Authentik client", () => {
  for (const definition of packageCatalogue.filter((each) => each.authentik?.blueprint)) {
    it(`${definition.name} is allowed to sign in, and to refresh if it asks to`, async () => {
      const config = await loadFixtureConfig();
      const blueprint = parse(
        renderInstallerFile(config, definition.authentik!.blueprint, { templateNamespace: definition.namespace }).replace(
          /!(Context|Find|KeyOf)/g,
          "",
        ),
      );
      const provider = blueprint.entries.find((entry: any) => entry.model === "authentik_providers_oauth2.oauth2provider");
      const grants: string[] = provider.attrs.grant_types ?? [];
      assert.ok(grants.includes("authorization_code"), definition.name);
      const offline = JSON.stringify(provider.attrs.property_mappings).includes("scope-offline_access");
      assert.equal(grants.includes("refresh_token"), offline, definition.name);
    });
  }
});

// An account in Authentik is not, by itself, a way in to anything. A
// blueprint that binds nothing to its application leaves it open to
// everyone with an account, which on a cluster shared with customers
// is their accounts too.
describe("who Authentik lets in to each application", () => {
  /**
   * A blueprint as plain data, with its own tags taken off.
   *
   * @param text
   * @returns
   */
  function read(text: string): any[] {
    return parse(text.replace(/!(Context|Find|KeyOf) ?/g, ""), { logLevel: "silent" }).entries;
  }

  /**
   * Every blueprint the catalogue applies, with the package it's for:
   * the applications' own, and the ones built for gates.
   *
   * @returns
   */
  async function blueprints(): Promise<{ name: string; entries: any[]; admins: string }[]> {
    const config = await loadFixtureConfig();
    const admins = String((buildTemplateValues(config) as any).Values.clusterAdminGroup);
    const found: { name: string; entries: any[]; admins: string }[] = [];

    for (const definition of packageCatalogue) {
      if (definition.authentik?.blueprint) {
        const text = renderInstallerFile(config, definition.authentik.blueprint, {
          templateNamespace: definition.namespace,
        });
        found.push({ name: definition.name, entries: read(text), admins });
      }
      if (definition.gate) {
        found.push({ name: `${definition.name}'s gate`, entries: read(buildGateBlueprint(definition.gate)(config, {})), admins });
      }
    }
    return found;
  }

  it("binds a rule to every application, so none is open to everyone with an account", async () => {
    const all = await blueprints();
    assert.ok(all.length >= 8, "the applications' blueprints and a gate's");

    for (const { name, entries } of all) {
      const application = entries.find((entry) => entry.model === "authentik_core.application");
      const binding = entries.find((entry) => entry.model === "authentik_policies.policybinding");
      const policy = entries.find(
        (entry) => entry.model === "authentik_policies_expression.expressionpolicy" && entry.state !== "absent",
      );

      assert.ok(application.id, name);
      assert.equal(binding?.identifiers.target, application.id, name);
      assert.equal(binding?.identifiers.policy, policy?.id, name);
      // Any one binding passing is what lets a cluster's owner widen
      // an application without the blueprint undoing it
      assert.equal(application.attrs.policy_engine_mode, "any", name);
    }
  });

  it("lets in an application's own group and the cluster's administrators, and nobody else", async () => {
    for (const { name, entries, admins } of await blueprints()) {
      const slug: string = entries.find((entry) => entry.model === "authentik_core.application").identifiers.slug;
      if (slug === METEOROLOGIST_CLIENT_ID) continue;

      const group = entries.find((entry) => entry.model === "authentik_core.group");
      const policy = entries.find(
        (entry) => entry.model === "authentik_policies_expression.expressionpolicy" && entry.state !== "absent",
      );

      assert.equal(group?.identifiers.name, applicationGroup(slug), name);
      // Made, and then left alone: "present" would be applied again
      // on every install
      assert.equal(group.state, "created", name);
      assert.equal(group.attrs, undefined, name);
      assert.equal(
        policy.attrs.expression.trim(),
        `return request.user.groups.filter(name__in=["${applicationGroup(slug)}", "${admins}"]).exists()`,
        name,
      );
    }
  });

  it("opens Meteorologist to a namespace's people, since what they see there is RBAC's to say", async () => {
    const meteorologist = (await blueprints()).find((each) => each.name === "meteorologist")!;
    const policy = meteorologist.entries.find((entry) => entry.model === "authentik_policies_expression.expressionpolicy");

    assert.equal(
      policy.attrs.expression.trim(),
      `return request.user.groups.filter(name__startswith="${CLUSTER_GROUP_PREFIX}").exists()`,
    );
    assert.ok(!meteorologist.entries.some((entry) => entry.model === "authentik_core.group"));
  });

  it("takes away Grafana's old rule, which let in anyone with a namespace", async () => {
    const grafana = (await blueprints()).find((each) => each.name === "monitoring")!;
    const old = grafana.entries.find((entry) => entry.state === "absent");

    assert.equal(old?.model, "authentik_policies_expression.expressionpolicy");
    assert.equal(old.identifiers.name, "Grafana - in a k8s- group");
  });
});
