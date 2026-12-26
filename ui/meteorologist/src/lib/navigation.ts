/**
 * @file
 * What the header links to, for the person it's shown to.
 *
 * A link to a page that only says "you can't see this" is worse than no
 * link, so the ones not everyone has a use for depend on what the
 * person may do. Hiding a link protects nothing: each page reads as the
 * person, and RBAC decides what comes back.
 */

/**
 * What decides which links there are.
 *
 * - admin: they're a cluster admin
 * - storage: there's a namespace whose buckets they may see
 * - agents: they're an owner of an organization, and so look after
 *   its agents. Left out, they aren't
 */
export interface Reach {
  admin: boolean;
  storage: boolean;
  agents?: boolean;
}

// Until it's known, and when it can't be: a link turning up is better
// than one that goes away
export const NOTHING_EXTRA: Reach = { admin: false, storage: false };

/**
 * The header's links, in order. The ones that depend on the person come
 * last, so the rest don't move when they turn up.
 *
 * @param reach
 * @returns
 */
export function navigation({ admin, storage, agents }: Reach): { href: string; label: string }[] {
  return [
    { href: "/", label: "Overview" },
    { href: "/namespaces", label: "Namespaces" },
    { href: "/apps", label: "Applications" },
    ...(storage ? [{ href: "/storage", label: "Storage" }] : []),
    // A cluster admin finds each organization's agents on its page
    ...(agents && !admin ? [{ href: "/organization-agents", label: "Agents" }] : []),
    ...(admin
      ? [
          { href: "/organizations", label: "Organizations" },
          { href: "/office", label: "Office" },
          { href: "/map", label: "Map" },
        ]
      : []),
  ];
}
