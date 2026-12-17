/**
 * @file
 * Flows into a namespace, as the few callers a person needs to hear
 * about: which would be refused once it's closed, and which wouldn't.
 *
 * Apart from ./callers.ts, which asks Hubble for them, so it can be
 * tested and its types used in the browser.
 */

/**
 * A flow, as far as it says who sent it.
 */
export interface ObservedFlow {
  source?: { namespace?: string; labels?: string[]; workloads?: Array<{ name?: string }> };
}

/**
 * Something that connected.
 *
 * - namespace: where it runs; missing for something outside the
 *   cluster that came in without the Gateway
 * - workloads: what it is there, where Hubble knows
 * - standing: what closing the namespace does to it. "shared" is let in
 *   on the port of what's shared with it and refused on any other, and
 *   which it has been using isn't known here.
 */
export interface Caller {
  namespace?: string;
  workloads: string[];
  standing: Standing;
}

export type Standing = "refused" | "shared" | "allowed";

// The ones to worry about first
const STANDINGS: readonly Standing[] = ["refused", "shared", "allowed"];

/**
 * The namespaces that stay let in to a closed one.
 *
 * - allowed: on any port
 * - shared: on the port of an offering shared with them
 */
export interface LetIn {
  allowed: ReadonlySet<string>;
  shared: ReadonlySet<string>;
}

// Cilium's labels for what's outside the cluster. The others it
// reserves (the nodes, the Gateway, the API server) are let in to a
// closed namespace and aren't anyone's application, so they're left out.
const WORLD = /^reserved:world(-ipv[46])?$/;

/**
 * Each caller once, those that would be refused first.
 *
 * @param flows
 * @param letIn
 * @returns
 */
export function summarise(flows: ObservedFlow[], letIn: LetIn): Caller[] {
  const namespaces = new Map<string, Set<string>>();
  let outside = false;
  for (const { source } of flows) {
    if (source?.namespace) {
      const workloads = namespaces.get(source.namespace) ?? new Set<string>();
      for (const { name } of source.workloads ?? []) if (name) workloads.add(name);
      namespaces.set(source.namespace, workloads);
    } else if (isOutside(source?.labels ?? [])) {
      outside = true;
    }
  }
  const callers: Caller[] = [...namespaces]
    .map(([namespace, workloads]) => ({
      namespace,
      workloads: [...workloads].sort(),
      standing: standingOf(namespace, letIn),
    }))
    .sort(
      (a, b) => STANDINGS.indexOf(a.standing) - STANDINGS.indexOf(b.standing) || a.namespace.localeCompare(b.namespace),
    );
  return outside ? [{ workloads: [], standing: "refused" }, ...callers] : callers;
}

/**
 * @param namespace
 * @param letIn
 * @returns
 */
function standingOf(namespace: string, { allowed, shared }: LetIn): Standing {
  if (allowed.has(namespace)) return "allowed";
  return shared.has(namespace) ? "shared" : "refused";
}

/**
 * Whether a flow's labels say it's from outside the cluster. The API
 * server can carry the world's label beside its own, and it's let in.
 *
 * @param labels
 * @returns
 */
function isOutside(labels: string[]): boolean {
  return (
    labels.some((label) => WORLD.test(label)) &&
    !labels.some((label) => label === "reserved:kube-apiserver" || label === "reserved:remote-node")
  );
}
