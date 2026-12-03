/**
 * @file
 * Where a namespace's GitLab connections used to have a page of their
 * own. They're the GitLab tab on the namespace page's Forges tab now;
 * links made before still land there.
 */
import { redirect } from "next/navigation";

import { forgeTabHref } from "@/lib/namespace/tabs";

/**
 * @param props
 * @param props.params
 */
export default async function GitLabPage({ params }: { params: Promise<{ name: string }> }) {
  redirect(forgeTabHref(decodeURIComponent((await params).name), "gitlab"));
}
