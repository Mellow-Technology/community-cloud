/**
 * @file
 * Forgejo, and what its manifests have to agree on.
 *
 * Forgejo is set up in three places that never read each other: its
 * app.ini, written from a ConfigMap; a script that writes its
 * administrator and its sign in into its database; and the client in
 * Authentik's blueprint. A name that differs between any two of them
 * applies cleanly and then fails as someone signs in — Authentik
 * refusing the address it's sent back to, or Forgejo asking a client
 * that doesn't exist — so those names are checked here, with the
 * Secrets its pod reads and the volume it's given.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAllDocuments } from "yaml";

import { getPackage } from "../cli/commands/packages.ts";
import { MAIL_SECRET } from "../util/mail.ts";
import { renderInstallerFile } from "../util/template.ts";
import { loadFixtureConfig } from "./helpers.ts";

const FORGEJO = getPackage("forgejo")!;

/**
 * Every document in one of Forgejo's files, rendered as an install
 * would, for the fixture with anything in "overrides" laid over it.
 */
async function render(file: string, overrides: Record<string, unknown> = {}): Promise<any[]> {
  const config = await loadFixtureConfig(overrides);
  return parseAllDocuments(
    renderInstallerFile(config, `embed://apps/forgejo/${file}`, { templateNamespace: "cc-office" }),
  )
    .map((document) => {
      assert.deepEqual(document.errors, [], file);
      return document.toJS();
    })
    .filter((document) => document !== null);
}

async function pod(): Promise<any> {
  const documents = await render("Forgejo.yaml");
  return documents.find((document) => document.kind === "Deployment").spec.template.spec;
}

function envValue(container: any, name: string): string | undefined {
  return container.env.find((each: any) => each.name === name)?.value;
}

describe("Forgejo's sign in", () => {
  it("is called what the blueprint sends people back to", async () => {
    const provision = (await pod()).initContainers[0];
    const name = envValue(provision, "OIDC_NAME")!;

    const blueprint = renderInstallerFile(
      await loadFixtureConfig(),
      FORGEJO.authentik!.blueprint,
      { templateNamespace: "cc-office" },
    );
    assert.ok(blueprint.includes(`"https://git.example.test/user/oauth2/${name}/callback"`));
  });

  it("asks the Authentik application the package registers", async () => {
    const provision = (await pod()).initContainers[0];
    assert.equal(
      envValue(provision, "OIDC_DISCOVERY_URL"),
      `https://auth.example.test/application/o/${FORGEJO.authentik!.slug}/.well-known/openid-configuration`,
    );
  });

  it("is made with the client credentials the package makes", async () => {
    const provision = (await pod()).initContainers[0];
    const refs = provision.env
      .filter((each: any) => each.name.startsWith("OIDC_CLIENT_"))
      .map((each: any) => each.valueFrom.secretKeyRef.name);
    assert.deepEqual([...new Set(refs)], [FORGEJO.authentik!.secret]);
  });

  it("makes the cluster's admins Forgejo's, from the groups Authentik sends with the profile scope", async () => {
    const provision = (await pod()).initContainers[0];
    assert.equal(envValue(provision, "OIDC_ADMIN_GROUP"), "k8s-admins");

    const script = (await render("Forgejo.provision.yaml"))[0].data["provision.sh"];
    assert.match(script, /--group-claim-name groups/);
    assert.match(script, /--admin-group "\$OIDC_ADMIN_GROUP"/);

    const blueprint = renderInstallerFile(await loadFixtureConfig(), FORGEJO.authentik!.blueprint, {
      templateNamespace: "cc-office",
    });
    assert.ok(blueprint.includes("goauthentik.io/providers/oauth2/scope-profile"));
  });

  it("follows values.clusterAdminGroup", async () => {
    const base = await loadFixtureConfig();
    const config = await loadFixtureConfig({ values: { ...base.getConfig().values, clusterAdminGroup: "k8s-ops" } });
    const rendered = parseAllDocuments(
      renderInstallerFile(config, "embed://apps/forgejo/Forgejo.yaml", { templateNamespace: "cc-office" }),
    ).map((document) => document.toJS());
    const deployment = rendered.find((document: any) => document?.kind === "Deployment");
    assert.equal(envValue(deployment.spec.template.spec.initContainers[0], "OIDC_ADMIN_GROUP"), "k8s-ops");
  });

  it("gives its own administrator an address no one signs in to Authentik with", async () => {
    const base = await loadFixtureConfig();
    const provision = (await pod()).initContainers[0];
    const address = envValue(provision, "ADMIN_EMAIL");
    assert.equal(address, "forgejo-admin@git.example.test");
    assert.notEqual(address, base.getConfig().values.adminEmail);
  });
});

describe("Forgejo's pod", () => {
  it("only reads Secrets the package makes, the bucket's keys, and optional mail", async () => {
    const spec = await pod();
    const made = new Set(FORGEJO.secrets!.map((secret) => secret.name));

    const references = [...spec.initContainers, ...spec.containers].flatMap((container: any) =>
      container.env
        .filter((each: any) => each.valueFrom?.secretKeyRef !== undefined)
        .map((each: any) => each.valueFrom.secretKeyRef),
    );
    const mounted = spec.volumes
      .filter((volume: any) => volume.secret !== undefined)
      .map((volume: any) => ({ name: volume.secret.secretName }));

    for (const ref of [...references, ...mounted]) {
      if (ref.name === MAIL_SECRET) {
        assert.equal(ref.optional, true);
        continue;
      }
      assert.ok(made.has(ref.name) || ref.name === "forgejo-s3", ref.name);
    }
  });

  it("gives the administrator's password and the client's secret only to the first container", async () => {
    const forgejo = (await pod()).containers[0];
    const names = forgejo.env.map((each: any) => each.name);
    assert.ok(!names.includes("ADMIN_PASSWORD"));
    assert.ok(!names.includes("OIDC_CLIENT_SECRET"));
    assert.ok(names.includes("FORGEJO__database__PASSWD"));
  });

  it("keeps its repositories on a volume sized by storage.allocations.forgejoGb", async () => {
    const claim = (await render("Forgejo.storage.yaml", { storage: { allocations: { forgejoGb: 75 } } }))
      .find((document) => document.kind === "PersistentVolumeClaim");
    assert.equal(claim.spec.resources.requests.storage, "75Gi");
    assert.equal(claim.spec.storageClassName, "cc-local-ssd-fast");

    const data = (await pod()).volumes.find((volume: any) => volume.name === "data");
    assert.equal(data.persistentVolumeClaim.claimName, claim.metadata.name);
  });
});

describe("Forgejo's configuration", () => {
  const data = async (overrides: Record<string, unknown> = {}) =>
    (await render("Forgejo.config.yaml", overrides))[0].data;

  it("is on values.domain.git, and nowhere else", async () => {
    const config = await data();
    assert.equal(config.FORGEJO__server__DOMAIN, "git.example.test");
    assert.equal(config.FORGEJO__server__ROOT_URL, "https://git.example.test/");
    assert.equal(config.FORGEJO__server__OFFLINE_MODE, "true");
  });

  it("tells Forgejo about the mail server in its own words", async () => {
    const config = await data();
    assert.equal(config.FORGEJO__mailer__ENABLED, "true");
    assert.equal(config.FORGEJO__mailer__PROTOCOL, "smtp+starttls");
    assert.equal(config.FORGEJO__mailer__SMTP_PORT, "587");
  });

  it("turns mail off by saying so, since a setting left out stays as it was", async () => {
    const config = await data({ smtp: null });
    assert.equal(config.FORGEJO__mailer__ENABLED, "false");
    assert.equal(config.FORGEJO__mailer__SMTP_ADDR, undefined);
  });

  it("puts what isn't a repository in its bucket", async () => {
    const config = await data();
    const bucket = (await render("Forgejo.storage.yaml")).find((document) => document.kind === "Bucket");
    assert.equal(config.FORGEJO__storage__STORAGE_TYPE, "minio");
    assert.equal(config.FORGEJO__storage__MINIO_BUCKET, bucket.metadata.name);
    assert.equal(config.FORGEJO__storage__MINIO_ENDPOINT, "seaweed-s3.seaweedfs.svc:8333");
  });
});
