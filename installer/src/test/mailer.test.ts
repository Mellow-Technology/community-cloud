/**
 * @file
 * The cluster's mailer, as the installer puts it on a cluster.
 *
 * What it sends is tested in Rust, in operators/cirrus/src/mailer.
 * Here it's the seams again: that Cirrus is told where it is, with a
 * token it takes; that nobody else is let in; and that the credentials
 * are the mailer's and not Cirrus's. The names the two sides have to
 * agree on are read from the Rust.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";

import { getPackage } from "../cli/commands/packages.ts";
import { MAIL_SECRET, MailSecurity } from "../util/mail.ts";
import { renderInstallerFile } from "../util/template.ts";
import { loadFixtureConfig } from "./helpers.ts";

const MAILER = "embed://operators/cirrus/Mailer.yaml";
const OPERATOR = "embed://operators/cirrus/Cirrus.yaml";

const source = (file: string) =>
  readFileSync(new URL(`../../../operators/cirrus/src/mailer/${file}`, import.meta.url), "utf8");

/** Both manifests, with community-cloud given this mail server. */
async function render(mail?: Record<string, unknown>) {
  const config = await loadFixtureConfig();
  const { smtp } = config.getConfig();
  delete smtp.namespaces["community-cloud"];
  if (mail !== undefined) {
    smtp.namespaces["community-cloud"] = mail;
  }
  const read = (path: string) =>
    parseAllDocuments(renderInstallerFile(config, path, { templateNamespace: "community-cloud" })).map((document) => {
      assert.deepEqual(document.errors, [], path);
      return document.toJS();
    });
  const of = (documents: any[], kind: string) => documents.find((each) => each?.kind === kind);
  const mailer = read(MAILER);
  const deployment = of(mailer, "Deployment");
  const cirrus = of(read(OPERATOR), "Deployment");
  return {
    of: (kind: string) => of(mailer, kind),
    deployment,
    cirrus,
    env: environment(deployment),
    cirrusEnv: environment(cirrus),
  };
}

const environment = (deployment: any): Record<string, string> =>
  Object.fromEntries(deployment.spec.template.spec.containers[0].env.map((each: any) => [each.name, each.value]));

const LOGIN = { username: "cloud", password: "not-a-real-password" };

describe("the mailer", () => {
  it("is where Cirrus is told it is, and takes the token Cirrus is given", async () => {
    const { of, deployment, cirrus, cirrusEnv, env } = await render(LOGIN);
    const service = of("Service");
    const { name, namespace } = service.metadata;
    assert.equal(
      cirrusEnv["CIRRUS_MAILER_URL"],
      `http://${name}.${namespace}.svc.cluster.local:${service.spec.ports[0].port}`,
    );
    assert.deepEqual(service.spec.selector, deployment.spec.template.metadata.labels);

    const pod = cirrus.spec.template.spec;
    const volume = pod.volumes.find((each: any) => each.name === "mailer-token");
    const { audience, path } = volume.projected.sources[0].serviceAccountToken;
    assert.equal(audience, source("mod.rs").match(/AUDIENCE: &str = "([^"]+)"/)![1]);
    const mount = pod.containers[0].volumeMounts.find((each: any) => each.name === volume.name);
    assert.equal(`${mount.mountPath}/${path}`, source("client.rs").match(/TOKEN: &str = "([^"]+)"/)![1]);

    assert.equal(env["MAILER_CALLERS"], `community-cloud/${pod.serviceAccountName}`);
  });

  it("has the credentials to itself, and may only ask whose a token is", async () => {
    const { of, deployment, cirrus } = await render(LOGIN);
    const secrets = (each: any) =>
      each.spec.template.spec.volumes.map((volume: any) => volume.secret?.secretName).filter(Boolean);
    assert.deepEqual(secrets(deployment), [MAIL_SECRET]);
    assert.deepEqual(secrets(cirrus), []);
    assert.equal(getPackage("cirrus")!.mail, true);

    assert.deepEqual(of("ClusterRole").rules, [
      { apiGroups: ["authentication.k8s.io"], resources: ["tokenreviews"], verbs: ["create"] },
    ]);
    assert.equal(of("ClusterRoleBinding").subjects[0].name, deployment.spec.template.spec.serviceAccountName);
  });

  it("is asked by Cirrus alone, and reaches the mail server's port", async () => {
    const { of, cirrus } = await render({ ...LOGIN, security: "tls" });
    const { endpointSelector, ingress, egress } = of("CiliumNetworkPolicy").spec;
    assert.deepEqual(endpointSelector.matchLabels, { "app.kubernetes.io/name": "cirrus-mailer" });
    const from = ingress.flatMap((rule: any) => rule.fromEndpoints ?? []);
    assert.deepEqual(from, [{ matchLabels: cirrus.spec.template.metadata.labels }]);
    const anywhere = egress.find((rule: any) => rule.toEntities?.includes("all"));
    assert.deepEqual(anywhere.toPorts, [{ ports: [{ port: "587", protocol: "TCP" }] }]);
  });

  it("is told every kind of connection in words it knows", async () => {
    const known = [...source("settings.rs").matchAll(/"(smtp[^"]*)" => Some/g)].map(([, word]) => word);
    for (const security of Object.values(MailSecurity)) {
      const { env } = await render({ ...LOGIN, host: "smtp.example.test", security });
      assert.ok(known.includes(env["MAILER_SMTP_PROTOCOL"]!), security);
    }
  });

  it("has the cluster's name and logo on what it sends, and links only to its sign in", async () => {
    const { env } = await render(LOGIN);
    const { branding, domain } = (await loadFixtureConfig()).getConfig().values;
    assert.equal(env["MAILER_BRAND_TITLE"], branding.title);
    assert.equal(env["MAILER_BRAND_LOGO"], branding.logo);
    assert.equal(env["MAILER_LINKS_TO"], `https://${domain.auth}`);
    assert.equal(env["MAILER_FROM"], "no-reply@example.test");
  });

  it("isn't running, or asked, on a cluster that gave it no mail server", async () => {
    const { deployment, cirrusEnv, of } = await render();
    assert.equal(deployment.spec.replicas, 0);
    assert.ok(!("CIRRUS_MAILER_URL" in cirrusEnv));
    // Still a policy the API server takes
    const ports = of("CiliumNetworkPolicy").spec.egress.flatMap((rule: any) => rule.toPorts ?? []);
    assert.ok(ports.every(({ ports: [{ port }] }: any) => /^\d+$/.test(port)));
    assert.equal((await render(LOGIN)).deployment.spec.replicas, 1);
  });

  it("takes templates from a ConfigMap that needn't be there", async () => {
    const { deployment } = await render(LOGIN);
    const volume = deployment.spec.template.spec.volumes.find((each: any) => each.name === "templates");
    assert.deepEqual(volume.configMap, { name: "mailer-templates", optional: true });
  });

  it("is the same version as Cirrus", async () => {
    const { deployment, cirrus } = await render();
    const image = (each: any) => each.spec.template.spec.containers[0].image;
    assert.equal(image(deployment), image(cirrus));
  });
});
