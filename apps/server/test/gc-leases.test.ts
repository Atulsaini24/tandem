import { afterEach, describe, expect, it } from "vitest";
import type { ShapeProps } from "@canvas/doc";
import { OfflineReplica } from "@canvas/sync/offline";
import { startSyncServer } from "../src/server.js";
import { MemoryStore } from "../src/store.js";

const rect = (x = 0): ShapeProps => ({ kind: "rect", x, y: 0, w: 40, h: 40, fill: 0x2f63ff });

async function until(check: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("GC coordinator with device leases & RESET_REQUIRED", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()?.();
  });

  it("blocks GC while an offline lease is active, compacts once expired, and cleanly rebases returning client via RESET_REQUIRED", async () => {
    const base = Date.now();
    let clock = base;
    const store = new MemoryStore();
    const server = await startSyncServer({
      store,
      now: () => clock,
      leaseTtlMs: 500,
      snapshotMinGap: 100, // high gap to verify expired client still gets compacted snapshot!
    });
    cleanup.push(() => server.close());

    const alice = await OfflineReplica.open({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "doc",
      newReplicaId: () => "alice",
      minBackoffMs: 10,
      maxBackoffMs: 30,
    });
    const bob = await OfflineReplica.open({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "doc",
      newReplicaId: () => "bob",
      minBackoffMs: 10,
      maxBackoffMs: 30,
    });
    cleanup.push(() => {
      alice.stop();
      bob.stop();
    });

    alice.start();
    bob.start();
    await until(() => alice.sync.status === "online" && bob.sync.status === "online", "both online");

    // 1. Create two shapes; both replicas see them
    bob.commit(bob.doc.createShapes([{ id: "s1", props: rect(10) }, { id: "s2", props: rect(20) }]));
    await until(() => alice.doc.shape("s2") !== undefined && bob.sync.pending === 0, "both see s1 and s2");

    // 2. Alice goes offline with an active lease; Bob deletes s1 and creates s3
    alice.stop();
    await new Promise((resolve) => setTimeout(resolve, 30)); // let server process Alice's socket close
    bob.commit(bob.doc.deleteShapes(["s1"]));
    bob.commit(bob.doc.createShapes([{ id: "s3", props: rect(30) }]));
    await until(() => bob.sync.pending === 0, "bob synced");

    // 3. While Alice's lease is still active (clock = base + 200 < base + 500), GC cannot advance past Alice's cursor (0)
    clock = base + 200;
    const gcWhileActive = await server.runGc("doc");
    expect(gcWhileActive.compactedAt).toBe(0);
    expect(gcWhileActive.shapesPurged).toBe(0);

    // 4. Advance clock past Alice's lease expiry (base + 500+); Bob refreshes and GC compacts & purges s1!
    clock = base + 1_000;
    const gcAfterExpiry = await server.runGc("doc");
    expect(gcAfterExpiry.compactedAt).toBe(3);
    expect(gcAfterExpiry.shapesPurged).toBe(1);
    expect(await store.gcFloor("doc")).toBe(3);

    // 5. While still offline, Alice tries to edit the now-GC'd shape s1, modifies s2, and creates s4
    alice.commit(alice.doc.updateShapes([{ id: "s1", patch: { x: 999 } }]));
    alice.commit(alice.doc.updateShapes([{ id: "s2", patch: { x: 222 } }]));
    alice.commit(alice.doc.createShapes([{ id: "s4", props: rect(40) }]));

    // 6. Alice reconnects: receives RESET_REQUIRED, reloads fresh compacted snapshot, and rebases s2 + s4 WITHOUT resurrecting s1!
    alice.start();
    await until(() => alice.sync.status === "online" && alice.sync.pending === 0 && bob.doc.shape("s4") !== undefined, "rebased and synced");

    expect(alice.doc.shape("s1")).toBeUndefined();
    expect(bob.doc.shape("s1")).toBeUndefined();
    expect(alice.doc.shape("s2")?.x).toBe(222);
    expect(bob.doc.shape("s2")?.x).toBe(222);
    expect(alice.doc.shape("s3")?.x).toBe(30);
    expect(bob.doc.shape("s4")?.x).toBe(40);
    expect(alice.doc.shapes()).toEqual(bob.doc.shapes());
  });

  it("runs on its own timer for every open document", async () => {
    const store = new MemoryStore();
    const server = await startSyncServer({ store, gcIntervalMs: 40 });
    cleanup.push(() => server.close());
    const solo = await OfflineReplica.open({ url: `ws://127.0.0.1:${server.port}`, docId: "auto", newReplicaId: () => "solo", minBackoffMs: 10, maxBackoffMs: 30 });
    cleanup.push(() => solo.stop());
    solo.start();
    await until(() => solo.sync.status === "online", "online");
    solo.commit(solo.doc.createShapes([{ id: "a", props: rect(1) }, { id: "b", props: rect(2) }]));
    solo.commit(solo.doc.deleteShapes(["a"]));
    await until(() => solo.sync.pending === 0, "synced");
    let floor = 0;
    await until(() => {
      void store.gcFloor("auto").then((f) => (floor = f));
      return floor >= 2;
    }, "the timer compacted the document");
  });
});
