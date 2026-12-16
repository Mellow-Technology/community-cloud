/**
 * @file
 * Organizations are the cluster's to give out, so every page about them
 * is for cluster admins. Like the links in the header this only saves
 * people a page of errors: each page reads as the person, and the API
 * server refuses anyone else.
 */
import type { ReactNode } from "react";

import { AdminsOnly } from "@/components/AdminsOnly";

/**
 * @param props
 * @param props.children
 * @returns
 */
export default function OrganizationsLayout({ children }: { children: ReactNode }) {
  return <AdminsOnly title="Organizations">{children}</AdminsOnly>;
}
