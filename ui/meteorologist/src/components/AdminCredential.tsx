"use client";

/**
 * @file
 * An office application's administrator password, shown on request
 * (RevealSecret): read through a server action, as whoever asks.
 */
import { revealAdminCredential } from "@/lib/actions";
import { RevealSecret } from "./RevealSecret";

/**
 * @param props
 * @param props.packageName the package whose record names the Secret
 * @param props.label what the credential is, such as "password"
 * @returns
 */
export function AdminCredential({ packageName, label = "password" }: { packageName: string; label?: string }) {
  return <RevealSecret label={label} reveal={() => revealAdminCredential(packageName)} />;
}
