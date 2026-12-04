import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CanvasDocument } from "@canvas/doc";
import { SyncClient, type SocketLike, type SyncState } from "@canvas/sync";
import { createAccounts, type Accounts } from "../src/accounts.js";
import { roleFor, MemoryAccessStore } from "../src/access-store.js";
import { startSyncServer, type SyncServer } from "../src/server.js";
import { MemoryStore } from "../src/store.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function serve(): Promise<{ server: SyncServer; accounts: Accounts; base: string }> {
  const accounts = await createAccounts({ secret: "test-secret-at-least-32-characters-long!!" });
  const server = await startSyncServer({
    store: new MemoryStore(),
    host: "127.0.0.1",
    routes: [accounts.route],
    authorize: (docId, req) => accounts.authorize(docId, req),
  });
  accounts.onAccessChanged = (docId) => server.refreshAccess(docId);
  cleanup.push(() => server.close(), () => accounts.close());
  return { server, accounts, base: `http://localhost:${server.port}` };
}

/** Sign up over HTTP like the app does; returns the session cookie. */
async function signUp(base: string, name: string, email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery" }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  expect(cookie).toContain("session_token");
  return cookie;
}

async function api(base: string, path: string, cookie: string | undefined, method = "GET", body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), origin: base },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function client(server: SyncServer, name: string, docId: string, cookie?: string) {
  const states: SyncState[] = [];
  const doc = new CanvasDocument(name);
  const sync = new SyncClient({
    url: `ws://localhost:${server.port}`,
    docId,
    clientId: name,
    onDelta: (delta) => doc.merge(delta),
    onState: (state) => states.push(state),
    minBackoffMs: 10,
    maxBackoffMs: 30,
    createSocket: (url) => new WebSocket(url, cookie ? { headers: { cookie } } : {}) as unknown as SocketLike,
  });
  cleanup.push(() => sync.stop());
  sync.start();
  return { sync, last: () => states.at(-1) };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("access rules", () => {
  it("owner and members by role, everyone else by the link rule", async () => {
    const store = new MemoryAccessStore();
    expect(await roleFor(store, "d", undefined)).toBe("editor"); // unowned: open, as before
    await store.claim("d", "ann", "view");
    expect(await roleFor(store, "d", "ann")).toBe("editor");
    expect(await roleFor(store, "d", undefined)).toBe("viewer");
    await store.setLinkAccess("d", "none");
    expect(await roleFor(store, "d", "bob")).toBe("denied");
    await store.setMember("d", "bob", "viewer");
    expect(await roleFor(store, "d", "bob")).toBe("viewer");
    // A second claim never steals the board.
    expect((await store.claim("d", "eve", "edit")).ownerId).toBe("ann");
  });
});

describe("accounts", () => {
  it("signs up, keeps my boards, and locks a board to invited people", async () => {
    const { server, base } = await serve();
    const config = await api(base, "/api/account", undefined);
    expect(config.json).toMatchObject({ enabled: true, user: null, methods: { email: true, google: false } });

    const ann = await signUp(base, "Ann", "ann@example.com");
    const bob = await signUp(base, "Bob", "bob@example.com");
    expect((await api(base, "/api/account", ann)).json.user).toMatchObject({ name: "Ann", email: "ann@example.com" });

    // My boards: saved on one device, listed on any.
    expect((await api(base, "/api/boards/plan", ann, "PUT", { title: "Launch plan", updatedAt: 5, shapes: 3 })).status).toBe(200);
    expect((await api(base, "/api/boards", ann)).json.boards).toMatchObject([{ docId: "plan", title: "Launch plan", shapes: 3 }]);
    expect((await api(base, "/api/boards", bob)).json.boards).toEqual([]);
    expect((await api(base, "/api/boards", undefined)).status).toBe(401);

    // Ann claims the board and makes it invite-only; Bob can't change that.
    expect((await api(base, "/api/boards/plan/claim", ann, "POST", {})).status).toBe(200);
    expect((await api(base, "/api/boards/plan/claim", bob, "POST", {})).status).toBe(409);
    expect((await api(base, "/api/boards/plan/access", bob, "PATCH", { linkAccess: "edit" })).status).toBe(403);
    expect((await api(base, "/api/boards/plan/access", ann, "PATCH", { linkAccess: "none" })).status).toBe(200);

    // Over sync: the owner gets in; a guest and an uninvited user are turned away.
    const owner = client(server, "ann-laptop", "plan", ann);
    await until(() => owner.last()?.status === "online", "owner online");
    expect(owner.last()?.readOnly).toBe(false);
    const guest = client(server, "guest", "plan");
    await until(() => guest.last()?.error !== undefined, "guest refused");
    expect(guest.last()?.error).toContain("sign in");
    const stranger = client(server, "bob-laptop", "plan", bob);
    await until(() => stranger.last()?.error !== undefined, "stranger refused");
    expect(stranger.last()?.error).toContain("haven't been invited");

    // Invited as a viewer, Bob gets in read-only.
    const invite = await api(base, "/api/boards/plan/members", ann, "POST", { email: "BOB@example.com", role: "viewer" });
    expect(invite.status).toBe(200);
    const viewer = client(server, "bob-phone", "plan", bob);
    await until(() => viewer.last()?.status === "online", "viewer online");
    expect(viewer.last()?.readOnly).toBe(true);
    expect((await api(base, "/api/boards/plan/access", ann)).json).toMatchObject({ isOwner: true, linkAccess: "none", members: [{ name: "Bob", role: "viewer" }] });
    expect((await api(base, "/api/boards/plan/members", ann, "POST", { email: "nobody@example.com" })).status).toBe(404);

    // Removing Bob turns his open connection away at once.
    const [bobMember] = (await api(base, "/api/boards/plan/access", ann)).json.members as Array<{ id: string }>;
    const bobId = bobMember?.id ?? "";
    expect((await api(base, `/api/boards/plan/members/${bobId}`, ann, "DELETE")).status).toBe(200);
    await until(() => viewer.last()?.error !== undefined, "removed viewer refused");
  });

  it("refuses cross-site writes", async () => {
    const { base } = await serve();
    const ann = await signUp(base, "Ann", "ann@example.com");
    const res = await fetch(`${base}/api/boards/x`, {
      method: "PUT",
      headers: { cookie: ann, "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ title: "pwned" }),
    });
    expect(res.status).toBe(403);
  });
});
