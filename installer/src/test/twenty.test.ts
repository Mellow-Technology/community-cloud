/**
 * @file
 * Twenty's keys.
 *
 * Twenty signs sessions with APP_SECRET and encrypts stored credentials
 * with ENCRYPTION_KEY, falling back to APP_SECRET when that's missing.
 * A server and worker given different keys can't read each other's
 * writes, and one given no key falls back to the default in Twenty's
 * own image, which is public. So both get both, from the same Secrets.
 *
 * And the address anyone can register an OAuth client at, which is
 * closed at the Gateway unless the configuration asks for it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAllDocuments } from "yaml";

import { getPackage } from "../cli/commands/packages.ts";
import { renderInstallerFile } from "../util/template.ts";
import { buildTwentyValues, checkTwentyConfig, getTwentyOauthRegistration } from "../util/twenty.ts";
import { configFrom } from "./helpers.ts";

const TWENTY = getPackage("twenty")!;

/**
 * Each Twenty Deployment's environment, by name.
 *
 * @returns
 */
function environments(): Map<string, Map<string, any>> {
  const config = configFrom({ values: { domain: { main: "example.test", crm: "crm.example.test" } } });
  const deployments = parseAllDocuments(renderInstallerFile(config, "embed://apps/twenty/Twenty.yaml"))
    .map((document) => document.toJS())
    .filter((document) => document?.kind === "Deployment");

  return new Map(
    deployments.map((deployment: any) => [
      deployment.metadata.name,
      new Map(deployment.spec.template.spec.containers[0].env.map((each: any) => [each.name, each.valueFrom ?? each.value])),
    ]),
  );
}

describe("Twenty's keys", () => {
  const deployments = environments();

  it("are the same for the server and the worker", () => {
    const [server, worker] = [deployments.get("twenty-crm")!, deployments.get("twenty-crm-worker")!];
    for (const key of ["APP_SECRET", "ENCRYPTION_KEY", "FALLBACK_ENCRYPTION_KEY"]) {
      assert.ok(server.get(key) !== undefined, `the server has no ${key}`);
      assert.deepEqual(worker.get(key), server.get(key), key);
    }
  });

  it("keep signing and encrypting apart, so a new session key loses nothing", () => {
    const server = deployments.get("twenty-crm")!;
    assert.notEqual(server.get("APP_SECRET").secretKeyRef.name, server.get("ENCRYPTION_KEY").secretKeyRef.name);
  });

  it("are both made by the installer, and the fallback only ever by hand", () => {
    const made = TWENTY.secrets!.map((secret) => secret.name);
    assert.deepEqual(made.sort(), ["twenty-crm-app-secret", "twenty-crm-encryption-key"]);
    assert.equal(deployments.get("twenty-crm")!.get("FALLBACK_ENCRYPTION_KEY").secretKeyRef.optional, true);
  });
});

describe("Twenty's open client registration", () => {
  /**
   * The rules of Twenty's HTTPS route, for a configuration's "twenty".
   *
   * @param twenty
   * @returns
   */
  function rules(twenty?: Record<string, unknown>): any[] {
    const config = configFrom({ values: { domain: { main: "example.test", crm: "crm.example.test" }, twenty } });
    return parseAllDocuments(renderInstallerFile(config, "embed://apps/twenty/Twenty.network.yaml"))
      .map((document) => document.toJS())
      .find((document) => document?.kind === "HTTPRoute" && document.metadata.name === "twenty-crm").spec.rules;
  }

  it("is closed unless the configuration asks for it", () => {
    assert.equal(getTwentyOauthRegistration({}), false);
    assert.equal(getTwentyOauthRegistration({ values: { twenty: { oauthRegistration: true } } }), true);
    assert.equal(buildTwentyValues({})["registrationClosed"], true);
    assert.equal(buildTwentyValues({ values: { twenty: { oauthRegistration: true } } })["registrationClosed"], false);
  });

  it("is refused as anything but true or false", () => {
    // "false" in quotes would be taken for yes by anything testing it
    assert.throws(() => getTwentyOauthRegistration({ values: { twenty: { oauthRegistration: "false" } } }), /true or false/);
    assert.equal(checkTwentyConfig({ values: { twenty: { oauthRegistration: "no" } } }).length, 1);
    assert.deepEqual(checkTwentyConfig({}), []);
  });

  it("is closed before the rule that sends everything to Twenty", () => {
    const [closed, everything] = rules();
    assert.equal(rules().length, 2);
    assert.equal(closed.matches[0].path.type, "RegularExpression");
    assert.equal(closed.filters[0].urlRewrite.path.replaceFullPath, "/oauth/registration-is-closed");
    assert.deepEqual(everything.matches[0].path, { type: "PathPrefix", value: "/" });
  });

  it("is closed however the address is spelt, and nothing else is", () => {
    // The Gateway matches the whole path. Twenty's router takes any
    // capitals and a slash on the end, which were both tried against
    // it: each reached the handler.
    const pattern = rules()[0].matches[0].path.value as string;
    assert.ok(pattern.startsWith("(?i)"));
    const whole = new RegExp(`^${pattern.slice("(?i)".length)}$`, "i");

    for (const path of ["/oauth/register", "/oauth/register/", "/OAuth/Register", "/oauth//register", "//oauth/register//"]) {
      assert.ok(whole.test(path), `${path} isn't closed`);
    }
    for (const path of ["/oauth/token", "/oauth/authorize", "/oauth/registered", "/x/oauth/register", "/", "/oauth/registration-is-closed"]) {
      assert.ok(!whole.test(path), `${path} is closed`);
    }
  });

  it("is left open when asked for", () => {
    const open = rules({ oauthRegistration: true });
    assert.equal(open.length, 1);
    assert.deepEqual(open[0].matches[0].path, { type: "PathPrefix", value: "/" });
  });
});
