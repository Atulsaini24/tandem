import { randomUUID } from "node:crypto";
import { accountsConfigFromEnv, createAccounts } from "./accounts.js";
import { RedisBus, type Bus } from "./bus.js";
import { PostgresStore } from "./postgres-store.js";
import { createAiProxy } from "./ai-proxy.js";
import { createIceRoute } from "./ice.js";
import { startSyncServer } from "./server.js";
import { MemoryStore, type Store } from "./store.js";

/**
 * Configuration (all optional):
 *   PORT          listen port (8787)
 *   DATABASE_URL  Postgres: durable log + snapshots (else: in memory, lost on restart)
 *   REDIS_URL     Redis: connect several instances (requires DATABASE_URL)
 *   AUTH_SECRET   require signed tokens (see auth.ts, and `pnpm token`)
 *   BETTER_AUTH_SECRET  user accounts (see accounts.ts for BETTER_AUTH_URL, GOOGLE_*, GITHUB_*, RESEND_*)
 *   STATIC_DIR    also serve the built web app from this folder (one service, one URL)
 *   AI_API_KEY    hosted AI for visitors without Ollama (see ai-proxy.ts for AI_* options)
 *   TURN_*        relay servers for calls on strict networks (see ice.ts)
 *   INSTANCE_ID   name of this instance in logs/health (random)
 */
const port = Number(process.env.PORT ?? 8787);
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const authSecret = process.env.AUTH_SECRET;
const instanceId = process.env.INSTANCE_ID ?? `i-${randomUUID().slice(0, 8)}`;

if (redisUrl && !databaseUrl) {
  // Instances must share one log; separate in-memory stores would each number seqs alone.
  console.error("REDIS_URL needs DATABASE_URL: multiple instances must share one store");
  process.exit(1);
}

const store: Store = databaseUrl ? await PostgresStore.connect(databaseUrl) : new MemoryStore();
const bus: Bus | undefined = redisUrl ? await RedisBus.connect(redisUrl, instanceId) : undefined;
// Compact open documents every 15 minutes by default (GC_INTERVAL_MS=0 turns it off).
const gcIntervalMs = Number(process.env.GC_INTERVAL_MS ?? 15 * 60 * 1000);
const accountsConfig = accountsConfigFromEnv(process.env);
const accounts = accountsConfig ? await createAccounts(accountsConfig) : undefined;
const routes = [
  // Without accounts the app still asks: answer "off" rather than falling through to index.html.
  accounts?.route ??
    ((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): boolean => {
      if (req.url !== "/api/account") return false;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ enabled: false }));
      return true;
    }),
  createIceRoute(process.env),
  ...(process.env.AI_API_KEY
    ? [
        createAiProxy({
          apiKey: process.env.AI_API_KEY,
          ...(process.env.AI_BASE_URL ? { baseUrl: process.env.AI_BASE_URL } : {}),
          ...(process.env.AI_MODEL ? { model: process.env.AI_MODEL } : {}),
          ...(process.env.AI_VISION_MODEL ? { visionModel: process.env.AI_VISION_MODEL } : {}),
        }),
      ]
    : []),
];
const server = await startSyncServer({
  routes,
  port,
  ...(gcIntervalMs > 0 ? { gcIntervalMs } : {}),
  store,
  ...(process.env.STATIC_DIR ? { staticDir: process.env.STATIC_DIR } : {}),
  ...(bus ? { bus } : {}),
  ...(authSecret ? { authSecret } : {}),
  ...(accounts ? { authorize: (docId: string, req: import("node:http").IncomingMessage) => accounts.authorize(docId, req) } : {}),
});
if (accounts) accounts.onAccessChanged = (docId) => server.refreshAccess(docId);

console.info(
  `sync server ${instanceId} on ws://localhost:${server.port}  (store: ${store.kind}, bus: ${bus ? "redis" : "none"}, auth: ${authSecret ? "tokens" : "open"}, accounts: ${accounts ? accounts.access.kind : "off"})`,
);
if (!databaseUrl) console.info("no DATABASE_URL set: documents live in memory until the server stops");

async function shutdown(signal: string): Promise<void> {
  console.info(`${signal}: shutting down`);
  await server.close();
  await accounts?.close();
  await bus?.close();
  await store.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
