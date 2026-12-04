import { syncHttpUrl } from "./sync-url";

/**
 * ICE servers for calls and peer-to-peer sync. Public STUN works through most routers;
 * strict mobile networks need TURN, whose login the sync server hands out (GET /ice), so
 * no secret is built into the app. VITE_ICE_SERVERS (a JSON list) overrides both.
 */
export const DEFAULT_ICE: RTCIceServer[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];

let current: RTCIceServer[] = DEFAULT_ICE;
let loading: Promise<RTCIceServer[]> | undefined;

/** Parse VITE_ICE_SERVERS; undefined when unset or invalid. */
export function parseIceEnv(raw: string | undefined): RTCIceServer[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RTCIceServer[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Fetch the list once (later calls share the answer); STUN if the server can't say. */
export function loadIceServers(fetchImpl: typeof fetch = globalThis.fetch, base = syncHttpUrl()): Promise<RTCIceServer[]> {
  const fromEnv = parseIceEnv((import.meta.env as Record<string, string | undefined>).VITE_ICE_SERVERS);
  if (fromEnv) return Promise.resolve((current = fromEnv));
  loading ??= fetchImpl(`${base}/ice`)
    .then((r): Promise<{ iceServers?: RTCIceServer[] }> => (r.ok ? (r.json() as Promise<{ iceServers?: RTCIceServer[] }>) : Promise.resolve({})))
    .then((body) => (current = Array.isArray(body.iceServers) && body.iceServers.length > 0 ? body.iceServers : DEFAULT_ICE))
    .catch(() => DEFAULT_ICE);
  return loading;
}

/** What to use right now (STUN until the server's list has arrived). */
export const currentIce = (): RTCIceServer[] => current;

/** For tests. */
export function resetIce(): void {
  current = DEFAULT_ICE;
  loading = undefined;
}
