/**
 * @file
 * The network map: where the cluster's nodes are, and the traffic
 * between them. Only for cluster admins, as the page about running
 * the cluster rather than using it; see
 * src/lib/map/network.ts.
 */
import type { Metadata } from "next";

import { ErrorNotice } from "@/components/ErrorNotice";
import { NetworkMap } from "@/components/NetworkMap";
import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { getKube } from "@/lib/kube";
import { settle } from "@/lib/kube/client";
import { worldPaths } from "@/lib/map/geography";
import { getNetworkMap } from "@/lib/map/network";
import { getIsAdmin } from "@/lib/reach";

export const metadata: Metadata = { title: "Network map" };

// Traffic is read as the page is asked for, never cached
export const dynamic = "force-dynamic";

/**
 * @param props
 * @param props.searchParams a site to open, by its id, as the overview's
 *   map links to
 * @returns
 */
export default async function MapPage({ searchParams }: { searchParams: Promise<{ site?: string }> }) {
  if (!(await getIsAdmin())) {
    return (
      <>
        <PageHeader eyebrow="Cluster" title="Network map" />
        <p className={styles.empty}>The network map is for cluster admins.</p>
      </>
    );
  }
  const { site } = await searchParams;
  const map = await settle(async () => getNetworkMap(await getKube()));
  const world = worldPaths();

  return (
    <>
      <PageHeader
        eyebrow="Cluster"
        title="Network map"
        description="Where the cluster's nodes are, and how busy the links between them have been over the last minute."
      />
      {map.ok ? (
        <NetworkMap initial={map.value} land={world.land} sphere={world.sphere} site={site} />
      ) : (
        <ErrorNotice error={map.error} title="Couldn't draw the network map" />
      )}
    </>
  );
}
