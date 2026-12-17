/**
 * @file
 * Who has been connecting to a namespace from outside it, for the
 * question closing one raises: what stops working?
 *
 * Asked of Hubble Relay once, when the question is asked, rather than
 * kept: the network map's stream (../map/hubble.ts) counts traffic
 * between nodes and knows nothing of namespaces, and widening it to
 * carry every flow's namespace would make it bigger all day for
 * something asked now and then.
 *
 * Hubble keeps a fixed number of flows on each node, about four
 * thousand unless it's been set higher, which on a cluster doing
 * anything is the last minute or two. So an empty answer isn't proof
 * that nothing connects: a nightly job won't be in it. The page has to
 * say so, and does.
 *
 * Nor is every caller listed as refused sure to be. Policies add up, so
 * one written for a single application, as the installer does for builds
 * reaching Forgejo, goes on letting its callers in. Working that out
 * would mean evaluating every policy here as Cilium does.
 *
 * Relay has no authentication, so who may ask is checked by whoever
 * calls this, as the person asking (findNamespaceCallers in
 * ../actions.ts).
 */
import "server-only";

import * as grpc from "@grpc/grpc-js";
import protobuf from "protobufjs";

import { getHubbleRelay, getKubeMode } from "../config";
import { summarise, type Caller, type LetIn, type ObservedFlow } from "./callerSummary";

// Hubble's own schema (cilium/api/v1/observer and flow), cut down to
// what's read, with its field numbers
const SCHEMA = `
syntax = "proto3";
package observer;
message Workload { string name = 1; }
message Endpoint { string namespace = 3; repeated string labels = 4; repeated Workload workloads = 6; }
message Flow { Endpoint source = 8; }
message FlowFilter {
  repeated string source_pod = 2;
  repeated string destination_pod = 4;
  repeated int32 verdict = 5;
  repeated bool reply = 15;
}
message GetFlowsRequest {
  uint64 number = 1;
  repeated FlowFilter blacklist = 5;
  repeated FlowFilter whitelist = 6;
}
message GetFlowsResponse { Flow flow = 1; }
`;

const METHOD = "/observer.Observer/GetFlows";
const FORWARDED = 1;

// More than any node keeps, so the one that calls once isn't pushed out
// of the answer by the one that calls all the time
const EVERY_FLOW = 100_000;

// Someone is waiting on a dialog for this
const TIMEOUT_MS = 8000;

/**
 * What was found, or why nothing could be.
 *
 * - none: no Hubble Relay is set for this Meteorologist
 */
export type Callers = { source: "hubble"; callers: Caller[] } | { source: "none" };

/**
 * The flows into a namespace's pods from anywhere but its own.
 *
 * @param address the relay's, host:port
 * @param namespace
 * @returns
 */
function flowsInto(address: string, namespace: string): Promise<ObservedFlow[]> {
  const root = protobuf.parse(SCHEMA, { keepCase: true }).root;
  const Request = root.lookupType("observer.GetFlowsRequest");
  const Response = root.lookupType("observer.GetFlowsResponse");
  // A pod filter ending in a slash is every pod in the namespace
  const pods = [`${namespace}/`];
  const request = Request.encode(
    Request.create({
      number: EVERY_FLOW,
      whitelist: [{ destination_pod: pods, verdict: [FORWARDED], reply: [false] }],
      blacklist: [{ source_pod: pods }],
    }),
  ).finish();

  const client = new grpc.Client(address, grpc.credentials.createInsecure());
  return new Promise<ObservedFlow[]>((resolve, reject) => {
    const flows: ObservedFlow[] = [];
    const call = client.makeServerStreamRequest<Uint8Array, ObservedFlow | undefined>(
      METHOD,
      () => Buffer.from(request),
      (bytes) => (Response.toObject(Response.decode(bytes)) as { flow?: ObservedFlow }).flow,
      new Uint8Array(),
      new grpc.Metadata(),
      { deadline: Date.now() + TIMEOUT_MS },
    );
    // A node's status comes the same way, with no flow in it
    call.on("data", (flow: ObservedFlow | undefined) => flow !== undefined && flows.push(flow));
    call.on("error", (error: grpc.ServiceError) =>
      reject(new Error(`Hubble Relay at ${address}: ${error.details || error.message}`)),
    );
    call.on("end", () => resolve(flows));
  }).finally(() => client.close());
}

/**
 * Who has connected to a namespace's pods lately, from outside it.
 *
 * @param namespace
 * @param letIn who stays let in when it's closed
 * @returns
 */
export async function recentCallers(namespace: string, letIn: LetIn): Promise<Callers> {
  if (getKubeMode() === "fixtures") {
    return { source: "hubble", callers: summarise(FIXTURE_FLOWS[namespace] ?? [], letIn) };
  }
  const relay = getHubbleRelay();
  if (relay === undefined) return { source: "none" };
  return { source: "hubble", callers: summarise(await flowsInto(relay, namespace), letIn) };
}

// Made-up callers, for a namespace someone would be closing
const FIXTURE_FLOWS: Record<string, ObservedFlow[]> = {
  "legacy-tools": [
    { source: { namespace: "team-shop", workloads: [{ name: "shop" }] } },
    { source: { namespace: "team-shop", workloads: [{ name: "shop-worker" }] } },
    { source: { namespace: "community-cloud", workloads: [{ name: "prometheus" }] } },
    { source: { labels: ["reserved:world"] } },
  ],
};
