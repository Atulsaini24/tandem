import { afterEach, describe, expect, it } from "vitest";
import { CanvasDocument, type ShapeProps } from "@canvas/doc";
import {
  DecodeError,
  SimulatedPeerMesh,
  SyncClient,
  decodeDelta,
  decryptDelta,
  encodeDelta,
  encryptDelta,
  generatePrivateKey,
  importPrivateKey,
  isEncryptedDelta,
} from "@canvas/sync";
import { startSyncServer } from "../src/server.js";
import { MemoryStore } from "../src/store.js";

const rect = (x = 0, label?: string): ShapeProps => ({
  kind: "rect",
  x,
  y: 0,
  w: 80,
  h: 40,
  fill: 0x2f63ff,
  ...(label ? { label } : {}),
});

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Private E2EE boards (AES-GCM-256)", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()?.();
  });

  it("uses fresh 96-bit IVs and binds docId + clientSeq via AES-GCM AAD", async () => {
    const k1 = await importPrivateKey(generatePrivateKey());
    const k2 = await importPrivateKey(generatePrivateKey());
    const plain = encodeDelta(new CanvasDocument("a").createShapes([{ id: "s", props: rect(1, "Top Secret") }]));

    const c1 = await encryptDelta(k1, "doc-1", 1, plain);
    const c2 = await encryptDelta(k1, "doc-1", 1, plain);
    expect(c1).not.toEqual(c2); // fresh random 96-bit IV every time
    expect(isEncryptedDelta(c1)).toBe(true);
    expect(await decryptDelta(k1, "doc-1", c1)).toEqual(plain);

    // Wrong key, wrong docId (AAD), or tampered byte all fail authentication
    await expect(decryptDelta(k2, "doc-1", c1)).rejects.toThrow(DecodeError);
    await expect(decryptDelta(k1, "doc-2", c1)).rejects.toThrow(DecodeError);
    const tampered = new Uint8Array(c1);
    const last = tampered.length - 1;
    tampered[last] = (tampered[last] ?? 0) ^ 0xff;
    await expect(decryptDelta(k1, "doc-1", tampered)).rejects.toThrow(DecodeError);
  });

  it("GATE: server stores opaque ciphertext only, rejects non-private/history, and peers converge over server + P2P", async () => {
    const store = new MemoryStore();
    const server = await startSyncServer({ store });
    cleanup.push(() => server.close());

    const key = generatePrivateKey();
    const mesh = new SimulatedPeerMesh();
    cleanup.push(() => mesh.close());

    const docA = new CanvasDocument("alice");
    const docB = new CanvasDocument("bob");

    const alice = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "secret-doc",
      clientId: "alice",
      encryptionKey: key,
      peerTransport: mesh.connect("alice"),
      onDelta: (d) => docA.merge(d),
      minBackoffMs: 10,
      maxBackoffMs: 30,
    });
    const bob = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "secret-doc",
      clientId: "bob",
      encryptionKey: key,
      peerTransport: mesh.connect("bob"),
      onDelta: (d) => docB.merge(d),
      minBackoffMs: 10,
      maxBackoffMs: 30,
    });
    cleanup.push(() => {
      alice.stop();
      bob.stop();
    });

    alice.start();
    bob.start();
    await until(() => alice.status === "online" && bob.status === "online" && alice.isPeerEditor("bob"), "online");

    // 1. Standard (unencrypted) client attempting to join private room is rejected
    const plainDoc = new CanvasDocument("intruder");
    const intruder = new SyncClient({
      url: `ws://127.0.0.1:${server.port}`,
      docId: "secret-doc",
      clientId: "intruder",
      onDelta: (d) => plainDoc.merge(d),
      minBackoffMs: 10,
      maxBackoffMs: 30,
    });
    intruder.start();
    await until(() => intruder.status === "offline", "unencrypted client rejected");

    // 2. Alice pushes an encrypted shape + FugueText edit; Bob decrypts and converges
    alice.push(docA.createShapes([{ id: "n1", props: rect(55, "Confidential Plan") }]));
    await until(() => docB.shape("n1")?.label === "Confidential Plan" && alice.pending === 0, "decrypted and converged");

    // 3. Server store contains ONLY opaque TE2E ciphertext — decodeDelta fails on stored bytes!
    const stored = await store.readSince("secret-doc", 0);
    expect(stored).toHaveLength(1);
    const storedBytes = stored[0]?.delta;
    expect(storedBytes && isEncryptedDelta(storedBytes)).toBe(true);
    expect(() => decodeDelta(storedBytes ?? new Uint8Array())).toThrow(DecodeError);

    // 4. History is explicitly rejected on private encrypted boards
    await expect(alice.requestHistory(1)).rejects.toThrow("private encrypted");

    // 5. Client-side validation after decryption safely ignores malformed garbage from a key-holder without crashing
    const cryptoKey = await importPrivateKey(key);
    const garbageCipher = await encryptDelta(cryptoKey, "secret-doc", 99, new Uint8Array([0xff, 0xff, 0xff]));
    const rawAlice = mesh.connect("alice");
    rawAlice.broadcast(garbageCipher);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bob.stats.p2pRejected).toBeGreaterThanOrEqual(1);
    expect(docB.shapes()).toEqual(docA.shapes());
  });

  it("stays private after a restart: the stored log decides, not whoever connects first", async () => {
    const store = new MemoryStore();
    const key = generatePrivateKey();
    const first = await startSyncServer({ store });
    const docA = new CanvasDocument("alice");
    const alice = new SyncClient({ url: `ws://127.0.0.1:${first.port}`, docId: "kept-secret", clientId: "alice", encryptionKey: key, onDelta: (d) => docA.merge(d), minBackoffMs: 10, maxBackoffMs: 30 });
    alice.start();
    await until(() => alice.status === "online", "alice online");
    alice.push(docA.createShapes([{ id: "n1", props: rect(1, "Secret") }]));
    await until(() => alice.pending === 0, "stored");
    alice.stop();
    await first.close();

    // A fresh server over the same store: a keyless visitor arrives FIRST.
    const second = await startSyncServer({ store });
    cleanup.push(() => second.close());
    const plain = new CanvasDocument("intruder");
    const errors: string[] = [];
    const intruder = new SyncClient({ url: `ws://127.0.0.1:${second.port}`, docId: "kept-secret", clientId: "intruder", onDelta: (d) => plain.merge(d), onState: (s) => s.error && errors.push(s.error), minBackoffMs: 10, maxBackoffMs: 30 });
    cleanup.push(() => intruder.stop());
    intruder.start();
    await until(() => errors.length > 0, "keyless visitor rejected");
    expect(errors[0]).toMatch(/encrypted private board/);
    expect(plain.shapes()).toEqual([]);

    // And a key holder can still get in afterwards.
    const docB = new CanvasDocument("bob");
    const bob = new SyncClient({ url: `ws://127.0.0.1:${second.port}`, docId: "kept-secret", clientId: "bob", encryptionKey: key, onDelta: (d) => docB.merge(d), minBackoffMs: 10, maxBackoffMs: 30 });
    cleanup.push(() => bob.stop());
    bob.start();
    await until(() => docB.shape("n1")?.label === "Secret", "key holder decrypts after restart");
  });
});
