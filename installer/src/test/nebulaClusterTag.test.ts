/**
 * @file
 * The cluster's Nebula tag: the allow lists it carries, keeping the
 * tag's other settings, and giving every node the tag without
 * resetting anything else about its host.
 *
 * Nothing here calls Defined Networking; the steps' bodies, skips and
 * readings of a response are tested directly.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { WebCommandSpec } from "../cli/commands/Command.ts";
import { buildTaggedHost, findLanRanges, getPreferredRanges, NebulaCommands, withPreferredRanges } from "../cli/commands/Nebula.ts";
import {
  DEFAULT_CLUSTER_TAG,
  getClusterTag,
  getClusterTagFirewall,
  getClusterTagOverrides,
  hasOverrides,
  mergeOverrides,
  NebulaNetworkCommands,
  openToEveryone,
  sameRules,
} from "../cli/commands/NebulaNetwork.ts";
import { configFrom } from "./helpers.ts";

const MESH = { network: "home", apiKey: "k", roles: [{ name: "Cluster Access" }] };
const CONFIG = configFrom({ k3s: { token: "t" }, network: { nebula: MESH } });

const networkStep = (config: any, name: string) =>
  NebulaNetworkCommands(config).find((command) => command.name === name) as WebCommandSpec;
const nodeStep = (name: string) => NebulaCommands.find((command) => command.name === name) as WebCommandSpec;
const call = (value: any, ...args: any[]) => (typeof value === "function" ? value(...args) : value);

describe("the cluster's tag", () => {
  it("is community-cloud:cluster unless the configuration names another", () => {
    assert.equal(getClusterTag(CONFIG), DEFAULT_CLUSTER_TAG);
    assert.equal(DEFAULT_CLUSTER_TAG, "community-cloud:cluster");
    const named = configFrom({ network: { nebula: { ...MESH, clusterTag: "cluster:prime" } } });
    assert.equal(getClusterTag(named), "cluster:prime");
  });

  it("has to be a tag Defined Networking takes", () => {
    for (const bad of ["no-colon", "a:b:c", ":value", "key:", "a-key-longer-than-twenty:v", ` key:v`, `k:${"v".repeat(51)}`]) {
      const config = configFrom({ network: { nebula: { ...MESH, clusterTag: bad } } });
      assert.throws(() => getClusterTag(config), /key:value/, bad);
    }
  });

  it("keeps Nebula off Cilium's interfaces and the pod and Service ranges", () => {
    const [local, remote] = getClusterTagOverrides(CONFIG);
    assert.deepEqual(local, {
      key: "lighthouse.local_allow_list",
      value: {
        interfaces: { "cilium_.*": false, "lxc.*": false, "docker.*": false, "br-.*": false, "veth.*": false },
        "0.0.0.0/0": true,
        "10.42.0.0/16": false,
        "10.43.0.0/16": false,
      },
    });
    assert.deepEqual(remote, {
      key: "lighthouse.remote_allow_list",
      value: { "0.0.0.0/0": true, "10.42.0.0/16": false, "10.43.0.0/16": false },
    });
  });

  it("follows a pod range the configuration changes", () => {
    const config = configFrom({ k3s: { clusterCidr: "10.88.0.0/16" }, network: { nebula: MESH } });
    const [local, remote] = getClusterTagOverrides(config) as any[];
    assert.equal(local.value["10.88.0.0/16"], false);
    assert.equal(remote.value["10.88.0.0/16"], false);
    assert.equal(remote.value["10.42.0.0/16"], undefined);
  });

  it("keeps the tag's other settings when it sets its own", () => {
    const wanted = getClusterTagOverrides(CONFIG);
    const existing = [
      { key: "tun.mtu", value: 1300 },
      { key: "lighthouse.remote_allow_list", value: { "0.0.0.0/0": true } },
    ];
    const merged = mergeOverrides(existing, wanted);
    assert.deepEqual(merged, [{ key: "tun.mtu", value: 1300 }, ...wanted]);
    assert.deepEqual(mergeOverrides(undefined, wanted), wanted);
  });

  it("knows when the tag already has them, in any key order", () => {
    const wanted = getClusterTagOverrides(CONFIG);
    assert.equal(hasOverrides([], wanted), false);
    assert.equal(hasOverrides([wanted[0]], wanted), false);
    const reordered = wanted.map(({ key, value }) => ({
      key,
      value: Object.fromEntries(Object.entries(value as object).reverse()),
    }));
    assert.equal(hasOverrides([{ key: "tun.mtu", value: 1300 }, ...reordered], wanted), true);
    const changed = [wanted[0], { key: "lighthouse.remote_allow_list", value: { "0.0.0.0/0": true } }];
    assert.equal(hasOverrides(changed, wanted), false);
  });
});

describe("keeping the tag on the network", () => {
  // What the roles step leaves behind for the tag's steps
  const ROLES = { nebulaRoleIDs: { "Cluster Access": "role-nodes", Admins: "role-admins" } };
  const ACCESS = configFrom({
    k3s: { token: "t" },
    network: {
      nebula: {
        ...MESH,
        clusterAccess: [
          { protocol: "TCP", allowedRole: "Admins", portRange: { from: 6443, to: 6443 }, description: "kubectl" },
          { protocol: "ICMP", allowedTags: ["site:office"] },
        ],
      },
    },
  });
  const NODES_RULE = {
    protocol: "ANY",
    description: "The cluster's nodes reach each other",
    allowedRoleID: null,
    allowedTags: ["community-cloud:cluster"],
    portRange: null,
  };

  it("runs after the roles, once for the cluster", () => {
    const names = NebulaNetworkCommands(CONFIG).map((command) => command.name);
    assert.ok(names.indexOf("verify-nebula-roles") < names.indexOf("find-nebula-cluster-tag"));
    assert.deepEqual(names.slice(-5), [
      "find-nebula-cluster-tag",
      "create-nebula-cluster-tag",
      "update-nebula-cluster-tag",
      "verify-nebula-cluster-tag",
      "verify-nebula-node-role",
    ]);
  });

  it("looks the tag up by its name, which has a colon in it", () => {
    const find = networkStep(CONFIG, "find-nebula-cluster-tag");
    assert.equal(call(find.url, CONFIG, {}), "https://api.defined.net/v1/tags/community-cloud%3Acluster");
    assert.deepEqual(find.expectStatus, [200, 404]);
  });

  it("lets the cluster's nodes reach each other, and nobody else, unless the configuration says", () => {
    assert.deepEqual(getClusterTagFirewall(CONFIG, ROLES), [NODES_RULE]);
  });

  it("lets other machines in by their role or tags, on what clusterAccess gives them", () => {
    assert.deepEqual(getClusterTagFirewall(ACCESS, ROLES), [
      NODES_RULE,
      {
        protocol: "TCP",
        description: "kubectl",
        allowedRoleID: "role-admins",
        allowedTags: null,
        portRange: { from: 6443, to: 6443 },
      },
      {
        protocol: "ICMP",
        description: "site:office may reach the cluster",
        allowedRoleID: null,
        allowedTags: ["site:office"],
        portRange: null,
      },
    ]);
  });

  it("won't write a rule that lets every machine on the network in", () => {
    const everyone = configFrom({ network: { nebula: { ...MESH, clusterAccess: [{ protocol: "TCP" }] } } });
    assert.throws(() => getClusterTagFirewall(everyone, ROLES), /every machine on the network/);
  });

  it("says when clusterAccess names a role the network doesn't have", () => {
    const unknown = configFrom({ network: { nebula: { ...MESH, clusterAccess: [{ protocol: "ANY", allowedRole: "Ghosts" }] } } });
    assert.throws(() => getClusterTagFirewall(unknown, ROLES), /no such role/);
  });

  it("compares rules by what they let in, not their descriptions or order", () => {
    const wanted = getClusterTagFirewall(ACCESS, ROLES);
    const fromApi = [...wanted].reverse().map((rule) => ({ ...rule, description: "edited", allowedTags: rule.allowedTags ?? null }));
    assert.equal(sameRules(fromApi, wanted), true);
    assert.equal(sameRules(fromApi.slice(1), wanted), false);
    assert.equal(sameRules([...fromApi, { protocol: "ANY", allowedRoleID: null, allowedTags: null, portRange: null }], wanted), false);
  });

  it("makes the tag with its settings and rules when there isn't one", () => {
    const find = networkStep(CONFIG, "find-nebula-cluster-tag");
    const missing = { ...ROLES, ...call(find.saveToContext, { status: 404, parsed: { errors: [] } }, {}, CONFIG) };
    assert.equal(missing.nebulaClusterTagFound, false);

    const create = networkStep(CONFIG, "create-nebula-cluster-tag");
    const update = networkStep(CONFIG, "update-nebula-cluster-tag");
    assert.equal(create.skipWhen?.(CONFIG, missing, {}), false);
    assert.equal(update.skipWhen?.(CONFIG, missing, {}), true);
    const body = call(create.body, CONFIG, missing);
    assert.equal(body.name, "community-cloud:cluster");
    assert.deepEqual(body.configOverrides, getClusterTagOverrides(CONFIG));
    assert.deepEqual(body.firewallRules, [NODES_RULE]);
  });

  it("brings a tag up to date, keeping its other settings and replacing its rules", () => {
    const find = networkStep(ACCESS, "find-nebula-cluster-tag");
    const found = {
      ...ROLES,
      ...call(
        find.saveToContext,
        {
          status: 200,
          parsed: {
            data: {
              name: "community-cloud:cluster",
              configOverrides: [{ key: "tun.mtu", value: 1300 }],
              firewallRules: [{ protocol: "ANY", allowedRoleID: null, allowedTags: null, portRange: null }],
            },
          },
        },
        {},
        ACCESS,
      ),
    };
    const create = networkStep(ACCESS, "create-nebula-cluster-tag");
    const update = networkStep(ACCESS, "update-nebula-cluster-tag");
    assert.equal(create.skipWhen?.(ACCESS, found, {}), true);
    assert.equal(update.skipWhen?.(ACCESS, found, {}), false);
    assert.equal(update.method, "PATCH");
    assert.deepEqual(call(update.body, ACCESS, found), {
      configOverrides: [{ key: "tun.mtu", value: 1300 }, ...getClusterTagOverrides(ACCESS)],
      firewallRules: getClusterTagFirewall(ACCESS, ROLES),
    });
  });

  it("updates a tag whose settings are right but whose rules aren't", () => {
    const context = {
      ...ROLES,
      nebulaClusterTagFound: true,
      nebulaClusterTagOverrides: getClusterTagOverrides(CONFIG),
      nebulaClusterTagFirewall: [],
    };
    assert.equal(networkStep(CONFIG, "update-nebula-cluster-tag").skipWhen?.(CONFIG, context, {}), false);
  });

  it("leaves a tag that already has both alone", () => {
    const context = {
      ...ROLES,
      nebulaClusterTagFound: true,
      nebulaClusterTagOverrides: getClusterTagOverrides(CONFIG),
      nebulaClusterTagFirewall: [NODES_RULE],
    };
    assert.equal(networkStep(CONFIG, "update-nebula-cluster-tag").skipWhen?.(CONFIG, context, {}), true);
  });

  it("fails the check when the tag's settings or rules have been changed", () => {
    const verify = networkStep(CONFIG, "verify-nebula-cluster-tag");
    const good = { parsed: { data: { configOverrides: getClusterTagOverrides(CONFIG), firewallRules: [NODES_RULE] } } };
    assert.doesNotThrow(() => call(verify.saveToContext, good, ROLES, CONFIG));
    const edited = { parsed: { data: { ...good.parsed.data, configOverrides: [getClusterTagOverrides(CONFIG)[0]] } } };
    assert.throws(() => call(verify.saveToContext, edited, ROLES, CONFIG), /allow lists/);
    const opened = {
      parsed: {
        data: {
          ...good.parsed.data,
          firewallRules: [NODES_RULE, { protocol: "ANY", allowedRoleID: null, allowedTags: null, portRange: null }],
        },
      },
    };
    assert.throws(() => call(verify.saveToContext, opened, ROLES, CONFIG), /firewall rules/);
  });

  it("fails the nodes' role when it lets the whole network in, whatever the port", () => {
    const check = networkStep(CONFIG, "verify-nebula-node-role");
    assert.equal(call(check.url, CONFIG, ROLES), "https://api.defined.net/v1/roles/role-nodes");
    assert.equal(check.skipWhen?.(CONFIG, {}, {}), true, "nothing to check without the role's ID");

    const role = (firewallRules: any[]) => ({ parsed: { data: { name: "Cluster Access", firewallRules } } });
    assert.doesNotThrow(() => call(check.saveToContext, role([]), ROLES, CONFIG));
    assert.doesNotThrow(() =>
      call(check.saveToContext, role([{ protocol: "TCP", allowedRoleID: "role-admins", allowedTags: null, portRange: { from: 22, to: 22 } }]), ROLES, CONFIG),
    );
    assert.throws(
      () => call(check.saveToContext, role([{ protocol: "TCP", allowedRoleID: null, allowedTags: null, portRange: { from: 22, to: 22 } }]), ROLES, CONFIG),
      /lets every machine on the network in: TCP 22-22 from everyone/,
    );
    assert.equal(openToEveryone([{ protocol: "ANY", allowedRoleID: null, allowedTags: [] }]).length, 1);
    // Ping from anyone opens nothing, and is Defined Networking's default
    assert.doesNotThrow(() =>
      call(check.saveToContext, role([{ protocol: "ICMP", allowedRoleID: null, allowedTags: null, portRange: null }]), ROLES, CONFIG),
    );
  });
});

describe("giving each node the tag", () => {
  it("creates new hosts with it", () => {
    const create = nodeStep("create-nebula-host");
    const context = {
      node: { name: "two" },
      nebulaNetworkID: "network-1",
      nebulaRoleIDs: { "Cluster Access": "role-1" },
      nebulaNetworkCidrs: ["100.100.0.0/22"],
    };
    assert.deepEqual(call(create.body, CONFIG, context).tags, ["community-cloud:cluster"]);
  });

  it("adds it to a registered host, sending back everything else it has", () => {
    const host = {
      id: "host-1",
      name: "krishna",
      roleID: "role-1",
      staticAddresses: ["203.0.113.10:4242"],
      listenPort: 4242,
      tags: ["site:sea"],
      configOverrides: [{ key: "tun.mtu", value: 1300 }],
      ipAddresses: ["100.100.0.17"],
      isLighthouse: false,
    };
    assert.deepEqual(buildTaggedHost(host, "community-cloud:cluster"), {
      name: "krishna",
      roleID: "role-1",
      staticAddresses: ["203.0.113.10:4242"],
      listenPort: 4242,
      tags: ["site:sea", "community-cloud:cluster"],
      configOverrides: [{ key: "tun.mtu", value: 1300 }],
    });
  });

  it("fills in what a host has nothing of rather than leaving it out", () => {
    assert.deepEqual(buildTaggedHost({ name: "guandi", roleID: null, listenPort: 0 }, "community-cloud:cluster"), {
      name: "guandi",
      roleID: null,
      staticAddresses: [],
      listenPort: 0,
      tags: ["community-cloud:cluster"],
      configOverrides: [],
    });
  });

  it("leaves a host that has it alone", () => {
    const host = { name: "brahma", tags: ["community-cloud:cluster"] };
    assert.equal(buildTaggedHost(host, "community-cloud:cluster"), undefined);
    const tag = nodeStep("tag-nebula-host");
    assert.equal(tag.skipWhen?.(CONFIG, { nebulaHostID: "host-1", nebulaHost: host }, {}), true);
    assert.equal(tag.skipWhen?.(CONFIG, { nebulaHostID: "host-1" }, {}), true, "a host just made has the tag");
    assert.equal(
      tag.skipWhen?.(CONFIG, { nebulaHostID: "host-1", nebulaHost: { name: "x", tags: [] } }, {}),
      false,
    );
    assert.equal(call(tag.url, CONFIG, { nebulaHostID: "host-1" }), "https://api.defined.net/v3/hosts/host-1");
    assert.equal(tag.method, "PUT");
  });

  it("says so when a host has no room for another tag", () => {
    const tags = Array.from({ length: 15 }, (_, i) => `t:${i}`);
    assert.throws(() => buildTaggedHost({ name: "full", tags }, "community-cloud:cluster"), /15 tags/);
  });

  it("checks each node's host still has it", () => {
    const verify = nodeStep("verify-nebula-host-tag");
    assert.equal(verify.skipWhen?.(CONFIG, {}, {}), true);
    const tagged = { parsed: { data: { name: "krishna", tags: ["community-cloud:cluster"] } } };
    assert.doesNotThrow(() => call(verify.saveToContext, tagged, {}, CONFIG));
    const untagged = { parsed: { data: { name: "krishna", tags: [] } } };
    assert.throws(() => call(verify.saveToContext, untagged, {}, CONFIG), /doesn't have the tag/);
  });

  it("tags after the host is found or made, before dnclient is installed", () => {
    const names = NebulaCommands.map((command) => command.name);
    const at = (name: string) => names.indexOf(name);
    assert.ok(at("find-nebula-host") < at("tag-nebula-host"));
    assert.ok(at("create-nebula-host") < at("tag-nebula-host"));
    assert.ok(at("tag-nebula-host") < at("verify-nebula-host-tag"));
    assert.ok(at("verify-nebula-host-tag") < at("install-dnclient"));
  });
});

describe("nodes at the same site talking over their LAN", () => {
  // What `ip -o -4 addr show | awk '{ print $2, $4 }'` says on a node
  // like the ones in Bangkok
  const IP_ADDR = [
    "lo 127.0.0.1/8",
    "enp7s0 192.168.1.210/24",
    "wlp6s0 10.0.0.23/24",
    "defined1 100.100.0.4/20",
    "cilium_host 10.42.0.67/32",
    "docker0 172.17.0.1/16",
    "eno1 107.150.44.18/24",
  ].join("\n");
  const EXCLUDED = ["10.42.0.0/16", "10.43.0.0/16", "100.100.0.0/20"];

  it("finds the private networks on the node's network cards", () => {
    assert.deepEqual(findLanRanges(IP_ADDR, EXCLUDED), ["10.0.0.0/24", "192.168.1.0/24"]);
  });

  it("leaves out the cluster's own ranges, even on a network card", () => {
    assert.deepEqual(findLanRanges("eth0 10.42.7.9/24\neth1 10.43.1.1/24\neth2 192.168.5.20/23", EXCLUDED), [
      "192.168.4.0/23",
    ]);
  });

  it("leaves out public addresses, the mesh, Cilium and Docker", () => {
    assert.deepEqual(findLanRanges("eno1 107.150.44.18/24\ndefined1 100.100.0.17/20\ndocker0 172.17.0.1/16", EXCLUDED), []);
  });

  it("takes the node's own setting over what's found", () => {
    assert.deepEqual(getPreferredRanges({ nebulaLanRanges: ["192.168.1.0/24"] }), ["192.168.1.0/24"]);
    assert.deepEqual(
      getPreferredRanges({ node: { nebula: { preferredRanges: ["10.9.0.0/16"] } }, nebulaLanRanges: ["192.168.1.0/24"] }),
      ["10.9.0.0/16"],
    );
    assert.deepEqual(getPreferredRanges({ node: { nebula: { preferredRanges: [] } }, nebulaLanRanges: ["192.168.1.0/24"] }), []);
  });

  it("sets preferred_ranges and keeps the host's other settings", () => {
    const existing = [
      { key: "lighthouse.local_allow_list", value: { interfaces: { enp35s0: true } } },
      { key: "preferred_ranges", value: ["10.0.0.0/8"] },
    ];
    assert.deepEqual(withPreferredRanges(existing, ["192.168.1.0/24"]), [
      { key: "lighthouse.local_allow_list", value: { interfaces: { enp35s0: true } } },
      { key: "preferred_ranges", value: ["192.168.1.0/24"] },
    ]);
    assert.deepEqual(withPreferredRanges(existing, []), [existing[0]]);
  });

  it("only writes when the host's ranges differ", () => {
    const set = nodeStep("set-nebula-preferred-ranges");
    const context = (overrides: any[], lan: string[]) => ({ nebulaHostID: "host-1", nebulaHostOverrides: overrides, nebulaLanRanges: lan });
    assert.equal(set.skipWhen?.(CONFIG, context([], ["192.168.1.0/24"]), {}), false);
    assert.equal(set.skipWhen?.(CONFIG, context([{ key: "preferred_ranges", value: ["192.168.1.0/24"] }], ["192.168.1.0/24"]), {}), true);
    assert.equal(set.skipWhen?.(CONFIG, context([], []), {}), true, "nothing to prefer and nothing set");
    assert.equal(set.skipWhen?.(CONFIG, context([{ key: "preferred_ranges", value: ["10.0.0.0/8"] }], []), {}), false, "a stale range is taken off");
    assert.equal(set.skipWhen?.(CONFIG, { nebulaLanRanges: ["192.168.1.0/24"] }, {}), true, "no host to set it on");
    assert.equal(set.method, "PUT");
    assert.equal(call(set.url, CONFIG, { nebulaHostID: "host-1" }), "https://api.defined.net/v1/hosts/host-1/config-overrides");
    assert.deepEqual(call(set.body, CONFIG, context([{ key: "tun.mtu", value: 1300 }], ["192.168.1.0/24"])), {
      overrides: [{ key: "tun.mtu", value: 1300 }, { key: "preferred_ranges", value: ["192.168.1.0/24"] }],
    });
  });

  it("finds the LANs from the node's interfaces, without the mesh's range", () => {
    const find = NebulaCommands.find((command) => command.name === "find-nebula-lan-ranges") as any;
    const saved = find.saveToContext({ parsed: IP_ADDR }, { nebulaNetworkCidrs: ["100.100.0.0/20", "fdef:c0::/80"] }, CONFIG);
    assert.deepEqual(saved, { nebulaLanRanges: ["10.0.0.0/24", "192.168.1.0/24"] });
  });
});
