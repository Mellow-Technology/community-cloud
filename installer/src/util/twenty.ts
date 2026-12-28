/**
 * @file
 * Whether Twenty takes OAuth clients from anyone.
 *
 * Twenty answers POST /oauth/register without a sign in: dynamic client
 * registration, which is how an MCP client introduces itself to a
 * server it has never met. It's also a row in Twenty's database for
 * whoever finds the hostname, and the first half of asking one of its
 * users to approve an application they didn't go looking for. Twenty
 * has no setting for it, so the address is closed at the Gateway (see
 * k8s/apps/twenty/Twenty.network.yaml) unless the configuration says
 * "values.twenty.oauthRegistration" is wanted.
 *
 * Closed, connecting an MCP client to Twenty by its address alone
 * stops working. API keys, and applications installed from Twenty's
 * own pages, don't use the address and carry on.
 *
 * The manifests can only ask whether a value is set, so the choice
 * reaches them the way round they test it: "twenty.registrationClosed".
 */

/**
 * Whether the configuration asks for Twenty's open client registration,
 * which is closed unless it says true.
 *
 * @param rawConfig
 * @returns
 */
export function getTwentyOauthRegistration(rawConfig: any): boolean {
  const wanted = rawConfig?.values?.twenty?.oauthRegistration ?? rawConfig?.twenty?.oauthRegistration;

  if (wanted === undefined || wanted === null) {
    return false;
  }

  if (typeof wanted !== "boolean") {
    throw new Error(`"values.twenty.oauthRegistration" is ${JSON.stringify(wanted)}, and has to be true or false.`);
  }

  return wanted;
}

/**
 * The template values Twenty's manifests read: what the configuration
 * says under "twenty", with the choice as something an "if" can test.
 *
 * @param rawConfig
 * @returns
 */
export function buildTwentyValues(rawConfig: any): Record<string, any> {
  const configured = rawConfig?.values?.twenty ?? rawConfig?.twenty ?? {};
  const oauthRegistration = getTwentyOauthRegistration(rawConfig);

  return { ...configured, oauthRegistration, registrationClosed: !oauthRegistration };
}

/**
 * What's wrong with what the configuration says about Twenty.
 *
 * @param rawConfig
 * @returns
 */
export function checkTwentyConfig(rawConfig: any): string[] {
  try {
    getTwentyOauthRegistration(rawConfig);
  } catch (error: any) {
    return [error.message];
  }

  return [];
}
