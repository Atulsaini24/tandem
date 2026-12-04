import type { IncomingMessage, ServerResponse } from "node:http";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getMigrations } from "better-auth/db/migration";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import pg from "pg";
import { MAX_THUMB_CHARS, MemoryAccessStore, PostgresAccessStore, roleFor, type AccessStore, type LinkAccess, type UserBoard } from "./access-store.js";
import type { Role } from "./auth.js";

/**
 * Optional user accounts (Better Auth), in the same Postgres as the boards.
 *
 * Signing in is never required: a guest can still open any board that isn't locked and
 * work offline. An account adds "My boards" on every device, ownership of the boards you
 * create, and control over who else may open them.
 *
 * Configuration:
 *   BETTER_AUTH_SECRET     turns accounts on (32+ random bytes; `openssl rand -base64 32`)
 *   BETTER_AUTH_URL        the public URL, e.g. https://tandem-sg.onrender.com (else localhost)
 *   GOOGLE_CLIENT_ID/_SECRET, GITHUB_CLIENT_ID/_SECRET   sign in with Google / GitHub
 *   RESEND_API_KEY, EMAIL_FROM                           password-reset emails (else no reset)
 * Users and sessions live in DATABASE_URL's Postgres; without it, in memory (dev and tests).
 */
export interface AccountsConfig {
  readonly secret: string;
  readonly databaseUrl?: string;
  readonly publicUrl?: string;
  readonly google?: { readonly clientId: string; readonly clientSecret: string };
  readonly github?: { readonly clientId: string; readonly clientSecret: string };
  readonly resend?: { readonly apiKey: string; readonly from: string };
  /** Extra origins allowed to call the API with cookies (the Vite dev server). */
  readonly devOrigins?: readonly string[];
}

export interface SignedInUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly image?: string | null;
}

export type Authorization = { readonly role: Role; readonly userId?: string } | { readonly denied: string };

export interface Accounts {
  /** HTTP routes: /api/auth/* (Better Auth) and /api/account, /api/boards/* (ours). */
  readonly route: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** For the sync server: what this WebSocket's user may do on `docId`. */
  authorize(docId: string, req: IncomingMessage): Promise<Authorization>;
  /** Called after a board's access changes, so open connections are re-checked. */
  onAccessChanged: (docId: string) => void;
  readonly access: AccessStore;
  close(): Promise<void>;
}

export function accountsConfigFromEnv(env: NodeJS.ProcessEnv): AccountsConfig | undefined {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret) return undefined;
  const pair = (id?: string, s?: string) => (id && s ? { clientId: id, clientSecret: s } : undefined);
  const google = pair(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  const github = pair(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET);
  return {
    secret,
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    ...(env.BETTER_AUTH_URL ? { publicUrl: env.BETTER_AUTH_URL } : {}),
    ...(google ? { google } : {}),
    ...(github ? { github } : {}),
    ...(env.RESEND_API_KEY ? { resend: { apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM ?? "Tandem <onboarding@resend.dev>" } } : {}),
    devOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"],
  };
}

const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LINK_ACCESS: readonly LinkAccess[] = ["edit", "view", "none"];
const MAX_BODY = 100_000;

async function sendResetEmail(resend: NonNullable<AccountsConfig["resend"]>, to: string, url: string): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${resend.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: resend.from,
      to,
      subject: "Reset your Tandem password",
      html: `<p>Someone (hopefully you) asked to reset the password for your Tandem account.</p><p><a href="${url}">Choose a new password</a>. The link works for one hour.</p><p>If it wasn't you, ignore this email: your password stays the same.</p>`,
    }),
  });
  if (!response.ok) throw new Error(`email failed: ${response.status}`);
}

export async function createAccounts(config: AccountsConfig): Promise<Accounts> {
  const pool = config.databaseUrl ? new pg.Pool({ connectionString: config.databaseUrl, max: 4 }) : undefined;
  const resend = config.resend;
  const options: BetterAuthOptions = {
    appName: "Tandem",
    secret: config.secret,
    baseURL: config.publicUrl ?? { allowedHosts: ["localhost:*", "127.0.0.1:*", "[::1]:*"], protocol: "http" },
    database: pool ?? memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      revokeSessionsOnPasswordReset: true,
      ...(resend ? { sendResetPassword: ({ user, url }: { user: { email: string }; url: string }) => sendResetEmail(resend, user.email, url) } : {}),
    },
    socialProviders: {
      ...(config.google ? { google: { ...config.google, prompt: "select_account" as const } } : {}),
      ...(config.github ? { github: config.github } : {}),
    },
    account: { accountLinking: { enabled: true, trustedProviders: ["google", "github"] } },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24, cookieCache: { enabled: true, maxAge: 5 * 60 } },
    trustedOrigins: [...(config.publicUrl ? [config.publicUrl] : []), ...(config.devOrigins ?? [])],
    telemetry: { enabled: false },
  };
  if (pool) {
    const { runMigrations } = await getMigrations(options);
    await runMigrations();
  }
  const auth = betterAuth(options);
  const authHandler = toNodeHandler(auth);
  const access: AccessStore = config.databaseUrl ? await PostgresAccessStore.connect(config.databaseUrl) : new MemoryAccessStore();
  const ctx = await auth.$context;

  async function userFor(req: IncomingMessage): Promise<SignedInUser | undefined> {
    try {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return undefined;
      const { id, name, email, image } = session.user;
      return { id, name, email, image: image ?? null };
    } catch {
      return undefined;
    }
  }

  const publicUser = async (userId: string) => {
    const user = await ctx.internalAdapter.findUserById(userId);
    return user ? { id: user.id, name: user.name, email: user.email, image: user.image ?? null } : { id: userId, name: "Deleted account", email: "", image: null };
  };

  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // same-origin GETs and non-browser clients carry no Origin
    if (config.devOrigins?.includes(origin)) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  function reply(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
    const origin = req.headers.origin;
    const cors = origin && config.devOrigins?.includes(origin) ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "origin" } : {};
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cors });
    res.end(JSON.stringify(body));
  }

  function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
    return new Promise((resolve) => {
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return resolve(undefined);
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > MAX_BODY) {
          resolve(undefined);
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          const parsed: unknown = JSON.parse(raw || "{}");
          resolve(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined);
        } catch {
          resolve(undefined);
        }
      });
      req.on("error", () => resolve(undefined));
    });
  }

  const accounts: Accounts = {
    access,
    onAccessChanged: () => {},
    async authorize(docId, req) {
      const user = await userFor(req);
      const role = await roleFor(access, docId, user?.id);
      if (role === "denied") return { denied: user ? "private board: you haven't been invited to it" : "private board: sign in to open it" };
      return user ? { role, userId: user.id } : { role };
    },
    route(req, res) {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname.startsWith("/api/auth/")) {
        void authHandler(req, res);
        return true;
      }
      if (url.pathname !== "/api/account" && !url.pathname.startsWith("/api/boards")) return false;
      void handle(req, res, url).catch((error: unknown) => {
        console.error("accounts:", error);
        if (!res.headersSent) reply(req, res, 500, { error: "something went wrong" });
      });
      return true;
    },
    async close() {
      await access.close();
      await pool?.end();
    },
  };

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    if (method === "OPTIONS") {
      const origin = req.headers.origin;
      const allowed = origin && config.devOrigins?.includes(origin);
      res
        .writeHead(204, allowed ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, PUT, PATCH, POST, DELETE" } : {})
        .end();
      return;
    }
    if (method !== "GET" && !sameOrigin(req)) return reply(req, res, 403, { error: "cross-site request refused" });
    const user = await userFor(req);

    // GET /api/account: who am I, and which sign-in methods exist
    if (url.pathname === "/api/account") {
      return reply(req, res, 200, {
        enabled: true,
        methods: { email: true, google: Boolean(config.google), github: Boolean(config.github), reset: Boolean(config.resend) },
        user: user ?? null,
      });
    }

    const parts = url.pathname.split("/").filter(Boolean); // ["api", "boards", docId?, sub?, userId?]
    const docId = parts[2];
    const sub = parts[3];

    // GET /api/boards: my boards
    if (!docId) {
      if (!user) return reply(req, res, 401, { error: "sign in first" });
      return reply(req, res, 200, { boards: await access.boards(user.id) });
    }
    if (!DOC_ID.test(docId)) return reply(req, res, 400, { error: "bad board id" });

    if (!sub) {
      if (!user) return reply(req, res, 401, { error: "sign in first" });
      // PUT /api/boards/:id  remember a board in my list (and update its title/thumbnail)
      if (method === "PUT") {
        const body = await readJson(req);
        if (!body) return reply(req, res, 400, { error: "bad JSON" });
        const title = typeof body.title === "string" ? body.title.slice(0, 200) : "Untitled board";
        const thumb = typeof body.thumb === "string" && body.thumb.length <= MAX_THUMB_CHARS ? body.thumb : undefined;
        const board: UserBoard = {
          docId,
          title,
          updatedAt: typeof body.updatedAt === "number" && Number.isFinite(body.updatedAt) ? Math.floor(body.updatedAt) : Date.now(),
          shapes: typeof body.shapes === "number" && Number.isFinite(body.shapes) ? Math.max(0, Math.floor(body.shapes)) : 0,
          starred: body.starred === true,
          ...(thumb ? { thumb } : {}),
        };
        await access.saveBoard(user.id, board);
        return reply(req, res, 200, { ok: true });
      }
      // DELETE /api/boards/:id  take it off my list (the board itself stays)
      if (method === "DELETE") {
        await access.forgetBoard(user.id, docId);
        return reply(req, res, 200, { ok: true });
      }
      return reply(req, res, 405, { error: "method not allowed" });
    }

    const policy = await access.policy(docId);
    const isOwner = Boolean(user && policy && policy.ownerId === user.id);

    if (sub === "access") {
      // GET: who owns it, what the link allows, what I can do (members only for the owner)
      if (method === "GET") {
        const you = await roleFor(access, docId, user?.id);
        const owner = policy ? await publicUser(policy.ownerId) : null;
        const members = isOwner ? await Promise.all((await access.members(docId)).map(async (m) => ({ ...(await publicUser(m.userId)), role: m.role }))) : undefined;
        return reply(req, res, 200, {
          owned: Boolean(policy),
          owner: owner && { name: owner.name, image: owner.image },
          isOwner,
          linkAccess: policy?.linkAccess ?? "edit",
          you,
          ...(members ? { members } : {}),
        });
      }
      // PATCH {linkAccess}: owner only
      if (method === "PATCH") {
        if (!isOwner) return reply(req, res, 403, { error: "only the owner can change access" });
        const body = await readJson(req);
        const linkAccess = body?.linkAccess;
        if (typeof linkAccess !== "string" || !LINK_ACCESS.includes(linkAccess as LinkAccess)) return reply(req, res, 400, { error: "linkAccess must be edit, view or none" });
        await access.setLinkAccess(docId, linkAccess as LinkAccess);
        accounts.onAccessChanged(docId);
        return reply(req, res, 200, { ok: true });
      }
      return reply(req, res, 405, { error: "method not allowed" });
    }

    // POST /api/boards/:id/claim  make an unowned board mine (it stays open to the link until I change that)
    if (sub === "claim" && method === "POST") {
      if (!user) return reply(req, res, 401, { error: "sign in first" });
      const body = await readJson(req);
      const wanted = body?.linkAccess;
      const linkAccess: LinkAccess = typeof wanted === "string" && LINK_ACCESS.includes(wanted as LinkAccess) ? (wanted as LinkAccess) : "edit";
      const result = await access.claim(docId, user.id, linkAccess);
      if (result.ownerId !== user.id) return reply(req, res, 409, { error: "this board already has an owner" });
      accounts.onAccessChanged(docId);
      return reply(req, res, 200, { ok: true });
    }

    if (sub === "members") {
      if (!isOwner) return reply(req, res, 403, { error: "only the owner can invite people" });
      // POST {email, role}: invite someone who has an account
      if (method === "POST" && parts.length === 4) {
        const body = await readJson(req);
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const role = body?.role === "viewer" ? "viewer" : "editor";
        if (!/^[^\s@]+@[^\s@]+$/.test(email)) return reply(req, res, 400, { error: "that doesn't look like an email address" });
        const found = await ctx.internalAdapter.findUserByEmail(email);
        if (!found) return reply(req, res, 404, { error: "no Tandem account uses that email yet: ask them to sign up first" });
        if (found.user.id === policy?.ownerId) return reply(req, res, 400, { error: "that's you: owners can always edit" });
        await access.setMember(docId, found.user.id, role);
        accounts.onAccessChanged(docId);
        return reply(req, res, 200, { ok: true, member: { ...(await publicUser(found.user.id)), role } });
      }
      // DELETE /api/boards/:id/members/:userId
      const memberId = parts[4];
      if (method === "DELETE" && memberId) {
        await access.removeMember(docId, memberId);
        accounts.onAccessChanged(docId);
        return reply(req, res, 200, { ok: true });
      }
    }
    return reply(req, res, 404, { error: "not found" });
  }

  return accounts;
}
