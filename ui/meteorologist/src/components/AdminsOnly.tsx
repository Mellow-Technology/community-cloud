/**
 * @file
 * Pages for cluster admins, and a sentence saying so for anyone else.
 */
import type { ReactNode } from "react";

import { PageHeader } from "@/components/PageHeader";
import styles from "@/components/page.module.scss";
import { getIsAdmin } from "@/lib/reach";

/**
 * @param props
 * @param props.title what the pages are about
 * @param props.children
 * @returns
 */
export async function AdminsOnly({ title, children }: { title: string; children: ReactNode }) {
  if (await getIsAdmin()) return children;
  return (
    <>
      <PageHeader eyebrow="Cluster" title={title} />
      <p className={styles.empty}>{title} are for cluster admins.</p>
    </>
  );
}
