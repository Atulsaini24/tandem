import { DecodeError, Reader, Writer } from "./codec.js";

/**
 * Wire messages. One binary WebSocket frame = one message; the first byte is its type.
 *
 * Deltas and presence travel as opaque, already-encoded bytes: the server validates a
 * pushed delta once, stores those exact bytes, and relays them without re-encoding.
 *
 *   client → server   HELLO     version, docId, clientId, since (last server seq seen), token
 *                     PUSH      clientSeq, delta
 *                     PRESENCE  payload                 (ephemeral, latest wins)
 *                     HISTORY?  requestId, at           ("what did the doc look like at seq N?")
 *                     SIGNAL    to, payload             (point-to-point, e.g. WebRTC offers)
 *   server → client   DELTA     serverSeq, delta        (backlog after HELLO, then live)
 *                     WELCOME   head, readOnly          (backlog done, you're live)
 *                     ACK       clientSeq, serverSeq    (your push is durable)
 *                     PRESENCE  clientId, payload       (someone's cursor/selection)
 *                     LEAVE     clientId                (their connection closed)
 *                     HISTORY   requestId, at, head, state (encoded DocDelta at seq `at`)
 *                     SIGNAL    from, payload           (a peer's point-to-point message)
 *                     ERROR     fatal, message
 */
/**
 * v2: HELLO carries an access token. v3: WELCOME says whether this client may edit.
 * v4: SIGNAL relays opaque bytes to one other client in the room (call setup).
 * v5: PEER_ROLE broadcasts server-attested roles for P2P validation; RESET_REQUIRED
 *     notifies a client whose GC lease expired to reload from snapshot.
 */
export const PROTOCOL_VERSION = 5;

const HELLO = 1;
const PUSH = 2;
const CLIENT_PRESENCE = 3;
const HISTORY_REQUEST = 4;
const CLIENT_SIGNAL = 5;
const WELCOME = 16;
const DELTA = 17;
const ACK = 18;
const ERROR = 19;
const SERVER_PRESENCE = 20;
const LEAVE = 21;
const HISTORY = 22;
const SERVER_SIGNAL = 23;
const PEER_ROLE = 24;
const RESET_REQUIRED = 25;

export type ClientMessage =
  | {
      readonly type: "hello";
      readonly version: number;
      readonly docId: string;
      readonly clientId: string;
      readonly since: number;
      readonly token: string;
      readonly privateBoard?: boolean;
    }
  | { readonly type: "push"; readonly clientSeq: number; readonly delta: Uint8Array }
  | { readonly type: "presence"; readonly payload: Uint8Array }
  | { readonly type: "history"; readonly requestId: number; readonly at: number }
  | { readonly type: "signal"; readonly to: string; readonly payload: Uint8Array };

export type ServerMessage =
  | { readonly type: "welcome"; readonly head: number; readonly readOnly: boolean }
  | { readonly type: "delta"; readonly serverSeq: number; readonly delta: Uint8Array }
  | { readonly type: "ack"; readonly clientSeq: number; readonly serverSeq: number }
  | { readonly type: "presence"; readonly clientId: string; readonly payload: Uint8Array }
  | { readonly type: "leave"; readonly clientId: string }
  | {
      readonly type: "history";
      readonly requestId: number;
      readonly at: number;
      readonly head: number;
      readonly state: Uint8Array;
    }
  | { readonly type: "signal"; readonly from: string; readonly payload: Uint8Array }
  | { readonly type: "peerRole"; readonly clientId: string; readonly readOnly: boolean }
  | { readonly type: "resetRequired"; readonly head: number }
  | { readonly type: "error"; readonly fatal: boolean; readonly message: string };

export function encodeClientMessage(message: ClientMessage): Uint8Array {
  const w = new Writer();
  switch (message.type) {
    case "hello":
      w.byte(HELLO);
      w.uint(message.version);
      w.str(message.docId);
      w.str(message.clientId);
      w.uint(message.since);
      w.str(message.token);
      if (message.privateBoard) w.byte(1);
      break;
    case "push":
      w.byte(PUSH);
      w.uint(message.clientSeq);
      w.bytes(message.delta);
      break;
    case "presence":
      w.byte(CLIENT_PRESENCE);
      w.bytes(message.payload);
      break;
    case "history":
      w.byte(HISTORY_REQUEST);
      w.uint(message.requestId);
      w.uint(message.at);
      break;
    case "signal":
      w.byte(CLIENT_SIGNAL);
      w.str(message.to);
      w.bytes(message.payload);
      break;
  }
  return w.finish();
}

export function decodeClientMessage(bytes: Uint8Array): ClientMessage {
  const r = new Reader(bytes);
  const type = r.byte();
  if (type === HELLO) {
    const version = r.uint();
    const docId = r.str();
    const clientId = r.str();
    const since = r.uint();
    const token = r.str();
    const privateBoard = r.remaining > 0 ? r.byte() === 1 : false;
    r.end();
    return {
      type: "hello",
      version,
      docId,
      clientId,
      since,
      token,
      ...(privateBoard ? { privateBoard: true } : {}),
    };
  }
  if (type === PUSH) return { type: "push", clientSeq: r.uint(), delta: r.rest() };
  if (type === CLIENT_PRESENCE) return { type: "presence", payload: r.rest() };
  if (type === HISTORY_REQUEST) {
    const message: ClientMessage = { type: "history", requestId: r.uint(), at: r.uint() };
    r.end();
    return message;
  }
  if (type === CLIENT_SIGNAL) return { type: "signal", to: r.str(), payload: r.rest() };
  throw new DecodeError(`unknown client message type ${type}`);
}

export function encodeServerMessage(message: ServerMessage): Uint8Array {
  const w = new Writer();
  switch (message.type) {
    case "welcome":
      w.byte(WELCOME);
      w.uint(message.head);
      w.byte(message.readOnly ? 1 : 0);
      break;
    case "delta":
      w.byte(DELTA);
      w.uint(message.serverSeq);
      w.bytes(message.delta);
      break;
    case "ack":
      w.byte(ACK);
      w.uint(message.clientSeq);
      w.uint(message.serverSeq);
      break;
    case "presence":
      w.byte(SERVER_PRESENCE);
      w.str(message.clientId);
      w.bytes(message.payload);
      break;
    case "leave":
      w.byte(LEAVE);
      w.str(message.clientId);
      break;
    case "history":
      w.byte(HISTORY);
      w.uint(message.requestId);
      w.uint(message.at);
      w.uint(message.head);
      w.bytes(message.state);
      break;
    case "signal":
      w.byte(SERVER_SIGNAL);
      w.str(message.from);
      w.bytes(message.payload);
      break;
    case "peerRole":
      w.byte(PEER_ROLE);
      w.str(message.clientId);
      w.byte(message.readOnly ? 1 : 0);
      break;
    case "resetRequired":
      w.byte(RESET_REQUIRED);
      w.uint(message.head);
      break;
    case "error":
      w.byte(ERROR);
      w.byte(message.fatal ? 1 : 0);
      w.str(message.message);
      break;
  }
  return w.finish();
}

export function decodeServerMessage(bytes: Uint8Array): ServerMessage {
  const r = new Reader(bytes);
  const type = r.byte();
  let message: ServerMessage;
  switch (type) {
    case WELCOME:
      message = { type: "welcome", head: r.uint(), readOnly: r.byte() === 1 };
      break;
    case DELTA:
      return { type: "delta", serverSeq: r.uint(), delta: r.rest() };
    case ACK:
      message = { type: "ack", clientSeq: r.uint(), serverSeq: r.uint() };
      break;
    case SERVER_PRESENCE:
      return { type: "presence", clientId: r.str(), payload: r.rest() };
    case LEAVE:
      message = { type: "leave", clientId: r.str() };
      break;
    case HISTORY:
      return { type: "history", requestId: r.uint(), at: r.uint(), head: r.uint(), state: r.rest() };
    case SERVER_SIGNAL:
      return { type: "signal", from: r.str(), payload: r.rest() };
    case PEER_ROLE:
      message = { type: "peerRole", clientId: r.str(), readOnly: r.byte() === 1 };
      break;
    case RESET_REQUIRED:
      message = { type: "resetRequired", head: r.uint() };
      break;
    case ERROR:
      message = { type: "error", fatal: r.byte() === 1, message: r.str() };
      break;
    default:
      throw new DecodeError(`unknown server message type ${type}`);
  }
  r.end();
  return message;
}
