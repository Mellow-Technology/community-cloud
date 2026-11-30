/**
 * @file
 * Hubble Relay's flows, counted as they arrive (./traffic.ts).
 *
 * One stream for the whole process, opened the first time the map
 * asks and closed again once nobody has asked for ten minutes, so an
 * idle Meteorologist isn't reading every flow in the cluster for no
 * one. It reconnects when the relay goes away, waiting longer each
 * time, up to half a minute.
 *
 * The relay is asked for only what's counted: flows leaving a node,
 * not replies, forwarded or dropped. And only the fields counted come
 * back: the schema below is Hubble's own (cilium/api/v1/observer and
 * flow), cut down to them, with their field numbers, and protobuf
 * skips whatever else a message carries. That keeps the .proto files
 * out of the build, and the stream small.
 *
 * Only L3/L4 flows are counted: a request through the Gateway also
 * comes as an L7 flow, which would count it twice. A flow from Cilium's
 * ingress identity, its Envoy passing a visitor's request on to a pod,
 * is also counted as traffic entering the cluster at the node it's seen
 * on.
 *
 * Relay has no authentication, so it's reached inside the cluster at
 * METEOROLOGIST_HUBBLE_RELAY, such as hubble-relay.kube-system.svc:80.
 * Who may see the result is the map's own check, on the person asking
 * (../../app/map).
 */
import "server-only";

import * as grpc from "@grpc/grpc-js";
import protobuf from "protobufjs";

import { TrafficWindow, type Verdict } from "./traffic";

const SCHEMA = `
syntax = "proto3";
package observer;
message BoolValue { bool value = 1; }
message IP { string source = 1; string destination = 2; }
message Endpoint { uint32 identity = 2; }
message Flow {
  int32 verdict = 2;
  IP IP = 5;
  Endpoint source = 8;
  int32 Type = 10;
  string node_name = 11;
  int32 traffic_direction = 22;
  BoolValue is_reply = 26;
}
message FlowFilter {
  repeated int32 verdict = 5;
  repeated bool reply = 15;
  repeated int32 traffic_direction = 30;
}
message GetFlowsRequest {
  uint64 number = 1;
  bool follow = 3;
  repeated FlowFilter whitelist = 6;
}
message GetFlowsResponse {
  Flow flow = 1;
  string node_name = 1000;
}
`;

// Hubble's enums, as numbers
const FORWARDED = 1;
const DROPPED = 2;
const EGRESS = 2;
const L7 = 2;
// Cilium's reserved identity for its Ingress and Gateway Envoy
const INGRESS_IDENTITY = 8;

const METHOD = "/observer.Observer/GetFlows";

// Nobody asking for this long closes the stream
const IDLE_MS = 10 * 60 * 1000;
const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30 * 1000;

interface DecodedFlow {
  verdict?: number;
  IP?: { destination?: string };
  source?: { identity?: number };
  Type?: number;
  node_name?: string;
}

/**
 * How the stream is doing, for the map to say.
 */
export interface StreamState {
  // Whether flows are arriving now
  connected: boolean;
  // When it started counting, so a map opened a moment ago can say its
  // minute isn't full yet; milliseconds since the epoch
  since?: number;
  // Why it isn't connected, when it isn't
  problem?: string;
}

class HubbleStream {
  readonly window = new TrafficWindow();
  private call?: grpc.ClientReadableStream<DecodedFlow | undefined>;
  private client?: grpc.Client;
  private state: StreamState = { connected: false };
  private lastAsked = 0;
  private retry = FIRST_RETRY_MS;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly request: Uint8Array;
  private readonly response: protobuf.Type;

  constructor(private readonly address: string) {
    // Hubble's own field names, rather than protobufjs's camelCase
    const root = protobuf.parse(SCHEMA, { keepCase: true }).root;
    this.response = root.lookupType("observer.GetFlowsResponse");
    const request = root.lookupType("observer.GetFlowsRequest");
    this.request = request
      .encode(
        request.create({
          number: 0,
          follow: true,
          whitelist: [{ verdict: [FORWARDED, DROPPED], reply: [false], traffic_direction: [EGRESS] }],
        }),
      )
      .finish();
  }

  /**
   * Note that someone wants the traffic, opening the stream if it's
   * closed.
   *
   * @returns how it's doing
   */
  asked(): StreamState {
    this.lastAsked = Date.now();
    if (this.call === undefined && this.timer === undefined) this.open();
    return { ...this.state };
  }

  private open(): void {
    this.timer = undefined;
    if (Date.now() - this.lastAsked > IDLE_MS) return;
    this.client ??= new grpc.Client(this.address, grpc.credentials.createInsecure());
    const call = this.client.makeServerStreamRequest<Uint8Array, DecodedFlow | undefined>(
      METHOD,
      () => Buffer.from(this.request),
      (bytes) => (this.response.toObject(this.response.decode(bytes)) as { flow?: DecodedFlow }).flow,
      new Uint8Array(),
    );
    this.call = call;

    call.on("data", (flow: DecodedFlow | undefined) => {
      if (!this.state.connected) {
        this.state = { connected: true, since: this.state.since ?? Date.now() };
        this.retry = FIRST_RETRY_MS;
      }
      const verdict: Verdict | undefined =
        flow?.verdict === FORWARDED ? "forwarded" : flow?.verdict === DROPPED ? "dropped" : undefined;
      const destination = flow?.IP?.destination;
      if (verdict === undefined || !destination || !flow?.node_name || flow.Type === L7) return;
      this.window.add({ node: flow.node_name, destination, verdict });
      if (flow.source?.identity === INGRESS_IDENTITY) {
        this.window.add({ node: flow.node_name, destination: "", verdict, entering: true });
      }
      // Closed between flows rather than on a timer of its own
      if (Date.now() - this.lastAsked > IDLE_MS) this.close();
    });
    call.on("error", (error: grpc.ServiceError) => {
      if (error.code === grpc.status.CANCELLED) return;
      this.closed(`Hubble Relay at ${this.address}: ${error.details || error.message}`);
    });
    call.on("end", () => this.closed(`Hubble Relay at ${this.address} ended the stream`));
  }

  private closed(problem: string): void {
    this.call = undefined;
    this.state = { connected: false, problem };
    if (Date.now() - this.lastAsked > IDLE_MS) return;
    this.timer = setTimeout(() => this.open(), this.retry);
    this.retry = Math.min(this.retry * 2, LAST_RETRY_MS);
  }

  private close(): void {
    this.call?.cancel();
    this.call = undefined;
    this.state = { connected: false };
  }
}

// One per process, kept on globalThis so a reload in development
// doesn't open a second
const streams = globalThis as typeof globalThis & { __meteorologistHubble?: Map<string, HubbleStream> };

/**
 * The stream from a relay, opened if it isn't.
 *
 * @param address host:port
 * @returns the window it counts into, and how it's doing
 */
export function hubbleTraffic(address: string): { window: TrafficWindow; state: StreamState } {
  streams.__meteorologistHubble ??= new Map();
  let stream = streams.__meteorologistHubble.get(address);
  if (stream === undefined) {
    stream = new HubbleStream(address);
    streams.__meteorologistHubble.set(address, stream);
  }
  return { window: stream.window, state: stream.asked() };
}
