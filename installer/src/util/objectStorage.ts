/**
 * @file
 * The shape of the cluster's SeaweedFS: how many masters, how many
 * volume servers, how many copies of everything it keeps, and where.
 *
 * The default is the smallest cluster the operator makes, one of each
 * and one copy, which is where most clusters start. A cluster with the
 * nodes for it can ask for more under "storage.objectStorage", and the
 * manifest reads the answer back as template values.
 *
 * Copies are only worth having on different machines, so the volume
 * servers are kept one to a node, and asking for more copies than
 * there are volume servers is refused rather than left to SeaweedFS to
 * fail at the first write.
 *
 * Where (CC-61). SeaweedFS writes every copy of a chunk before it
 * answers, and asks its master leader for room for every chunk, so
 * copies or masters a continent apart make every write wait on that
 * distance. Naming a home site ("home", a region the nodes are in) puts
 * everything there:
 *
 * - the volume servers, as one group per kind of disk, told which
 *   data center and rack they're in (the home region, as both), so
 *   copies are kept on other servers at home;
 * - the masters, one to a node, so the leader is always at home;
 * - the filer and the S3 gateway, the filer preferring volumes there.
 *
 * Every site but home is somewhere for an off-site copy, which is
 * Community Cloud Pro's (CC-105), not something writes wait on.
 *
 * And what on (still CC-61). Volume servers are on SSD unless an "hdd"
 * tier is asked for too, which runs a second group on spinning disks.
 * SeaweedFS sorts its volumes by a disk type: the SSD group says it's
 * "ssd", and the HDD group keeps SeaweedFS's default ("hdd").
 *
 * Object storage is mostly cold, so with an HDD tier that's where a
 * bucket goes unless it says otherwise (CC-106): the filer writes to
 * SeaweedFS's default type, and the cluster's default replication is
 * the HDD tier's. A hot bucket asks for "ssd", with the SSD tier's
 * replication, in its placement (the operator's Bucket
 * spec.placement). Without an HDD tier everything is on SSD, and the
 * filer writes there. Moving data between the two as it cools is
 * Pro's.
 *
 * Without a home, a cluster keeps the layout it always had: one group
 * of volume servers wherever there are storage nodes. That's what an
 * existing cluster renders until someone chooses a home for it,
 * because moving its data is a step of its own, described in
 * k8s/storage/README.md.
 */

/**
 * The HDD tier, under "storage.objectStorage.hdd".
 *
 * - volumeServers: how many, each on a node of its own with spinning
 *   disks, at home
 * - copies: how many copies a bucket on it keeps, no more than
 *   volumeServers
 * - sizeGb: each server's claim, storage.allocations.objectStorageGb
 *   unless said
 */
export interface HddTier {
  volumeServers: number;
  copies: number;
  sizeGb?: number;
}

/**
 * What the configuration says, under "storage.objectStorage".
 *
 * - masters: how many masters. One, or an odd number for them to agree
 *   on a leader among.
 * - volumeServers: how many volume servers, each on a node of its own
 * - copies: how many copies of each object, one per volume server
 * - home: the region everything runs in, as the nodes' "region"
 * - hdd: a second tier of volume servers, on spinning disks
 */
export interface ObjectStorageShape {
  masters: number;
  volumeServers: number;
  copies: number;
  home?: string;
  hdd?: HddTier;
}

const DEFAULT_SHAPE = { masters: 1, volumeServers: 1, copies: 1 };

// SeaweedFS's replication setting is three digits: extra copies in
// other data centers, in other racks, and on other servers in the same
// rack. Every volume server here is in one data center and one rack,
// home's, so the copies beyond the first are all of the last kind.
const MAX_COPIES = 10;

// The storage classes each tier's claims are made in (k8s/storage/
// StorageClass). TopoLVM only places a claim where its class has room,
// so the class alone keeps each tier on the nodes with those disks.
export const SSD_STORAGE_CLASS = "cc-local-ssd-fast";
export const HDD_STORAGE_CLASS = "cc-local-hdd";

// The nodes' region and zone, as the nodeLabels bundle sets them
// (util/placement.ts)
const REGION_LABEL = "topology.kubernetes.io/region";

// Where TopoLVM runs, which the whole Seaweed resource is kept to
const STORAGE_ROLE = "storage-local";

/**
 * A whole number above zero, or the error that says which key isn't.
 *
 * @param key
 * @param value
 * @returns
 */
function count(key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`"storage.objectStorage.${key}" is ${JSON.stringify(value)}, and has to be a whole number above zero.`);
  }
  return value;
}

/**
 * The shape the configuration asks for, filled in from the defaults.
 *
 * Anything that isn't a sensible count is refused with the key named,
 * rather than being rendered into a manifest the operator would take.
 *
 * @param rawConfig
 * @returns
 */
export function getObjectStorageShape(rawConfig: any): ObjectStorageShape {
  const configured = rawConfig?.storage?.objectStorage ?? {};
  const shape: ObjectStorageShape = { ...DEFAULT_SHAPE };

  for (const key of ["masters", "volumeServers", "copies"] as const) {
    if (configured[key] !== undefined && configured[key] !== null) {
      shape[key] = count(key, configured[key]);
    }
  }

  // Two masters can't outvote each other, so a second is no help
  if (shape.masters % 2 === 0) {
    throw new Error(`"storage.objectStorage.masters" is ${shape.masters}. Masters elect a leader by majority, so it has to be odd: 1, 3 or 5.`);
  }

  if (shape.copies > shape.volumeServers || shape.copies > MAX_COPIES) {
    throw new Error(`"storage.objectStorage.copies" is ${shape.copies}, with ${shape.volumeServers} volume server(s). Each copy is on a volume server of its own, so there can't be more copies than servers.`);
  }

  if (configured.home !== undefined && configured.home !== null) {
    if (typeof configured.home !== "string" || configured.home.trim() === "") {
      throw new Error(`"storage.objectStorage.home" is ${JSON.stringify(configured.home)}, and has to be a region the nodes are in, such as "sea".`);
    }
    shape.home = configured.home.trim();
  }

  if (configured.hdd !== undefined && configured.hdd !== null) {
    const hdd = configured.hdd;
    if (typeof hdd !== "object" || Array.isArray(hdd)) {
      throw new Error(`"storage.objectStorage.hdd" has to be an object: { volumeServers, copies }.`);
    }
    const tier: HddTier = {
      volumeServers: count("hdd.volumeServers", hdd.volumeServers ?? 1),
      copies: count("hdd.copies", hdd.copies ?? 1),
    };
    if (hdd.sizeGb !== undefined) {
      tier.sizeGb = count("hdd.sizeGb", hdd.sizeGb);
    }
    if (tier.copies > tier.volumeServers || tier.copies > MAX_COPIES) {
      throw new Error(`"storage.objectStorage.hdd.copies" is ${tier.copies}, with ${tier.volumeServers} HDD volume server(s). Each copy is on a volume server of its own, so there can't be more copies than servers.`);
    }
    shape.hdd = tier;
  }

  return shape;
}

/**
 * SeaweedFS's replication setting for a number of copies.
 *
 * @param copies
 * @returns
 */
export function replicationFor(copies: number): string {
  return `00${copies - 1}`;
}

/**
 * The storage-local nodes, from the configuration.
 *
 * @param rawConfig
 * @returns
 */
function storageNodes(rawConfig: any): any[] {
  const nodes = Array.isArray(rawConfig?.nodes) ? rawConfig.nodes : [];
  return nodes.filter((node: any) => Array.isArray(node?.roles) && node.roles.includes(STORAGE_ROLE));
}

/**
 * The regions the storage-local nodes are in, each once, in order.
 * A node without a region is in none, as far as this goes.
 *
 * @param rawConfig
 * @returns
 */
export function getStorageRegions(rawConfig: any): string[] {
  const regions = storageNodes(rawConfig)
    .map((node: any) => (typeof node.region === "string" ? node.region.trim() : ""))
    .filter((region: string) => region !== "");
  return [...new Set(regions)];
}

/**
 * The home site, if the cluster has one: "home" as configured, or,
 * when an HDD tier is asked for on a cluster whose storage is all in
 * one region, that region. Undefined keeps the layout from before
 * there were homes.
 *
 * An HDD tier needs a home because it's a group of its own, and
 * groups are what a home is made of. Several regions with no home
 * would leave it guessing which one, so that's refused.
 *
 * @param rawConfig
 * @returns
 */
export function getObjectStorageHome(rawConfig: any): string | undefined {
  const shape = getObjectStorageShape(rawConfig);
  if (shape.home !== undefined) {
    return shape.home;
  }
  if (shape.hdd === undefined) {
    return undefined;
  }
  const regions = getStorageRegions(rawConfig);
  if (regions.length === 1) {
    return regions[0];
  }
  throw new Error(
    regions.length === 0
      ? `"storage.objectStorage.hdd" needs a home for its volume servers: give the storage-local nodes a "region", and "storage.objectStorage.home" if there's more than one.`
      : `"storage.objectStorage.hdd" needs to know which site the volume servers are at: set "storage.objectStorage.home" to one of ${regions.join(", ")}.`,
  );
}

/**
 * Whether a cluster's storage is in more than one region with nothing
 * saying which is home: the layout where any copy, and the master
 * leader, can be on another continent.
 *
 * @param rawConfig
 * @returns
 */
export function isSpreadWithoutHome(rawConfig: any): boolean {
  const shape = getObjectStorageShape(rawConfig);
  return shape.home === undefined && shape.hdd === undefined && getStorageRegions(rawConfig).length > 1;
}

/**
 * What the configuration asks of the home site that its nodes can't
 * give: a home no storage node is in, or more masters or SSD volume
 * servers than it has storage nodes. Each one to a node.
 *
 * HDD servers are only counted against the home's storage nodes too:
 * which of them have spinning disks is only known once they've been
 * looked at, and a claim with nowhere to go waits to say so.
 *
 * @param rawConfig
 * @returns
 */
export function findHomeProblems(rawConfig: any): string[] {
  const shape = getObjectStorageShape(rawConfig);
  const home = getObjectStorageHome(rawConfig);
  if (home === undefined) {
    return [];
  }

  const atHome = storageNodes(rawConfig).filter(
    (node: any) => typeof node.region === "string" && node.region.trim() === home,
  ).length;
  if (atHome === 0) {
    const regions = getStorageRegions(rawConfig);
    return [
      `"storage.objectStorage.home" is "${home}", and no storage-local node is in it.${regions.length > 0 ? ` Storage-local nodes are in: ${regions.join(", ")}.` : " Give the nodes a \"region\"."}`,
    ];
  }

  const problems: string[] = [];
  for (const [key, wanted] of [
    ["masters", shape.masters],
    ["volumeServers", shape.volumeServers],
    ["hdd.volumeServers", shape.hdd?.volumeServers ?? 0],
  ] as const) {
    if (wanted > atHome) {
      problems.push(
        `"storage.objectStorage.${key}" is ${wanted}, and "${home}" has ${atHome} storage-local node(s). Each needs a node of its own there.`,
      );
    }
  }
  return problems;
}

/**
 * What's worth saying about a shape that works but may not be what was
 * meant.
 *
 * @param rawConfig
 * @returns
 */
export function findObjectStorageWarnings(rawConfig: any): string[] {
  const warnings: string[] = [];
  let shape: ObjectStorageShape;
  try {
    shape = getObjectStorageShape(rawConfig);
  } catch {
    // Preflight says why, as a problem
    return [];
  }

  const tiers: [string, number, number][] = [["", shape.volumeServers, shape.copies]];
  if (shape.hdd !== undefined) {
    tiers.push(["hdd.", shape.hdd.volumeServers, shape.hdd.copies]);
  }
  for (const [prefix, servers, copies] of tiers) {
    // Every copy has to be written for a write to succeed, so with as
    // many copies as servers, any one server down stops writes
    if (copies > 1 && copies === servers) {
      warnings.push(
        `"storage.objectStorage.${prefix}copies" is ${copies}, with ${servers} volume servers: with one of them down there's nowhere for the last copy, so writes stop until it's back. One more server than copies keeps writing through it.`,
      );
    }
  }

  if (isSpreadWithoutHome(rawConfig)) {
    warnings.push(
      `The storage-local nodes are in ${getStorageRegions(rawConfig).join(", ")}, and "storage.objectStorage.home" isn't set, so a copy, or the master leader, can be in any of them and every write waits on the furthest. Set "home" to the region the copies should be in; moving an existing cluster's data there is described in k8s/storage/README.md.`,
    );
  }

  return warnings;
}

/**
 * One group of volume servers at home.
 *
 * @param name the group, and the end of its StatefulSet's name
 * @param home
 * @param replicas
 * @param storageClass
 * @param size
 * @param disk the disk type it says it is, or nothing for SeaweedFS's default
 * @returns
 */
function volumeGroup(name: string, home: string, replicas: number, storageClass: string, size: string, disk?: string) {
  return {
    replicas,
    dataCenter: home,
    rack: home,
    storageClassName: storageClass,
    nodeSelector: { [REGION_LABEL]: home },
    // One to a node within the group. Two copies on one node's disk
    // are one copy as far as losing the node goes.
    affinity: {
      podAntiAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: [
          {
            topologyKey: "kubernetes.io/hostname",
            labelSelector: { matchLabels: { "app.kubernetes.io/component": "volume", "seaweedfs/topology": name } },
          },
        ],
      },
    },
    ...(disk !== undefined ? { extraArgs: [`-disk=${disk}`] } : {}),
    // A group's requests replace spec.volume's whole, not field by
    // field, so they're all said here
    requests: { storage: size, cpu: "100m", memory: "256Mi" },
    limits: { cpu: "2", memory: "2Gi" },
  };
}

/**
 * The template values the SeaweedFS manifest reads.
 *
 * With a home, objectStorageHome carries what the manifest adds: the
 * groups (as JSON, which is YAML), where everything else runs, and
 * the filer's arguments. Without one it's false, and the manifest is
 * the one it always was.
 *
 * @param rawConfig
 * @param volumeSize the SSD tier's claim, as "50Gi"
 * @returns
 */
export function buildObjectStorageValues(rawConfig: any, volumeSize = "50Gi"): Record<string, unknown> {
  const shape = getObjectStorageShape(rawConfig);
  const home = getObjectStorageHome(rawConfig);

  if (home === undefined) {
    return {
      objectStorageShape: {
        masters: shape.masters,
        volumeServers: shape.volumeServers,
        replication: replicationFor(shape.copies),
      },
      objectStorageHome: false,
    };
  }

  const groups: Record<string, unknown> = {
    ssd: volumeGroup("ssd", home, shape.volumeServers, SSD_STORAGE_CLASS, volumeSize, "ssd"),
  };
  if (shape.hdd !== undefined) {
    const hddSize = shape.hdd.sizeGb !== undefined ? `${shape.hdd.sizeGb}Gi` : volumeSize;
    groups["hdd"] = volumeGroup("hdd", home, shape.hdd.volumeServers, HDD_STORAGE_CLASS, hddSize);
  }

  const atHome = { [REGION_LABEL]: home, "node-role.kubernetes.io/storage-local": STORAGE_ROLE };

  const ssdReplication = replicationFor(shape.copies);
  const hddReplication = shape.hdd !== undefined ? replicationFor(shape.hdd.copies) : undefined;

  return {
    objectStorageShape: {
      masters: shape.masters,
      // The groups serve everything; the flat StatefulSet is left to
      // be emptied (k8s/storage/README.md)
      volumeServers: 0,
      // The default tier's: HDD's when there is one, since that's where
      // a bucket that doesn't say goes
      replication: hddReplication ?? ssdReplication,
    },
    objectStorageHome: {
      region: home,
      nodeSelector: JSON.stringify(atHome),
      volumeTopology: JSON.stringify(groups),
      // Writes go to volumes at home, and to the default tier: with an
      // HDD tier, SeaweedFS's own default ("hdd"); without one, "ssd",
      // since there'd be no "hdd" volumes to write to
      filerArgs: JSON.stringify([
        ...(hddReplication === undefined ? ["-disk=ssd"] : []),
        `-dataCenter=${home}`,
        `-rack=${home}`,
      ]),
      defaultDisk: hddReplication === undefined ? "ssd" : "hdd",
      // What a bucket asks for in its placement to be on each tier
      ssdReplication,
      hddReplication: hddReplication ?? "",
    },
  };
}
