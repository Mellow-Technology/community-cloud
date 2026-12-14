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
import { parse, parseAllDocuments } from "yaml";

import { buildPackageCommands } from "../cli/commands/Helm.ts";
import { getPackage, packageCatalogue, resolveInstallOrder } from "../cli/commands/packages.ts";
import { AUTHENTIK_NAMESPACE, buildApplyBrandingCommand } from "../cli/commands/Authentik.ts";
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

  it("has its database and bucket before the chart that reads them", () => {
    const names = buildPackageCommands(AUTHENTIK).map((command) => command.name);
    const chart = names.findIndex((name) => name.startsWith("helm-install-authentik"));
    for (const manifest of ["authentik-database", "authentik-storage"]) {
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

    // The stylesheet carries both themes. Its typefaces are imported,
    // before any rule or the import doesn't count, and they're the only
    // thing it fetches from anywhere else
    const css: string = plain.attrs.branding_custom_css;
    assert.match(css, /html\[data-theme="dark"\]/);
    assert.match(css.replace(/\/\*.*?\*\//gs, "").trim(), /^@import url\("https:\/\/fonts\.googleapis\.com\//);
    for (const family of ["Space\\+Grotesk", "IBM\\+Plex\\+Sans", "IBM\\+Plex\\+Mono"]) {
      assert.match(css, new RegExp(family));
    }
    assert.deepEqual(
      [...new Set([...css.matchAll(/https?:\/\/([^/"')]+)/g)].map((match) => match[1]))].filter(
        (host) => host !== "www.w3.org",
      ),
      ["fonts.googleapis.com"],
    );

    // Authentik writes "&" into the page as an escape CSS can't read,
    // so no address in the stylesheet may have one
    assert.doesNotMatch(css, /@import[^;]*&/);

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
