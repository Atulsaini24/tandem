import type { EngineClient } from "../engine/engine-client";
import type { EngineEvent } from "../engine/protocol";

/**
 * Direct browser-to-browser delta sync over WebRTC DataChannels.
 *
 * Uses the existing server SIGNAL relay for SDP/ICE negotiation (glare-free via
 * lexicographical clientId tie-breaking). All incoming P2P bytes are forwarded to
 * the worker's SyncClient, which enforces server-attested editor permissions (`peerRole`),
 * validates replica authorship + clocks, and NEVER advances the server cursor.
 */

type P2pSignal =
  | { readonly t: "p2p-sdp"; readonly d: RTCSessionDescriptionInit }
  | { readonly t: "p2p-ice"; readonly c: RTCIceCandidateInit };

interface PeerLink {
  readonly pc: RTCPeerConnection;
  readonly queued: RTCIceCandidateInit[];
  dc: RTCDataChannel | undefined;
}

/**
 * Public STUN lets two browsers on different networks find a direct path (most home and
 * office NATs). Without any, only devices on the same network connect peer to peer, and
 * everything else takes the longer trip through the server. VITE_ICE_SERVERS overrides
 * (add a TURN server there for strict mobile networks).
 */
export const DEFAULT_ICE: RTCIceServer[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];

function iceServers(): RTCIceServer[] {
  const raw = (import.meta.env as Record<string, string | undefined>).VITE_ICE_SERVERS;
  if (!raw) return DEFAULT_ICE;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RTCIceServer[]) : [];
  } catch {
    return [];
  }
}

function parseSignal(data: string): P2pSignal | undefined {
  try {
    const parsed = JSON.parse(data) as P2pSignal;
    if (parsed && (parsed.t === "p2p-sdp" || parsed.t === "p2p-ice")) return parsed;
  } catch {
    // Not a P2P sync signal (e.g. Call signaling).
  }
  return undefined;
}

export class P2pMesh {
  readonly #engine: EngineClient;
  readonly #links = new Map<string, PeerLink>();
  readonly #unsub: () => void;
  #me = "";
  #closed = false;

  constructor(engine: EngineClient) {
    this.#engine = engine;
    this.#unsub = engine.subscribe((event) => this.#onEvent(event));
  }

  #onEvent(event: EngineEvent): void {
    if (this.#closed) return;
    switch (event.type) {
      case "restored":
        this.#me = event.clientId;
        return;
      case "peerRole":
        if (event.readOnly === null) this.#dropPeer(event.clientId);
        else if (this.#me && event.clientId !== this.#me && !this.#links.has(event.clientId)) {
          void this.#ensureLink(event.clientId, this.#me < event.clientId);
        }
        return;
      case "signal": {
        const sig = parseSignal(event.data);
        if (sig) void this.#onSignal(event.from, sig);
        return;
      }
      case "p2pOut":
        this.#broadcast(event.bytes);
        return;
      case "sync":
        if (event.status === "offline") this.closeLinks();
        return;
    }
  }

  #broadcast(bytes: Uint8Array): void {
    for (const link of this.#links.values()) {
      if (link.dc?.readyState === "open") {
        try {
          link.dc.send(bytes as Uint8Array<ArrayBuffer>);
        } catch {
          // Channel closing or buffered; server outbox still guarantees durability.
        }
      }
    }
  }

  async #ensureLink(peerId: string, initiate: boolean): Promise<PeerLink | undefined> {
    if (typeof RTCPeerConnection === "undefined" || this.#closed) return undefined;
    const existing = this.#links.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: iceServers() });
    const link: PeerLink = { pc, queued: [], dc: undefined };
    this.#links.set(peerId, link);

    const bindChannel = (dc: RTCDataChannel): void => {
      dc.binaryType = "arraybuffer";
      link.dc = dc;
      dc.onmessage = (msg) => {
        const raw = msg.data;
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : undefined;
        if (bytes) this.#engine.send({ type: "p2pIn", from: peerId, bytes });
      };
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) this.#sendSignal(peerId, { t: "p2p-ice", c: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") this.#dropPeer(peerId);
    };
    pc.ondatachannel = (e) => {
      if (e.channel.label === "tandem-sync") bindChannel(e.channel);
    };

    if (initiate) {
      bindChannel(pc.createDataChannel("tandem-sync", { ordered: false, maxRetransmits: 0 }));
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (pc.localDescription) this.#sendSignal(peerId, { t: "p2p-sdp", d: pc.localDescription.toJSON() });
      } catch {
        this.#dropPeer(peerId);
        return undefined;
      }
    }
    return link;
  }

  async #onSignal(from: string, sig: P2pSignal): Promise<void> {
    const link = (await this.#ensureLink(from, false)) ?? this.#links.get(from);
    if (!link) return;
    const { pc } = link;

    if (sig.t === "p2p-ice") {
      if (pc.remoteDescription) {
        try {
          await pc.addIceCandidate(sig.c);
        } catch {
          // Ignore stale ICE candidates.
        }
      } else {
        link.queued.push(sig.c);
      }
      return;
    }

    try {
      await pc.setRemoteDescription(sig.d);
      while (link.queued.length > 0) {
        const c = link.queued.shift();
        if (c) await pc.addIceCandidate(c);
      }
      if (sig.d.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pc.localDescription) this.#sendSignal(from, { t: "p2p-sdp", d: pc.localDescription.toJSON() });
      }
    } catch {
      this.#dropPeer(from);
    }
  }

  #sendSignal(to: string, signal: P2pSignal): void {
    this.#engine.send({ type: "signal", to, data: JSON.stringify(signal) });
  }

  #dropPeer(peerId: string): void {
    const link = this.#links.get(peerId);
    if (!link) return;
    this.#links.delete(peerId);
    link.dc?.close();
    link.pc.close();
  }

  closeLinks(): void {
    for (const peerId of [...this.#links.keys()]) this.#dropPeer(peerId);
  }

  destroy(): void {
    this.#closed = true;
    this.#unsub();
    this.closeLinks();
  }
}
