/**
 * @file
 * What else looks after a bucket or a user, and may change it back
 * (lib/storage/present.ts, bucketManager): the application Cirrus made
 * it for, linked, or the installer, or whatever else owns it. One way
 * of saying it, for the lists and the pages alike.
 */
import Link from "next/link";

import type { BucketManager } from "@/lib/storage/present";

/**
 * @param props
 * @param props.manager what bucketManager found; nothing for people alone
 * @param props.detailed say how, as a page's details do: ", through Cirrus"
 * @returns
 */
export function ManagedBy({ manager, detailed = false }: { manager: BucketManager | undefined; detailed?: boolean }) {
  if (manager === undefined) return null;
  if (manager.kind === "installer") return <>The installer</>;
  if (manager.kind === "application" && manager.href) {
    return (
      <>
        <Link href={manager.href}>{manager.name}</Link>
        {detailed && ", through Cirrus"}
      </>
    );
  }
  return <>{manager.name ?? ""}</>;
}
