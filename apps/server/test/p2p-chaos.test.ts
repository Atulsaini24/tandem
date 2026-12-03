import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { CanvasDocument, type ShapeProps } from "@canvas/doc";
import { SimulatedPeerMesh, SyncClient, encodeDelta } from "@canvas/sync";
import { signToken } from "../src/auth.js";
import { MemoryBusHub } from "../src/bus.js";
import { startSyncServer } from "../src/server.js";
import { MemoryStore } from "../src/store.js";

const rect = (x = 0): ShapeProps => ({ kind: "rect", x, y: 0, w: 40, h: 40, fill: 0x2f63ff });

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("P2P mesh sync & network chaos", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()?.();
  });

  it("drops P2P deltas from viewers and forged replicas, and never advances server cursor on P2P delivery", async () => {
    const authSecret = "p2p-secret";
    const store = new MemoryStore();
    const server = await startSyncServer({ store, authSecret });
    cleanup.push(() => server.close());

    const mesh = new SimulatedPeerMesh();
    cleanup.push(() => mesh.close());

    const exp = Math.floor(Date.now() / 1000) + 3600;
    const docA = new CanvasDocument("alice");
    const docB = new CanvasDocument("bob");

    const alice = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "doc",
      clientId: "alice",
      token: signToken(authSecret, { doc: "doc", sub: "alice", role: "editor", exp }),
      peerTransport: mesh.connect("alice"),
      onDelta: (d) => docA.merge(d),
      minBackoffMs: 10,
      maxBackoffMs: 40,
    });
    const bob = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "doc",
      clientId: "bob",
      token: signToken(authSecret, { doc: "doc", sub: "bob", role: "editor", exp }),
      peerTransport: mesh.connect("bob"),
      onDelta: (d) => docB.merge(d),
      minBackoffMs: 10,
      maxBackoffMs: 40,
    });
    const eve = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "doc",
      clientId: "eve",
      token: signToken(authSecret, { doc: "doc", sub: "eve", role: "viewer", exp }),
      peerTransport: mesh.connect("eve"),
      onDelta: () => undefined,
      minBackoffMs: 10,
      maxBackoffMs: 40,
    });
    const eveRawTransport = mesh.connect("eve");
    cleanup.push(() => {
      alice.stop();
      bob.stop();
      eve.stop();
    });

    alice.start();
    bob.start();
    eve.start();
    await until(
      () => alice.status === "online" && bob.status === "online" && eve.status === "online" && alice.isPeerEditor("bob") && !alice.isPeerEditor("eve"),
      "all online with server-attested roles",
    );

    // 1. Viewer Eve tries to inject a P2P delta: Alice and Bob must reject it
    const eveDoc = new CanvasDocument("eve");
    eveRawTransport.broadcast(encodeDelta(eveDoc.createShapes([{ id: "hacked", props: rect() }])));
    expect(alice.stats.p2pRejected).toBe(1);
    expect(bob.stats.p2pRejected).toBe(1);
    expect(docA.shape("hacked")).toBeUndefined();

    // 2. Editor Alice tries to forge a P2P delta authored as "bob": Bob must reject it
    const aliceRaw = mesh.connect("alice");
    const forgedDoc = new CanvasDocument("bob");
    aliceRaw.broadcast(encodeDelta(forgedDoc.createShapes([{ id: "forged", props: rect() }])));
    expect(bob.stats.p2pRejected).toBe(2);
    expect(docB.shape("forged")).toBeUndefined();

    // 3. Legitimate P2P delta from Alice reaches Bob immediately WITHOUT moving Bob's cursor
    const cursorBefore = bob.cursor;
    const delta = docA.createShapes([{ id: "fast", props: rect(77) }]);
    alice.push(delta);
    // P2P delivered synchronously before WebSocket server round-trip completes
    expect(bob.stats.p2pReceived).toBe(1);
    expect(docB.shape("fast")?.x).toBe(77);
    expect(bob.cursor).toBe(cursorBefore);

    // Server ordered delivery still arrives and advances cursor durably
    await until(() => bob.cursor >= 1 && alice.pending === 0, "server ack and cursor catchup");
    expect(bob.cursor).toBe(1);
  });

  it("GATE: network chaos — 2 instances, lossy reordering bus + lossy reordering P2P mesh + disconnects converge 100%", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            who: fc.nat({ max: 2 }),
            kind: fc.constantFrom("create", "move", "text", "delete", "toggle"),
            pick: fc.nat(),
            x: fc.integer({ min: -400, max: 400 }),
          }),
          { minLength: 10, maxLength: 30 },
        ),
        async (actions) => {
          const store = new MemoryStore();
          const hub = new MemoryBusHub(12, 0.25); // 12ms random reorder + 25% bus drops
          const mesh = new SimulatedPeerMesh({ dropRate: 0.3, maxDelayMs: 15 }); // 30% P2P drops + 15ms reorder
          const s0 = await startSyncServer({ store, bus: hub.connect("i0") });
          const s1 = await startSyncServer({ store, bus: hub.connect("i1") });

          const clients = ["c0", "c1", "c2"].map((id, i) => {
            const doc = new CanvasDocument(id);
            const server = i < 2 ? s0 : s1;
            const client = new SyncClient({
              url: `ws://127.0.0.1:${server.port}`,
              docId: "chaos",
              clientId: id,
              peerTransport: mesh.connect(id),
              onDelta: (d) => doc.merge(d),
              minBackoffMs: 10,
              maxBackoffMs: 40,
            });
            client.start();
            return { id, doc, client };
          });

          try {
            await until(() => clients.every((c) => c.client.status === "online"), "all online");
            let seq = 0;

            for (const act of actions) {
              const c = clients[act.who];
              if (!c) continue;
              if (act.kind === "toggle") {
                if (c.client.status === "offline") c.client.start();
                else c.client.stop();
                continue;
              }
              const ids = c.doc.shapes().map((s) => s.id);
              if (act.kind === "create" || ids.length === 0) {
                c.client.push(c.doc.createShapes([{ id: `s${seq++}`, props: rect(act.x) }]));
              } else {
                const target = ids[act.pick % ids.length];
                if (!target) continue;
                if (act.kind === "move") c.client.push(c.doc.updateShapes([{ id: target, patch: { x: act.x } }]));
                else if (act.kind === "text") c.client.push(c.doc.editLabel(target, { index: 0, deleteCount: 0, insert: "x" }));
                else c.client.push(c.doc.deleteShapes([target]));
              }
            }

            for (const c of clients) c.client.start();
            await until(
              async () => {
                const head = await store.head("chaos");
                return clients.every((c) => c.client.status === "online" && c.client.pending === 0 && c.client.cursor === head);
              },
              "all clients caught up to store head",
              8_000,
            );

            // Wait one extra tick for any delayed in-flight P2P packets before comparing final states
            await new Promise((resolve) => setTimeout(resolve, 30));
            const expected = clients[0]?.doc.shapes();
            for (const c of clients) expect(c.doc.shapes()).toEqual(expected);
          } finally {
            for (const c of clients) c.client.stop();
            mesh.close();
            await s0.close();
            await s1.close();
          }
        },
      ),
      { numRuns: 10 },
    );
  });
});
