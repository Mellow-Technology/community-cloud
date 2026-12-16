/**
 * @file
 * Plans are part of looking after organizations, so their pages are for
 * cluster admins as theirs are (../organizations/layout.tsx).
 */
import type { ReactNode } from "react";

import { AdminsOnly } from "@/components/AdminsOnly";

/**
 * @param props
 * @param props.children
 * @returns
 */
export default function OrganizationPlansLayout({ children }: { children: ReactNode }) {
  return <AdminsOnly title="Organization plans">{children}</AdminsOnly>;
}
