/**
 * @file
 * The namespace page's tabs, and reading the one asked for from the
 * address. Apart from the tabs component so the server can use them.
 *
 * Most are the namespace's page, picked by ?tab=. Applications and
 * Storage are routes of their own, /namespaces/<name>/applications and
 * /namespaces/<name>/storage, since they're the lists from elsewhere
 * (the applications, with live updates; the buckets and S3 users)
 * rather than a part of the namespace's page.
 */
import { STORAGE_TABS, type StorageTab } from "../storage/tabs";

export const NAMESPACE_TABS = ["general", "applications", "storage", "environment", "dns", "forges", "agents"] as const;
export type NamespaceTab = (typeof NAMESPACE_TABS)[number];

export const TAB_LABELS: Record<NamespaceTab, string> = {
  general: "General",
  applications: "Applications",
  storage: "Storage",
  environment: "Environment",
  dns: "DNS",
  forges: "Forges",
  agents: "Agents",
};

// What tabs used to be called, so links made before still land
const RENAMED: Record<string, NamespaceTab> = {
  integration: "forges",
};

/**
 * The tab a ?tab= value means, General for anything else. Applications
 * and Storage aren't: they have their own addresses.
 *
 * @param value
 * @returns
 */
export function namespaceTab(value: string | undefined): NamespaceTab {
  const tab = RENAMED[value ?? ""] ?? NAMESPACE_TABS.find((each) => each === value);
  return tab === undefined || tab === "applications" || tab === "storage" ? "general" : tab;
}

/**
 * Where a namespace's tab is.
 *
 * @param namespace
 * @param tab
 * @returns
 */
export function namespaceTabHref(namespace: string, tab: NamespaceTab): string {
  const page = `/namespaces/${encodeURIComponent(namespace)}`;
  if (tab === "general") return page;
  if (tab === "applications" || tab === "storage") return `${page}/${tab}`;
  return `${page}?tab=${tab}`;
}

/**
 * The General tab's own tabs, picked by ?show=: Overview, what the
 * namespace is and is using, and Settings, the form that changes its
 * region, limits and registries. Overview comes first, being what the
 * page is mostly opened to read.
 */
export const GENERAL_TABS = ["overview", "settings"] as const;
export type GeneralTab = (typeof GENERAL_TABS)[number];

export const GENERAL_TAB_LABELS: Record<GeneralTab, string> = {
  overview: "Overview",
  settings: "Settings",
};

/**
 * The part of General a ?show= value means, Overview for anything
 * else.
 *
 * @param value
 * @returns
 */
export function generalTab(value: string | undefined): GeneralTab {
  return GENERAL_TABS.find((each) => each === value) ?? "overview";
}

/**
 * Where a part of a namespace's General tab is.
 *
 * @param namespace
 * @param show
 * @returns
 */
export function generalTabHref(namespace: string, show: GeneralTab): string {
  const general = namespaceTabHref(namespace, "general");
  return show === "overview" ? general : `${general}?show=${show}`;
}

/**
 * The Storage tab's own tabs, Buckets and Users, as Storage itself has
 * them (../storage/tabs.ts), picked by ?show=. Buckets come first,
 * being what the tab is mostly opened for.
 *
 * @param value
 * @returns
 */
export function namespaceStorageTab(value: string | undefined): StorageTab {
  return STORAGE_TABS.find((each) => each === value) ?? "buckets";
}

/**
 * Where a namespace's Storage tab shows its buckets, or its users.
 *
 * @param namespace
 * @param show
 * @returns
 */
export function namespaceStorageTabHref(namespace: string, show: StorageTab): string {
  const storage = namespaceTabHref(namespace, "storage");
  return show === "buckets" ? storage : `${storage}?show=${show}`;
}

/**
 * The Forges tab's own tabs, one for each kind of forge, picked by
 * ?forge=. Forgejo comes first, being the cluster's own.
 */
export const FORGE_TABS = ["forgejo", "gitlab", "github"] as const;
export type ForgeTab = (typeof FORGE_TABS)[number];

export const FORGE_TAB_LABELS: Record<ForgeTab, string> = {
  forgejo: "Forgejo",
  gitlab: "GitLab",
  github: "GitHub",
};

/**
 * The forge a ?forge= value means, Forgejo for anything else.
 *
 * @param value
 * @returns
 */
export function forgeTab(value: string | undefined): ForgeTab {
  return FORGE_TABS.find((each) => each === value) ?? "forgejo";
}

/**
 * Where a namespace's tab for one forge is.
 *
 * @param namespace
 * @param forge
 * @returns
 */
export function forgeTabHref(namespace: string, forge: ForgeTab): string {
  const forges = namespaceTabHref(namespace, "forges");
  return forge === "forgejo" ? forges : `${forges}&forge=${forge}`;
}
