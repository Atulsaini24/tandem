import { createAuthClient } from "better-auth/client";
import { create } from "zustand";
import { loadIdentity } from "./canvas/identity";
import { listBoards, mergeBoards, subscribeBoards, type BoardEntry } from "./boards";

/**
 * Optional accounts. The server says whether they're on (BETTER_AUTH_SECRET) and which
 * sign-in methods exist. Signed out, everything works as before: boards live on this
 * device and open by link. Signed in, your board list follows you to every device, boards
 * you create are yours, and your name shows on other people's screens.
 */
export interface AccountUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly image?: string | null;
}

export interface SignInMethods {
  readonly email: boolean;
  readonly google: boolean;
  readonly github: boolean;
  readonly reset: boolean;
}

interface AccountState {
  /** Undefined until the server has answered. */
  readonly enabled: boolean | undefined;
  readonly methods: SignInMethods;
  readonly user: AccountUser | null;
  readonly dialog: "signIn" | "signUp" | "forgot" | null;
  openDialog(dialog: "signIn" | "signUp" | "forgot" | null): void;
}

export const useAccount = create<AccountState>((set) => ({
  enabled: undefined,
  methods: { email: false, google: false, github: false, reset: false },
  user: null,
  dialog: null,
  openDialog: (dialog) => set({ dialog }),
}));

export const authClient = createAuthClient({ baseURL: typeof location === "undefined" ? "http://localhost" : location.origin });

const IDENTITY_KEY = "canvas:identity";

/** Show the account's name to collaborators (the color and per-browser id stay). */
function adoptName(user: AccountUser | null): void {
  if (!user) return;
  try {
    const saved = loadIdentity(); // creates this browser's id and color if it has none yet
    if (saved.name !== user.name) localStorage.setItem(IDENTITY_KEY, JSON.stringify({ ...saved, name: user.name }));
  } catch {
    // storage blocked: collaborators just see the random name
  }
}

let loading: Promise<void> | undefined;

/** Ask the server who we are (once; again after signing in or out). */
export function refreshAccount(force = false): Promise<void> {
  if (loading && !force) return loading;
  loading = (async () => {
    try {
      const response = await fetch("/api/account", { credentials: "same-origin", headers: { accept: "application/json" } });
      const body = response.headers.get("content-type")?.includes("json") ? ((await response.json()) as { enabled?: boolean; methods?: SignInMethods; user?: AccountUser | null }) : {};
      const user = body.user ?? null;
      useAccount.setState({ enabled: body.enabled === true, ...(body.methods ? { methods: body.methods } : {}), user });
      adoptName(user);
      if (user) await pullBoards();
    } catch {
      useAccount.setState({ enabled: false, user: null });
    }
  })();
  return loading;
}

async function api(path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Bring the account's board list onto this device (newest wins per board). */
async function pullBoards(): Promise<void> {
  const response = await api("/api/boards", "GET");
  if (!response.ok) return;
  const { boards } = (await response.json()) as { boards: Array<{ docId: string; title: string; updatedAt: number; shapes: number; starred: boolean; thumb?: string }> };
  mergeBoards(boards.map((b) => ({ id: b.docId, title: b.title, createdAt: b.updatedAt, updatedAt: b.updatedAt, shapes: b.shapes, starred: b.starred, ...(b.thumb ? { thumb: b.thumb } : {}) })));
  // The first time this account signs in on this device, the boards it already had here go
  // up too. Only once: later, a board missing from the account was removed on purpose.
  const user = useAccount.getState().user;
  const flag = user ? `canvas:boards-uploaded:${user.id}` : "";
  try {
    if (user && !localStorage.getItem(flag)) {
      const known = new Set(boards.map((b) => b.docId));
      for (const board of listBoards()) if (!known.has(board.id)) schedulePush(board);
      localStorage.setItem(flag, "1");
    }
  } catch {
    // storage blocked: nothing to upload anyway
  }
}

const pending = new Map<string, BoardEntry>();
let pushTimer: ReturnType<typeof setTimeout> | undefined;

function schedulePush(board: BoardEntry): void {
  pending.set(board.id, board);
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = undefined;
    const batch = [...pending.values()];
    pending.clear();
    for (const b of batch) {
      void api(`/api/boards/${encodeURIComponent(b.id)}`, "PUT", { title: b.title, updatedAt: b.updatedAt, shapes: b.shapes, starred: b.starred === true, ...(b.thumb ? { thumb: b.thumb } : {}) }).catch(() => {});
    }
  }, 1_500);
}

/** Keep the account's list in step with this device's (called once at startup). */
export function startAccountSync(): void {
  let last = new Map(listBoards().map((b) => [b.id, b]));
  subscribeBoards(() => {
    const now = new Map(listBoards().map((b) => [b.id, b]));
    if (useAccount.getState().user) {
      for (const [id, board] of now) {
        const before = last.get(id);
        if (!before || before.updatedAt !== board.updatedAt || before.title !== board.title || before.starred !== board.starred || before.thumb !== board.thumb) schedulePush(board);
      }
      for (const id of last.keys()) if (!now.has(id)) void api(`/api/boards/${encodeURIComponent(id)}`, "DELETE").catch(() => {});
    }
    last = now;
  });
  void refreshAccount();
}

/** A board you just created is yours (still open to anyone with its link until you change that). */
export function claimIfSignedIn(docId: string): void {
  if (!useAccount.getState().user) return;
  void api(`/api/boards/${encodeURIComponent(docId)}/claim`, "POST", { linkAccess: "edit" }).catch(() => {});
}

export async function signOut(): Promise<void> {
  await authClient.signOut();
  // An open board connected as you: reconnect as a guest, so private boards lock again.
  if (location.pathname.startsWith("/b/")) return location.reload();
  await refreshAccount(true);
}

// --- board access (share dialog) ---

export type LinkAccess = "edit" | "view" | "none";

export interface BoardAccess {
  readonly owned: boolean;
  readonly owner: { readonly name: string; readonly image: string | null } | null;
  readonly isOwner: boolean;
  readonly linkAccess: LinkAccess;
  readonly you: "editor" | "viewer" | "denied";
  readonly members?: ReadonlyArray<AccountUser & { readonly role: "editor" | "viewer" }>;
}

async function json<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `server said ${response.status}`);
  return body;
}

export const boardAccess = async (docId: string): Promise<BoardAccess> => json<BoardAccess>(await api(`/api/boards/${encodeURIComponent(docId)}/access`, "GET"));
export const claimBoard = async (docId: string): Promise<void> => void (await json(await api(`/api/boards/${encodeURIComponent(docId)}/claim`, "POST", { linkAccess: "edit" })));
export const setLinkAccess = async (docId: string, linkAccess: LinkAccess): Promise<void> =>
  void (await json(await api(`/api/boards/${encodeURIComponent(docId)}/access`, "PATCH", { linkAccess })));
export const inviteMember = async (docId: string, email: string, role: "editor" | "viewer"): Promise<void> =>
  void (await json(await api(`/api/boards/${encodeURIComponent(docId)}/members`, "POST", { email, role })));
export const removeMember = async (docId: string, userId: string): Promise<void> =>
  void (await json(await api(`/api/boards/${encodeURIComponent(docId)}/members/${encodeURIComponent(userId)}`, "DELETE")));
