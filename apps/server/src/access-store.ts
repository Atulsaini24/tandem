import postgres from "postgres";
import type { Role } from "./auth.js";

/**
 * Who may open a board, and which boards each signed-in person has.
 *
 * Accounts are optional. A board nobody has claimed is open to anyone with its link, as
 * before. A board created by (or claimed by) a signed-in person has an owner, a "general
 * access" rule for everyone else with the link, and a list of invited members.
 */
export type LinkAccess = "edit" | "view" | "none";

export interface BoardPolicy {
  readonly docId: string;
  readonly ownerId: string;
  readonly linkAccess: LinkAccess;
}

export interface BoardMember {
  readonly userId: string;
  readonly role: Role;
}

/** One row of someone's "My boards", synced across their devices. */
export interface UserBoard {
  readonly docId: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly shapes: number;
  readonly starred: boolean;
  readonly thumb?: string;
}

export interface AccessStore {
  readonly kind: string;
  policy(docId: string): Promise<BoardPolicy | undefined>;
  /** Make `userId` the owner if the board has none. Returns the policy either way. */
  claim(docId: string, userId: string, linkAccess: LinkAccess): Promise<BoardPolicy>;
  setLinkAccess(docId: string, linkAccess: LinkAccess): Promise<void>;
  members(docId: string): Promise<BoardMember[]>;
  member(docId: string, userId: string): Promise<BoardMember | undefined>;
  setMember(docId: string, userId: string, role: Role): Promise<void>;
  removeMember(docId: string, userId: string): Promise<void>;
  boards(userId: string): Promise<UserBoard[]>;
  saveBoard(userId: string, board: UserBoard): Promise<void>;
  forgetBoard(userId: string, docId: string): Promise<void>;
  close(): Promise<void>;
}

/** How much of someone's board list we keep (the newest first). */
export const MAX_USER_BOARDS = 500;
/** A dashboard thumbnail is a small SVG; refuse anything bigger. */
export const MAX_THUMB_CHARS = 60_000;

/**
 * What `userId` (or a signed-out visitor) may do on a board.
 * Owner and members by their role; everyone else by the general-access rule.
 */
export async function roleFor(store: AccessStore, docId: string, userId: string | undefined): Promise<Role | "denied"> {
  const policy = await store.policy(docId);
  if (!policy) return "editor"; // nobody owns it: the link is the key, as before accounts
  if (userId && userId === policy.ownerId) return "editor";
  if (userId) {
    const member = await store.member(docId, userId);
    if (member) return member.role;
  }
  if (policy.linkAccess === "edit") return "editor";
  if (policy.linkAccess === "view") return "viewer";
  return "denied";
}

export class MemoryAccessStore implements AccessStore {
  readonly kind = "memory";
  readonly #policies = new Map<string, BoardPolicy>();
  readonly #members = new Map<string, Map<string, Role>>();
  readonly #boards = new Map<string, Map<string, UserBoard>>();

  async policy(docId: string): Promise<BoardPolicy | undefined> {
    return this.#policies.get(docId);
  }

  async claim(docId: string, userId: string, linkAccess: LinkAccess): Promise<BoardPolicy> {
    const existing = this.#policies.get(docId);
    if (existing) return existing;
    const policy = { docId, ownerId: userId, linkAccess };
    this.#policies.set(docId, policy);
    return policy;
  }

  async setLinkAccess(docId: string, linkAccess: LinkAccess): Promise<void> {
    const policy = this.#policies.get(docId);
    if (policy) this.#policies.set(docId, { ...policy, linkAccess });
  }

  async members(docId: string): Promise<BoardMember[]> {
    return [...(this.#members.get(docId) ?? new Map<string, Role>())].map(([userId, role]) => ({ userId, role }));
  }

  async member(docId: string, userId: string): Promise<BoardMember | undefined> {
    const role = this.#members.get(docId)?.get(userId);
    return role ? { userId, role } : undefined;
  }

  async setMember(docId: string, userId: string, role: Role): Promise<void> {
    const members = this.#members.get(docId) ?? new Map<string, Role>();
    members.set(userId, role);
    this.#members.set(docId, members);
  }

  async removeMember(docId: string, userId: string): Promise<void> {
    this.#members.get(docId)?.delete(userId);
  }

  async boards(userId: string): Promise<UserBoard[]> {
    return [...(this.#boards.get(userId)?.values() ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async saveBoard(userId: string, board: UserBoard): Promise<void> {
    const boards = this.#boards.get(userId) ?? new Map<string, UserBoard>();
    boards.set(board.docId, board);
    if (boards.size > MAX_USER_BOARDS) {
      const oldest = [...boards.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (oldest) boards.delete(oldest.docId);
    }
    this.#boards.set(userId, boards);
  }

  async forgetBoard(userId: string, docId: string): Promise<void> {
    this.#boards.get(userId)?.delete(docId);
  }

  async close(): Promise<void> {}
}

export class PostgresAccessStore implements AccessStore {
  readonly kind = "postgres";
  readonly #sql: postgres.Sql;

  private constructor(sql: postgres.Sql) {
    this.#sql = sql;
  }

  static async connect(url: string): Promise<PostgresAccessStore> {
    const sql = postgres(url, { max: 4, onnotice: () => {} });
    await sql`
      create table if not exists board_policies (
        doc_id      text        primary key,
        owner_id    text        not null,
        link_access text        not null check (link_access in ('edit', 'view', 'none')),
        created_at  timestamptz not null default now()
      )`;
    await sql`
      create table if not exists board_members (
        doc_id   text        not null,
        user_id  text        not null,
        role     text        not null check (role in ('editor', 'viewer')),
        added_at timestamptz not null default now(),
        primary key (doc_id, user_id)
      )`;
    await sql`
      create table if not exists user_boards (
        user_id    text    not null,
        doc_id     text    not null,
        title      text    not null,
        updated_at bigint  not null,
        shapes     integer not null default 0,
        starred    boolean not null default false,
        thumb      text,
        primary key (user_id, doc_id)
      )`;
    await sql`create index if not exists user_boards_recent on user_boards (user_id, updated_at desc)`;
    return new PostgresAccessStore(sql);
  }

  async policy(docId: string): Promise<BoardPolicy | undefined> {
    const [row] = await this.#sql<{ owner_id: string; link_access: LinkAccess }[]>`
      select owner_id, link_access from board_policies where doc_id = ${docId}`;
    return row ? { docId, ownerId: row.owner_id, linkAccess: row.link_access } : undefined;
  }

  async claim(docId: string, userId: string, linkAccess: LinkAccess): Promise<BoardPolicy> {
    await this.#sql`
      insert into board_policies (doc_id, owner_id, link_access) values (${docId}, ${userId}, ${linkAccess})
      on conflict (doc_id) do nothing`;
    const policy = await this.policy(docId);
    if (!policy) throw new Error(`claim of ${docId} did not stick`);
    return policy;
  }

  async setLinkAccess(docId: string, linkAccess: LinkAccess): Promise<void> {
    await this.#sql`update board_policies set link_access = ${linkAccess} where doc_id = ${docId}`;
  }

  async members(docId: string): Promise<BoardMember[]> {
    const rows = await this.#sql<{ user_id: string; role: Role }[]>`
      select user_id, role from board_members where doc_id = ${docId} order by added_at`;
    return rows.map((r) => ({ userId: r.user_id, role: r.role }));
  }

  async member(docId: string, userId: string): Promise<BoardMember | undefined> {
    const [row] = await this.#sql<{ role: Role }[]>`
      select role from board_members where doc_id = ${docId} and user_id = ${userId}`;
    return row ? { userId, role: row.role } : undefined;
  }

  async setMember(docId: string, userId: string, role: Role): Promise<void> {
    await this.#sql`
      insert into board_members (doc_id, user_id, role) values (${docId}, ${userId}, ${role})
      on conflict (doc_id, user_id) do update set role = excluded.role`;
  }

  async removeMember(docId: string, userId: string): Promise<void> {
    await this.#sql`delete from board_members where doc_id = ${docId} and user_id = ${userId}`;
  }

  async boards(userId: string): Promise<UserBoard[]> {
    const rows = await this.#sql<{ doc_id: string; title: string; updated_at: string; shapes: number; starred: boolean; thumb: string | null }[]>`
      select doc_id, title, updated_at, shapes, starred, thumb from user_boards
      where user_id = ${userId} order by updated_at desc limit ${MAX_USER_BOARDS}`;
    return rows.map((r) => ({
      docId: r.doc_id,
      title: r.title,
      updatedAt: Number(r.updated_at),
      shapes: r.shapes,
      starred: r.starred,
      ...(r.thumb ? { thumb: r.thumb } : {}),
    }));
  }

  async saveBoard(userId: string, board: UserBoard): Promise<void> {
    await this.#sql`
      insert into user_boards (user_id, doc_id, title, updated_at, shapes, starred, thumb)
      values (${userId}, ${board.docId}, ${board.title}, ${board.updatedAt}, ${board.shapes}, ${board.starred}, ${board.thumb ?? null})
      on conflict (user_id, doc_id) do update set
        title = excluded.title,
        updated_at = greatest(user_boards.updated_at, excluded.updated_at),
        shapes = excluded.shapes,
        starred = excluded.starred,
        thumb = coalesce(excluded.thumb, user_boards.thumb)`;
  }

  async forgetBoard(userId: string, docId: string): Promise<void> {
    await this.#sql`delete from user_boards where user_id = ${userId} and doc_id = ${docId}`;
  }

  async close(): Promise<void> {
    await this.#sql.end();
  }
}
