/**
 * Abstract peer-to-peer transport for direct delta relay (e.g. WebRTC DataChannels
 * in the browser, or a simulated lossy/reordering mesh in Node tests).
 *
 * Security & durability invariants:
 *  - P2P bytes are untrusted: SyncClient only accepts deltas from peers that the
 *    server attested as editors (`peerRole` with `readOnly: false`), and validates
 *    replica authorship + timestamps before merging.
 *  - P2P deltas NEVER advance the server cursor (`lastSeq`); the server log remains
 *    the durable source of truth.
 */
export interface PeerTransport {
  broadcast(bytes: Uint8Array): void;
  onDelta(handler: (fromClientId: string, bytes: Uint8Array) => void): () => void;
  close(): void;
}

export interface SimulatedMeshOptions {
  /** Fraction of P2P packets dropped (0..1). */
  readonly dropRate?: number;
  /** Maximum random delivery delay in ms (forces reordering). */
  readonly maxDelayMs?: number;
  readonly random?: () => number;
}

/**
 * In-memory lossy/reordering P2P mesh for deterministic chaos testing in Node.
 */
export class SimulatedPeerMesh {
  readonly #peers = new Map<string, Set<(fromClientId: string, bytes: Uint8Array) => void>>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #dropRate: number;
  readonly #maxDelayMs: number;
  readonly #random: () => number;
  stats = { sent: 0, dropped: 0, delivered: 0 };

  constructor(options: SimulatedMeshOptions = {}) {
    this.#dropRate = options.dropRate ?? 0;
    this.#maxDelayMs = options.maxDelayMs ?? 0;
    this.#random = options.random ?? Math.random;
  }

  connect(clientId: string): PeerTransport {
    let handlers = this.#peers.get(clientId);
    if (!handlers) {
      handlers = new Set();
      this.#peers.set(clientId, handlers);
    }

    return {
      broadcast: (bytes: Uint8Array) => {
        const copy = new Uint8Array(bytes);
        for (const [peerId, peerHandlers] of this.#peers) {
          if (peerId === clientId) continue;
          this.stats.sent += 1;
          if (this.#random() < this.#dropRate) {
            this.stats.dropped += 1;
            continue;
          }
          const deliver = (): void => {
            this.stats.delivered += 1;
            for (const h of peerHandlers) h(clientId, copy);
          };
          if (this.#maxDelayMs > 0) {
            const delay = Math.floor(this.#random() * this.#maxDelayMs);
            const timer = setTimeout(() => {
              this.#timers.delete(timer);
              deliver();
            }, delay);
            this.#timers.add(timer);
          } else {
            deliver();
          }
        }
      },
      onDelta: (handler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      close: () => {
        this.#peers.delete(clientId);
      },
    };
  }

  close(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#peers.clear();
  }
}
