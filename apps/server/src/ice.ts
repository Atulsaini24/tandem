import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * GET /ice → the ICE servers browsers use for calls and peer-to-peer sync.
 *
 * STUN finds a direct path through most home and office routers. Some mobile networks
 * block every direct path; then a TURN server relays the media. TURN needs a login, so
 * it's handed out here at runtime instead of being baked into the web app:
 *
 *   TURN_CF_KEY_ID + TURN_CF_API_TOKEN   Cloudflare Realtime TURN (free tier): short-lived
 *                                        logins generated per request, cached for an hour
 *   TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL
 *                                        any other TURN service (comma-separated URLs)
 *
 * With neither, only STUN is returned and the app works as before.
 */
export interface IceServer {
  readonly urls: string | string[];
  readonly username?: string;
  readonly credential?: string;
}

export const STUN: IceServer[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];

type Env = Readonly<Record<string, string | undefined>>;

export function createIceRoute(env: Env, fetchImpl: typeof fetch = globalThis.fetch, now: () => number = Date.now) {
  let cached: { servers: IceServer[]; until: number } | undefined;

  async function turnServers(): Promise<IceServer[]> {
    if (env.TURN_CF_KEY_ID && env.TURN_CF_API_TOKEN) {
      if (cached && cached.until > now()) return cached.servers;
      const ttl = 4 * 3600;
      const response = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_CF_KEY_ID}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.TURN_CF_API_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl }),
      });
      if (!response.ok) throw new Error(`cloudflare turn: HTTP ${response.status}`);
      const body = (await response.json()) as { iceServers?: IceServer | IceServer[] };
      const list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
      // Hand out logins well before they expire.
      cached = { servers: list, until: now() + 3600_000 };
      return list;
    }
    if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
      const urls = env.TURN_URLS.split(",").map((u) => u.trim()).filter(Boolean);
      return [{ urls, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL }];
    }
    return [];
  }

  /** The full list: STUN, plus TURN when configured (STUN alone if TURN fails). */
  async function iceServers(): Promise<IceServer[]> {
    try {
      return [...STUN, ...(await turnServers())];
    } catch (error) {
      console.warn("ice:", error);
      return STUN;
    }
  }

  const route = (req: IncomingMessage, res: ServerResponse): boolean => {
    if ((req.url ?? "").split("?")[0] !== "/ice" || req.method !== "GET") return false;
    void iceServers().then((servers) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ iceServers: servers, relay: servers.length > STUN.length }));
    });
    return true;
  };
  return Object.assign(route, { iceServers });
}
