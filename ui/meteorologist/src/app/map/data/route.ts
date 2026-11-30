/**
 * @file
 * The network map's data, as JSON, for the map to poll. See
 * src/lib/map/network.ts.
 */
import { getKube } from "@/lib/kube";
import { describeError, isForbidden } from "@/lib/kube/client";
import { getNetworkMap } from "@/lib/map/network";

// Always asked of the cluster, never served from a cache
export const dynamic = "force-dynamic";

/**
 * @returns
 */
export async function GET(): Promise<Response> {
  try {
    return Response.json(await getNetworkMap(await getKube()), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const status = isForbidden(error) ? 403 : 500;
    return Response.json({ error: describeError(error) }, { status });
  }
}
