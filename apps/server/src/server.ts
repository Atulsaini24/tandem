import { createServer } from "node:http";
import { staticHandler } from "./static.js";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { CanvasDocument } from "@canvas/doc";
import {
  DecodeError,
  PROTOCOL_VERSION,
  VersionVector,
  decodeClientMessage,
  decodeDelta,
  encodeDelta,
  encodeServerMessage,
  isEncryptedDelta,
  textAuthorReplicasOf,
  timestampsOf,
  type ClientMessage,
  type ServerMessage,
} from "@canvas/sync";
import { signToken, verifyToken, type Role } from "./auth.js";
import type { Bus, BusMessage } from "./bus.js";
import { TokenBucket } from "./rate-limit.js";
import { Room, type RoomClient } from "./room.js";
import type { Store } from "./store.js";

export interface RateLimits {
  /** Pushes per second (sustained) and burst, per connection. */
  readonly pushesPerSec: number;
  readonly pushBurst: number;
  readonly presencePerSec: number;
  readonly historyPerSec: number;
}

export const DEFAULT_LIMITS: RateLimits = { pushesPerSec: 200, pushBurst: 400, presencePerSec: 60, historyPerSec: 20 };

export interface SyncServerOptions {
  readonly store: Store;
  /** Connects instances: without one, this server must be the only one for its documents. */
  readonly bus?: Bus;
  /** When set, every HELLO must carry a valid token (see auth.ts). */
  readonly authSecret?: string;
  /**
   * Accounts (see accounts.ts): decides each connection's role from its signed-in user and
   * the board's access rules. A valid signed token, when one is sent, still wins.
   */
  readonly authorize?: (docId: string, req: import("node:http").IncomingMessage) => Promise<{ readonly role: Role; readonly userId?: string } | { readonly denied: string }>;
  readonly limits?: RateLimits;
  readonly port?: number;
  readonly host?: string;
  /** Also serve the built web app from this folder (same origin as sync). */
  readonly staticDir?: string;
  /** Extra HTTP routes (hosted AI, ICE servers): return true when handled. */
  readonly routes?: ReadonlyArray<(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => boolean>;
  /** Reject ops stamped further than this in the future (protects every HLC). */
  readonly maxDriftMs?: number;
  readonly maxPayloadBytes?: number;
  readonly now?: () => number;
  /** Write a snapshot of the merged state every N deltas. */
  readonly snapshotEvery?: number;
  /** Catch a client up with a snapshot only if it's at least this many deltas behind it. */
  readonly snapshotMinGap?: number;
  /** Evict an idle room (and unsubscribe from the bus) this many ms after its last client leaves. */
  readonly roomIdleMs?: number;
  /** How long a device lease stays active while offline before GC may advance past it. */
  readonly leaseTtlMs?: number;
  /** Run GC on every open document this often (ms). Off when unset. */
  readonly gcIntervalMs?: number;
}

export interface SyncStats {
  connections: number;
  pushes: number;
  duplicates: number;
  rejected: number;
  rateLimited: number;
  unauthorized: number;
  snapshotsWritten: number;
  snapshotsSent: number;
  historyServed: number;
  fromBus: number;
  /** Store transactions used for appends (pushes / batches = average group-commit size). */
  batches: number;
}

export interface GcRunResult {
  readonly compactedAt: number;
  readonly treeOpsCollected: number;
  readonly tombstonesCollected: number;
  readonly shapesPurged: number;
}

export interface SyncServer {
  readonly port: number;
  readonly stats: SyncStats;
  /** Number of active rooms currently loaded in memory. */
  roomCount(): number;
  /** Re-check everyone on `docId` after its access rules changed (accounts). */
  refreshAccess(docId: string): void;
  /** Run causal-stability GC for `docId` across active device leases. */
  runGc(docId: string): Promise<GcRunResult>;
  /** Ordering diagnostics summed over rooms: deltas that arrived out of order, gaps filled from the store. */
  ordering(): { outOfOrder: number; gapFills: number };
  close(): Promise<void>;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Presence is a name, a color, a point and a capped selection: a few KB at most. */
const MAX_PRESENCE_BYTES = 16 * 1024;
/** An SDP offer is a few KB; leave room for big ones (many codecs, many candidates). */
const MAX_SIGNAL_BYTES = 64 * 1024;

class Connection implements RoomClient {
  room: Room | undefined;
  clientId = "";
  role: Role = "editor";
  /** Signed-in user, when accounts are on and this browser has a session. */
  userId: string | undefined;
  /** While the HELLO's access check runs, later messages wait here (in order). */
  gate: Promise<void> | undefined;
  presence: Uint8Array | undefined;
  readonly pushes: TokenBucket;
  readonly presenceBucket: TokenBucket;
  readonly historyBucket: TokenBucket;
  readonly signalBucket: TokenBucket;
  /** Pushes waiting for rate-limit tokens, processed in arrival order. */
  pushChain: Promise<void> = Promise.resolve();
  queuedPushes = 0;

  constructor(
    readonly socket: WebSocket,
    limits: RateLimits,
    readonly req?: import("node:http").IncomingMessage,
  ) {
    this.pushes = new TokenBucket(limits.pushesPerSec, limits.pushBurst);
    this.presenceBucket = new TokenBucket(limits.presencePerSec, limits.presencePerSec);
    this.historyBucket = new TokenBucket(limits.historyPerSec, limits.historyPerSec);
    // Call setup is bursty (an offer plus a dozen ICE candidates) but rare.
    this.signalBucket = new TokenBucket(limits.presencePerSec, limits.presencePerSec * 4);
  }

  send(message: ServerMessage): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(encodeServerMessage(message));
  }

  sendRaw(bytes: Uint8Array): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(bytes);
  }

  /** Fatal: the client stops reconnecting (bad credentials, forged data, ...). */
  reject(message: string): void {
    this.send({ type: "error", fatal: true, message });
    this.socket.close(4400, message.slice(0, 120));
  }

  /** Not fatal: the client backs off, reconnects and resends its outbox. */
  slowDown(): void {
    this.send({ type: "error", fatal: false, message: "rate limit: slow down" });
    this.socket.close(4429, "rate limited");
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export async function startSyncServer(options: SyncServerOptions): Promise<SyncServer> {
  const { store, bus, authSecret, authorize } = options;
  const limits = options.limits ?? DEFAULT_LIMITS;
  const maxDriftMs = options.maxDriftMs ?? 60_000;
  const now = options.now ?? Date.now;
  const rooms = new Map<string, Room>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const snapshotEvery = options.snapshotEvery ?? 500;
  const snapshotMinGap = options.snapshotMinGap ?? 50;
  const roomIdleMs = options.roomIdleMs ?? 30_000;
  const leaseTtlMs = options.leaseTtlMs ?? 7 * 24 * 3600 * 1000;
  const stats: SyncStats = {
    connections: 0,
    pushes: 0,
    duplicates: 0,
    rejected: 0,
    rateLimited: 0,
    unauthorized: 0,
    snapshotsWritten: 0,
    snapshotsSent: 0,
    historyServed: 0,
    fromBus: 0,
    batches: 0,
  };

  const serveStatic = options.staticDir ? staticHandler(options.staticDir) : undefined;
  const http = createServer((req, res) => {
    if (req.url === "/health") {
      const memory = process.memoryUsage();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          store: store.kind,
          instance: bus?.instanceId ?? "standalone",
          rooms: rooms.size,
          clients: [...rooms.values()].reduce((n, room) => n + room.clients.size, 0),
          rssMb: Math.round(memory.rss / 1e6),
          ...stats,
        }),
      );
      return;
    }
    if (req.url === "/share") {
      handleShare(req, res);
      return;
    }
    for (const route of options.routes ?? []) if (route(req, res)) return;
    if (serveStatic) {
      void serveStatic(req, res);
      return;
    }
    res.writeHead(404).end();
  });

  /**
   * POST /share {docId, token, role} → a fresh token for that document and role.
   * Only an EDITOR of the document may mint links, and a share link never grants more
   * than the caller has. Without AUTH_SECRET the server is open, so links need no token.
   */
  function handleShare(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST" };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors).end();
      return;
    }
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { ...cors, "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") return reply(405, { error: "POST only" });
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
      if (raw.length > 4_096) req.destroy();
    });
    req.on("end", () => {
      let body: { docId?: unknown; token?: unknown; role?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return reply(400, { error: "bad JSON" });
      }
      const { docId, token, role } = body;
      if (typeof docId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(docId)) return reply(400, { error: "bad docId" });
      if (role !== "viewer" && role !== "editor") return reply(400, { error: "role must be viewer or editor" });
      if (!authSecret) return reply(200, { auth: false });
      const claims = typeof token === "string" ? verifyToken(authSecret, token, docId, now()) : "missing token";
      if (typeof claims === "string") return reply(403, { error: claims });
      if (claims.role !== "editor") return reply(403, { error: "only editors can share" });
      const exp = Math.min(claims.exp, Math.floor(now() / 1000) + 30 * 24 * 3600);
      reply(200, { auth: true, token: signToken(authSecret, { doc: docId, sub: `${claims.sub}/share`, role, exp }) });
    });
  }
  // The GC coordinator: compact every open document on a timer (one at a time, each inside
  // its room queue, so it never races deliveries).
  let gcRunning = false;
  const gcTimer = options.gcIntervalMs
    ? setInterval(() => {
        if (gcRunning) return;
        gcRunning = true;
        void (async () => {
          for (const docId of [...rooms.keys()]) {
            try {
              await runGc(docId);
            } catch (error) {
              console.error(`gc ${docId}:`, error);
            }
          }
        })().finally(() => (gcRunning = false));
      }, options.gcIntervalMs)
    : undefined;
  gcTimer?.unref();

  const wss = new WebSocketServer({ server: http, maxPayload: options.maxPayloadBytes ?? 16 * 1024 * 1024 });

  // --- rooms + bus ---------------------------------------------------------

  function onBus(room: Room, message: BusMessage): void {
    switch (message.kind) {
      case "delta":
        stats.fromBus += 1;
        void room.run(() => room.offer(message.seq, message.delta));
        return;
      case "presence": {
        room.remotePresence.set(message.clientId, message.payload);
        const relay = encodeServerMessage({ type: "presence", clientId: message.clientId, payload: message.payload });
        for (const client of room.clients) client.sendRaw(relay);
        return;
      }
      case "leave": {
        room.remotePresence.delete(message.clientId);
        room.remoteRoles.delete(message.clientId);
        const relay = encodeServerMessage({ type: "leave", clientId: message.clientId });
        for (const client of room.clients) client.sendRaw(relay);
        return;
      }
      case "role": {
        room.remoteRoles.set(message.clientId, message.readOnly);
        const relay = encodeServerMessage({ type: "peerRole", clientId: message.clientId, readOnly: message.readOnly });
        for (const client of room.clients) client.sendRaw(relay);
        return;
      }
      case "signal": {
        const relay = encodeServerMessage({ type: "signal", from: message.from, payload: message.payload });
        for (const client of room.clients) if (client.clientId === message.to) client.sendRaw(relay);
        return;
      }
      case "who":
        for (const client of room.clients) {
          bus?.publish(room.docId, { kind: "role", clientId: client.clientId, readOnly: client.role === "viewer" });
          if (client.presence) bus?.publish(room.docId, { kind: "presence", clientId: client.clientId, payload: client.presence });
        }
    }
  }

  function cancelEviction(docId: string): void {
    const timer = idleTimers.get(docId);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(docId);
    }
  }

  function scheduleEviction(room: Room): void {
    if (roomIdleMs <= 0) return;
    cancelEviction(room.docId);
    const timer = setTimeout(() => {
      idleTimers.delete(room.docId);
      if (room.clients.size > 0 || appendQueues.has(room) || rooms.get(room.docId) !== room) return;
      rooms.delete(room.docId);
      room.close();
      void bus?.unsubscribe(room.docId);
    }, roomIdleMs);
    timer.unref();
    idleTimers.set(room.docId, timer);
  }

  function roomFor(docId: string): Room {
    cancelEviction(docId);
    let room = rooms.get(docId);
    if (!room) {
      room = new Room(
        docId,
        store,
        async (created) => {
          if (!bus) return;
          await bus.subscribe(docId, (message) => onBus(created, message));
          bus.publish(docId, { kind: "who" }); // learn who's connected elsewhere
        },
        // Only needed when other instances append too (a lone server sees every append).
        { tailCheck: bus !== undefined },
      );
      rooms.set(docId, room);
    }
    return room;
  }

  // --- handlers --------------------------------------------------------------

  function hello(conn: Connection, message: Extract<ClientMessage, { type: "hello" }>): void {
    if (conn.room) return conn.reject("hello sent twice");
    if (message.version !== PROTOCOL_VERSION) return conn.reject(`unsupported protocol version ${message.version}`);
    if (!ID_PATTERN.test(message.docId)) return conn.reject("invalid document id");
    if (!ID_PATTERN.test(message.clientId)) return conn.reject("invalid client id");
    if (authSecret && (message.token || !authorize)) {
      const claims = verifyToken(authSecret, message.token, message.docId, now());
      if (typeof claims === "string") {
        stats.unauthorized += 1;
        return conn.reject(`unauthorized: ${claims}`);
      }
      conn.role = claims.role;
    } else if (authorize && conn.req) {
      const req = conn.req;
      conn.gate = authorize(message.docId, req).then(
        (result) => {
          if ("denied" in result) {
            stats.unauthorized += 1;
            return conn.reject(result.denied);
          }
          conn.role = result.role;
          conn.userId = result.userId;
          join(conn, message);
        },
        () => conn.reject("couldn't check access: try again"),
      );
      return;
    }
    join(conn, message);
  }

  function join(conn: Connection, message: Extract<ClientMessage, { type: "hello" }>): void {
    if (conn.socket.readyState !== conn.socket.OPEN) return;
    const room = roomFor(message.docId);
    conn.room = room;
    conn.clientId = message.clientId;
    // Inside the room queue: backlog up to `delivered`, then join the ordered stream.
    // Nothing can be delivered in between, so the client neither misses nor repeats a seq.
    void room.run(async () => {
      // Is this an encrypted board? The log says so (its newest delta is either ciphertext
      // or not), not whoever happens to connect first after a restart or eviction.
      if (!room.privacyKnown) {
        const head = await store.head(room.docId);
        const [latest] = head > 0 ? await store.readSince(room.docId, head - 1, head) : [];
        if (latest) {
          room.isPrivate = isEncryptedDelta(latest.delta);
          room.privacyKnown = true;
        }
      }
      if (message.privateBoard && !room.isPrivate) {
        if (room.privacyKnown || room.clients.size > 0) {
          conn.room = undefined;
          return conn.reject("this board is not encrypted: open it with its normal link");
        }
        room.isPrivate = true;
      } else if (!message.privateBoard && room.isPrivate) {
        conn.room = undefined;
        return conn.reject("this is an encrypted private board: open it with its full link, including the #k= key");
      }
      const gcFloor = await store.gcFloor(room.docId);
      const existingLease = await store.getLease(room.docId, conn.clientId);
      const expired = message.since > 0 && (message.since < gcFloor || (existingLease !== undefined && existingLease.expiresAt <= now()));
      let from = message.since;
      if (expired) {
        conn.send({ type: "resetRequired", head: room.delivered });
        from = 0;
      }
      // Far behind (or brand new, or lease expired)? Send the latest snapshot as one big delta, then only
      // the tail after it. A snapshot is just the merge of everything up to its seq, so to
      // the client it's an ordinary (idempotent) delta with serverSeq = snapshot.seq.
      const snapshot = await store.snapshot(room.docId, room.delivered);
      if (snapshot && (expired || snapshot.seq - from >= snapshotMinGap)) {
        conn.send({ type: "delta", serverSeq: snapshot.seq, delta: snapshot.state });
        stats.snapshotsSent += 1;
        from = snapshot.seq;
      }
      if (from < room.delivered) {
        for (const entry of await store.readSince(room.docId, from, room.delivered)) {
          conn.send({ type: "delta", serverSeq: entry.seq, delta: entry.delta });
        }
      }
      await recordLease(room.docId, conn.clientId, room.delivered);
      room.clients.add(conn);
      const joinReadOnly = conn.role === "viewer";
      conn.send({ type: "welcome", head: room.delivered, readOnly: joinReadOnly });
      // Attest everyone's role to the joiner, and broadcast the joiner's role to everyone else.
      const joinRoleMsg = encodeServerMessage({ type: "peerRole", clientId: conn.clientId, readOnly: joinReadOnly });
      for (const other of room.clients) {
        if (other === conn) continue;
        conn.send({ type: "peerRole", clientId: other.clientId, readOnly: other.role === "viewer" });
        other.sendRaw(joinRoleMsg);
        if (other.presence) conn.send({ type: "presence", clientId: other.clientId, payload: other.presence });
      }
      for (const [clientId, readOnly] of room.remoteRoles) conn.send({ type: "peerRole", clientId, readOnly });
      for (const [clientId, payload] of room.remotePresence) conn.send({ type: "presence", clientId, payload });
      bus?.publish(room.docId, { kind: "role", clientId: conn.clientId, readOnly: joinReadOnly });
    });
  }

  /**
   * Presence is relayed, never stored or ordered with deltas: it's ephemeral and only the
   * latest value matters. The server doesn't decode it; clients decode defensively.
   */
  function presence(conn: Connection, payload: Uint8Array): void {
    const room = conn.room;
    if (!room) return conn.reject("presence before hello");
    if (payload.length > MAX_PRESENCE_BYTES) return conn.reject("presence too large");
    if (!conn.presenceBucket.take()) return; // latest-wins data: dropping extras is fine
    conn.presence = payload;
    const relay = encodeServerMessage({ type: "presence", clientId: conn.clientId, payload });
    for (const other of room.clients) if (other !== conn) other.sendRaw(relay);
    bus?.publish(room.docId, { kind: "presence", clientId: conn.clientId, payload });
  }

  /**
   * Signals go to exactly one client: on this instance if it's here, else over the bus.
   * Like presence they're opaque to the server, never stored, and dropped if nobody has
   * that id. The sender can't pick an arbitrary "from": it's always its own id.
   */
  function signal(conn: Connection, to: string, payload: Uint8Array): void {
    const room = conn.room;
    if (!room) return conn.reject("signal before hello");
    if (payload.length > MAX_SIGNAL_BYTES) return conn.reject("signal too large");
    if (!conn.signalBucket.take()) return;
    const relay = encodeServerMessage({ type: "signal", from: conn.clientId, payload });
    let local = false;
    for (const other of room.clients) {
      if (other !== conn && other.clientId === to) {
        other.sendRaw(relay);
        local = true;
      }
    }
    if (!local) bus?.publish(room.docId, { kind: "signal", from: conn.clientId, to, payload });
  }

  function leave(conn: Connection): void {
    const room = conn.room;
    if (!room) return;
    room.clients.delete(conn);
    if (room.clients.size === 0) scheduleEviction(room);
    if (!conn.clientId) return;
    const relay = encodeServerMessage({ type: "leave", clientId: conn.clientId });
    for (const other of room.clients) other.sendRaw(relay);
    bus?.publish(room.docId, { kind: "leave", clientId: conn.clientId });
  }

  /** Validate untrusted bytes before they reach the log. Returns an error message or undefined. */
  function validate(conn: Connection, deltaBytes: Uint8Array): string | undefined {
    if (conn.room?.isPrivate) {
      return isEncryptedDelta(deltaBytes) ? undefined : "expected encrypted TE2E delta";
    }
    let decoded;
    try {
      decoded = decodeDelta(deltaBytes);
    } catch (error) {
      return error instanceof DecodeError ? `malformed delta: ${error.message}` : "malformed delta";
    }
    const timestamps = timestampsOf(decoded);
    const limit = now() + maxDriftMs;
    for (const ts of timestamps) {
      // A client may only author ops as itself — no forging other replicas' edits.
      if (ts.replica !== conn.clientId) return "delta contains ops from another replica";
      // A timestamp far in the future would drag every client's HLC forward forever.
      if (ts.wall > limit) return "timestamp too far in the future (check the device clock)";
    }
    for (const replica of textAuthorReplicasOf(decoded)) {
      if (replica !== conn.clientId) return "delta contains text ops from another replica";
    }
    return undefined;
  }

  function push(conn: Connection, message: Extract<ClientMessage, { type: "push" }>): void {
    const room = conn.room;
    if (!room) return conn.reject("push before hello");
    if (conn.role === "viewer") {
      stats.unauthorized += 1;
      return conn.reject("read-only access: this token can't edit");
    }
    const problem = validate(conn, message.delta);
    if (problem) {
      stats.rejected += 1;
      return conn.reject(problem);
    }
    // Rate limiting is BACKPRESSURE: over-limit pushes wait (in order) for tokens rather
    // than being dropped, because a dropped push stays in the client's outbox and comes
    // back on reconnect. Rejecting caused a livelock: resends were duplicates that ate
    // the budget before anything new got through. Only a client queueing far more than an
    // honest one ever can (its in-flight window is 64) is disconnected.
    if (conn.queuedPushes >= Math.max(limits.pushBurst * 2, 128)) {
      stats.rateLimited += 1;
      return conn.slowDown();
    }
    conn.queuedPushes += 1;
    if (conn.pushes.available() < 1) stats.rateLimited += 1; // this one will have to wait
    conn.pushChain = conn.pushChain.then(async () => {
      await conn.pushes.acquire();
      conn.queuedPushes -= 1;
      enqueueAppend(conn, room, message);
    });
  }

  /**
   * Group commit. Pushes queue per room; one room task appends everything queued so far
   * in a single store transaction. While that transaction runs, new pushes collect for
   * the next one, so the batch size grows with load on its own.
   */
  const appendQueues = new Map<Room, Array<{ conn: Connection; clientSeq: number; delta: Uint8Array }>>();

  function enqueueAppend(conn: Connection, room: Room, message: Extract<ClientMessage, { type: "push" }>): void {
    let queue = appendQueues.get(room);
    if (!queue) {
      queue = [];
      appendQueues.set(room, queue);
      void room.run(() => drainAppends(room));
    }
    queue.push({ conn, clientSeq: message.clientSeq, delta: message.delta });
  }

  async function drainAppends(room: Room): Promise<void> {
    const batch = appendQueues.get(room) ?? [];
    appendQueues.delete(room); // pushes arriving from now on start the next batch
    const results = await store.appendBatch(
      room.docId,
      batch.map((item) => ({ clientId: item.conn.clientId, clientSeq: item.clientSeq, delta: item.delta })),
    );
    stats.batches += 1;
    let snapshotAt: number | undefined;
    results.forEach((result, i) => {
      const item = batch[i];
      if (!item) return;
      if (result === "duplicate") {
        // Everything up to `delivered` has gone out on this connection, so acking there
        // can't make the client skip a delta.
        stats.duplicates += 1;
        item.conn.send({ type: "ack", clientSeq: item.clientSeq, serverSeq: room.delivered });
        return;
      }
      stats.pushes += 1;
      bus?.publish(room.docId, { kind: "delta", seq: result, delta: item.delta });
      room.offer(result, item.delta, { client: item.conn, clientSeq: item.clientSeq });
      if (result % snapshotEvery === 0 && !room.isPrivate) snapshotAt = result;
    });
    // Snapshots and leases are bookkeeping, not delivery: they run behind the room queue
    // (see `background`) so the next batch of edits never waits on them.
    if (snapshotAt !== undefined) queueSnapshot(room.docId, snapshotAt);
    // Only advance leases for clients in this batch who pushed/acked; offline or other clients
    // keep their last-known cursor until they ACK or reconnect.
    results.forEach((result, i) => {
      const item = batch[i];
      if (item && typeof result === "number") queueLease(room.docId, item.conn.clientId, result);
    });
  }

  /**
   * Per-document background bookkeeping, run one job at a time and coalesced: a device
   * dragging for a second queues one lease write (its latest cursor), not twenty, and only
   * the newest snapshot point. Edits are relayed as soon as they're stored; this follows.
   */
  interface Background {
    leases: Map<string, number>;
    snapshotAt: number | undefined;
    running: Promise<void> | undefined;
  }
  const background = new Map<string, Background>();

  function backgroundFor(docId: string): Background {
    let work = background.get(docId);
    if (!work) {
      work = { leases: new Map(), snapshotAt: undefined, running: undefined };
      background.set(docId, work);
    }
    return work;
  }

  function queueLease(docId: string, clientId: string, seq: number): void {
    const work = backgroundFor(docId);
    work.leases.set(clientId, Math.max(work.leases.get(clientId) ?? 0, seq));
    runBackground(docId, work);
  }

  function queueSnapshot(docId: string, seq: number): void {
    const work = backgroundFor(docId);
    work.snapshotAt = Math.max(work.snapshotAt ?? 0, seq);
    runBackground(docId, work);
  }

  function runBackground(docId: string, work: Background): void {
    if (work.running) return;
    work.running = (async () => {
      while (work.snapshotAt !== undefined || work.leases.size > 0) {
        const snapshotAt = work.snapshotAt;
        work.snapshotAt = undefined;
        const leases = [...work.leases];
        work.leases.clear();
        try {
          if (snapshotAt !== undefined) {
            await store.putSnapshot(docId, { seq: snapshotAt, state: await stateAt(docId, snapshotAt) });
            stats.snapshotsWritten += 1;
          }
          for (const [clientId, seq] of leases) await recordLease(docId, clientId, seq);
        } catch (error) {
          console.error(`background ${docId}:`, error);
        }
      }
    })().finally(() => {
      work.running = undefined;
      if (work.leases.size === 0 && work.snapshotAt === undefined) background.delete(docId);
    });
  }

  /** Wait until a document's queued snapshot and lease writes are stored. */
  async function settled(docId: string): Promise<void> {
    while (background.get(docId)?.running) await background.get(docId)?.running;
  }

  async function vectorAt(docId: string, seq: number): Promise<VersionVector> {
    const vv = new VersionVector();
    if (seq <= 0 || rooms.get(docId)?.isPrivate) return vv;
    const snapshot = await store.snapshot(docId, seq);
    if (snapshot) {
      for (const ts of timestampsOf(decodeDelta(snapshot.state))) vv.observe(ts);
    }
    for (const entry of await store.readSince(docId, snapshot?.seq ?? 0, seq)) {
      for (const ts of timestampsOf(decodeDelta(entry.delta))) vv.observe(ts);
    }
    return vv;
  }

  async function recordLease(docId: string, clientId: string, cursor: number): Promise<void> {
    if (!clientId) return;
    const vv = await vectorAt(docId, cursor);
    await store.upsertLease({
      docId,
      clientId,
      cursor,
      vector: [...vv.entries],
      expiresAt: now() + leaseTtlMs,
    });
  }

  /** Is this an encrypted board? Known rooms say so; otherwise the stored log does. */
  async function isPrivateDoc(docId: string): Promise<boolean> {
    const room = rooms.get(docId);
    if (room?.privacyKnown || room?.isPrivate) return room.isPrivate;
    const head = await store.head(docId);
    const [latest] = head > 0 ? await store.readSince(docId, head - 1, head) : [];
    return latest ? isEncryptedDelta(latest.delta) : false;
  }

  async function runGc(docId: string): Promise<GcRunResult> {
    await settled(docId); // GC reads leases: include the newest ones
    const room = rooms.get(docId);
    // The server can't read an encrypted board, so it can't compact it either.
    if (await isPrivateDoc(docId)) {
      return { compactedAt: await store.gcFloor(docId), treeOpsCollected: 0, tombstonesCollected: 0, shapesPurged: 0 };
    }
    const task = async (): Promise<GcRunResult> => {
      // Refresh leases for currently connected clients before evaluating the horizon.
      if (room) {
        for (const client of room.clients) {
          await recordLease(docId, client.clientId, room.delivered);
        }
      }
      const active = await store.activeLeases(docId, now());
      if (active.length === 0) {
        return { compactedAt: await store.gcFloor(docId), treeOpsCollected: 0, tombstonesCollected: 0, shapesPurged: 0 };
      }
      const minCursor = Math.min(...active.map((l) => l.cursor));
      if (minCursor <= 0) {
        return { compactedAt: 0, treeOpsCollected: 0, tombstonesCollected: 0, shapesPurged: 0 };
      }
      const horizon = VersionVector.stableHorizon(active.map((l) => new VersionVector(l.vector)));
      const doc = new CanvasDocument("server-gc");
      const snapshot = await store.snapshot(docId, minCursor);
      if (snapshot) doc.merge(decodeDelta(snapshot.state));
      for (const entry of await store.readSince(docId, snapshot?.seq ?? 0, minCursor)) {
        doc.merge(decodeDelta(entry.delta));
      }
      const gcStats = doc.gc(horizon);
      await store.putSnapshot(docId, { seq: minCursor, state: encodeDelta(doc.state) });
      await store.setGcFloor(docId, minCursor);
      stats.snapshotsWritten += 1;
      return { compactedAt: minCursor, ...gcStats };
    };

    if (room) {
      let res: GcRunResult = { compactedAt: 0, treeOpsCollected: 0, tombstonesCollected: 0, shapesPurged: 0 };
      await room.run(async () => {
        res = await task();
      });
      return res;
    }
    return task();
  }

  /**
   * The merged document at `seq`: nearest snapshot at or before it, plus a replay of
   * the deltas after it. At most `snapshotEvery` deltas are replayed.
   */
  async function stateAt(docId: string, seq: number): Promise<Uint8Array> {
    const doc = new CanvasDocument("server"); // never writes, only merges
    const snapshot = await store.snapshot(docId, seq);
    if (snapshot) doc.merge(decodeDelta(snapshot.state));
    for (const entry of await store.readSince(docId, snapshot?.seq ?? 0, seq)) doc.merge(decodeDelta(entry.delta));
    return encodeDelta(doc.state);
  }

  function history(conn: Connection, message: Extract<ClientMessage, { type: "history" }>): void {
    const room = conn.room;
    if (!room) return conn.reject("history before hello");
    if (room.isPrivate) {
      conn.send({ type: "error", fatal: false, message: "history is disabled on private encrypted boards" });
      return;
    }
    if (!conn.historyBucket.take()) {
      stats.rateLimited += 1;
      return; // the client's request fails when it disconnects/retries; the UI asks again
    }
    void room.run(async () => {
      const head = room.delivered;
      const at = Math.min(message.at, head);
      conn.send({ type: "history", requestId: message.requestId, at, head, state: await stateAt(room.docId, at) });
      stats.historyServed += 1;
    });
  }

  wss.on("connection", (socket, req) => {
    stats.connections += 1;
    const conn = new Connection(socket, limits, req);
    socket.on("message", (data, isBinary) => {
      if (!isBinary) return conn.reject("binary frames only");
      let message: ClientMessage;
      try {
        message = decodeClientMessage(toBytes(data));
      } catch {
        stats.rejected += 1;
        return conn.reject("malformed message");
      }
      // Messages that arrive while the HELLO's access check runs keep their order.
      if (conn.gate) {
        conn.gate = conn.gate.then(() => dispatch(conn, message));
        return;
      }
      dispatch(conn, message);
    });
    socket.on("close", () => leave(conn));
    socket.on("error", () => socket.terminate());
  });

  function dispatch(conn: Connection, message: ClientMessage): void {
    if (conn.socket.readyState !== conn.socket.OPEN) return;
    {
      if (message.type === "hello") hello(conn, message);
      else if (message.type === "push") push(conn, message);
      else if (message.type === "history") history(conn, message);
      else if (message.type === "signal") signal(conn, message.to, message.payload);
      else presence(conn, message.payload);
    }
  }

  /**
   * After a board's access rules change: anyone who may no longer open it is turned away,
   * and anyone whose role changed is asked to reconnect (and gets the new role on HELLO).
   */
  function refreshAccess(docId: string): void {
    const room = rooms.get(docId);
    if (!room || !authorize) return;
    for (const client of room.clients) {
      const conn = client as Connection;
      if (!conn.req) continue;
      void authorize(docId, conn.req).then(
        (result) => {
          if ("denied" in result) conn.reject(result.denied);
          else if (result.role !== conn.role) {
            conn.send({ type: "error", fatal: false, message: "your access to this board changed" });
            conn.socket.close(4401, "access changed");
          }
        },
        () => {},
      );
    }
  }

  // No host by default: Node then listens on "::" (dual-stack), so both 127.0.0.1 and
  // ::1 work. Browsers resolve "localhost" to ::1 first; binding 0.0.0.0 broke that.
  await new Promise<void>((resolve) => {
    if (options.host === undefined) http.listen(options.port ?? 0, resolve);
    else http.listen(options.port ?? 0, options.host, resolve);
  });
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    port,
    stats,
    roomCount: () => rooms.size,
    refreshAccess,
    runGc,
    ordering: () =>
      [...rooms.values()].reduce(
        (sum, room) => ({ outOfOrder: sum.outOfOrder + room.stats.outOfOrder, gapFills: sum.gapFills + room.stats.gapFills }),
        { outOfOrder: 0, gapFills: 0 },
      ),
    close: async () => {
      clearInterval(gcTimer);
      for (const timer of idleTimers.values()) clearTimeout(timer);
      idleTimers.clear();
      for (const client of wss.clients) client.terminate();
      // Let queued snapshot/lease writes land before the store goes away.
      await Promise.all([...background.keys()].map((docId) => settled(docId)));
      for (const room of rooms.values()) {
        room.close();
        await bus?.unsubscribe(room.docId);
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
