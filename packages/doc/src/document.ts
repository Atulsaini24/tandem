import {
  FugueText,
  HybridLogicalClock,
  LWWMap,
  MoveTree,
  ROOT,
  TreeCycleError,
  VersionVector,
  compareTimestamps,
  positionsBetween,
  type CharId,
  type LWWMapEntry,
  type LWWMapState,
  type MarkType,
  type MoveOp,
  type NodeId,
  type PhysicalClock,
  type ReplicaId,
  type TextDelta,
  type TextSpan,
  type Timestamp,
  type TreeDelta,
  type TreeNode,
} from "@canvas/crdt";

/**
 * The canvas document: a composition of CRDTs.
 *
 *   structure  → one MoveTree (parent + z-order of every shape)
 *   properties → one LWWMap per shape (kind, x, y, w, h, fill)
 *
 * They share one HLC, so timestamps across both are comparable. Moving a shape and
 * recoloring it concurrently touch different CRDTs and can never conflict.
 *
 * It also keeps this replica's undo/redo history (see "Selective undo" below).
 */

export type ShapeKind = "rect" | "ellipse" | "diamond" | "text" | "frame" | "arrow" | "path" | "comment" | "chart" | "scene3d" | "slide" | "art" | "embed" | "poll";
export const SHAPE_KINDS: readonly ShapeKind[] = ["rect", "ellipse", "diamond", "text", "frame", "arrow", "path", "comment", "chart", "scene3d", "slide", "art", "embed", "poll"];

export interface ShapeProps {
  readonly kind: ShapeKind;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** 0xRRGGBB */
  readonly fill: number;
  /** Text shown on the shape (sticky notes, AI boards). Last writer wins. */
  readonly label?: string;
  /** Rotation around the shape's center, radians. */
  readonly rotation?: number;
  /**
   * Arrows and pen strokes: points normalized to the box (0..1 of w and h), as
   * "x,y x,y …". Normalized, so moving and resizing the box move and scale the line.
   */
  readonly points?: string;
  /** Arrows: ids of the shapes each end is attached to (they follow those shapes). */
  readonly from?: string;
  readonly to?: string;
  /** Comments: who wrote it. */
  readonly author?: string;
  /** Charts and 3D scenes: their spec as JSON (validated by the app when drawn). */
  readonly data?: string;
}

export interface ShapeView extends ShapeProps {
  readonly id: NodeId;
  /** Rich-text spans (bold, italic, code) when Peritext marks exist on the shape's label. */
  readonly spans?: readonly TextSpan[];
  /** Dot votes: who voted for this shape (read-only view; see CanvasDocument.vote). */
  readonly voters?: readonly string[];
  /**
   * Comment threads: each reply is its own property (see CanvasDocument.reply), so two
   * people replying at once both land. Sorted by key, which starts with a timestamp.
   */
  readonly replies?: readonly { readonly key: string; readonly value: string }[];
}

/** Board-wide settings that sync like any property (see CanvasDocument.meta). */
export interface BoardMeta {
  readonly title?: string;
  /** Shared countdown: when it ends (epoch ms), or 0 when stopped. */
  readonly timerEnd?: number;
  /** Shared countdown: its full length (ms), for the progress ring. */
  readonly timerTotal?: number;
  /** Shared countdown: remaining ms while paused (0 = not paused). */
  readonly timerPaused?: number;
}
const META_KEYS = ["title", "timerEnd", "timerTotal", "timerPaused"] as const;
export const VOTE_PREFIX = "v:";
export const REPLY_PREFIX = "r:";
export const MAX_REPLY_KEY = 40;
export const MAX_REPLY_VALUE = 4000;

export type PropValue = string | number;
export type PropsDelta = ReadonlyArray<readonly [NodeId, LWWMapState<PropValue>]>;
export type TextsDelta = ReadonlyArray<readonly [NodeId, TextDelta]>;

export interface DocDelta {
  readonly tree: TreeDelta;
  readonly props: PropsDelta;
  readonly texts?: TextsDelta;
}

export const EMPTY_DELTA: DocDelta = { tree: [], props: [] };

export interface EditOptions {
  /** Edits with the same group id (e.g. every step of one drag) undo as one step. */
  readonly group?: number;
}

export interface UndoResult {
  /** The writes that performed the undo/redo: sync them like any local edit. */
  readonly delta: DocDelta;
  /**
   * Shapes (not individual properties) left fully or partly alone because someone else
   * has edited them since. Counted per shape because that's how people think about it.
   */
  readonly skipped: number;
}

const PROP_KEYS = ["kind", "x", "y", "w", "h", "fill", "label", "rotation", "points", "from", "to", "author", "data"] as const satisfies ReadonlyArray<keyof ShapeProps>;
/** Optional props, and the value that means "absent" (written to clear them on restore). */
const OPTIONAL_KEYS = { label: "", rotation: 0, points: "", from: "", to: "", author: "", data: "" } as const;
type OptionalKey = keyof typeof OPTIONAL_KEYS;
const isOptional = (key: string): key is OptionalKey => key in OPTIONAL_KEYS;
export const MAX_LABEL_CHARS = 500;

/** One contiguous change to a string, in code points. */
export interface TextSplice {
  readonly index: number;
  readonly deleteCount: number;
  readonly insert: string;
}

/** The single splice that turns `from` into `to` (common prefix and suffix kept). */
export function diffSplice(from: string, to: string): TextSplice {
  const a = Array.from(from);
  const b = Array.from(to);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  return { index: prefix, deleteCount: a.length - prefix - suffix, insert: b.slice(prefix, b.length - suffix).join("") };
}

/**
 * My change (`base` → `mine`) moved onto text someone else has changed since (`base` →
 * `theirs`), as splices on `theirs`, highest index first (apply them in order). Their change
 * always survives whole: my delete skips over text they inserted, and where we both
 * deleted the same letters they're gone once.
 */
export function rebaseSplice(base: string, mine: string, theirs: string): TextSplice[] {
  const b = Array.from(base);
  const remote = diffSplice(base, theirs);
  const a0 = remote.index;
  const a1 = remote.index + remote.deleteCount;
  const inserted = Array.from(remote.insert).length;
  const shift = inserted - remote.deleteCount;
  // The same change can often be placed in several spots ("two " vs " two" out of
  // "one two three"); the diff picks the rightmost. Slide it left while that stays the
  // same change, to the first spot clear of their edit (if there is one).
  const first = diffSplice(base, mine);
  let i = first.index;
  let j = first.index + first.deleteCount;
  let ins = Array.from(first.insert);
  const overlap = (x: number, y: number): number => (y > x ? Math.max(0, Math.min(y, a1) - Math.max(x, a0)) : x > a0 && x < a1 ? 1 : 0);
  let best = { i, j, ins, cost: overlap(i, j) };
  for (let steps = 0; best.cost > 0 && steps < MAX_LABEL_CHARS && i > 0; steps += 1) {
    const last = ins.length > 0 ? ins[ins.length - 1] : b[i - 1];
    if (last !== b[j - 1]) break;
    ins = ins.length > 0 ? [b[i - 1] ?? "", ...ins.slice(0, -1)] : ins;
    i -= 1;
    j -= 1;
    // Only a spot clear of their edit is worth moving to: a partial overlap would just
    // trade their letters for my neighbours'.
    if (overlap(i, j) === 0) best = { i, j, ins, cost: 0 };
  }
  const insert = best.ins.join("");
  if (best.j <= a0) return [{ index: best.i, deleteCount: best.j - best.i, insert }];
  if (best.i >= a1) return [{ index: best.i + shift, deleteCount: best.j - best.i, insert }];
  // Overlapping: delete my letters on either side of their edit, never theirs.
  const r1 = a0 + inserted;
  const splices: TextSplice[] = [];
  if (best.j > a1) splices.push({ index: r1, deleteCount: best.j + shift - r1, insert: best.i >= a0 ? insert : "" });
  else if (best.i >= a0) splices.push({ index: r1, deleteCount: 0, insert });
  if (best.i < a0) splices.push({ index: best.i, deleteCount: a0 - best.i, insert });
  return splices;
}

/** `rebaseSplice` applied: the text with both changes in it. */
export function mergeText(base: string, mine: string, theirs: string): string {
  const chars = Array.from(theirs);
  for (const { index, deleteCount, insert } of rebaseSplice(base, mine, theirs)) chars.splice(index, deleteCount, ...Array.from(insert));
  return chars.join("");
}
export const MAX_POINTS_CHARS = 40_000;
export const MAX_DATA_CHARS = 24_000;
const MAX_REF_CHARS = 80;
/** Id of the hidden property map holding document metadata (title). Never a shape. */
export const META_ID = "__meta__";
export const MAX_TITLE_CHARS = 120;
const MAX_UNDO = 200;

/** Every shape id a delta touches: its structure, its properties, or its text. */
export function touchedIds(delta: DocDelta): Set<NodeId> {
  const ids = new Set<NodeId>();
  for (const op of delta.tree) ids.add(op.child);
  for (const [id] of delta.props) ids.add(id);
  if (delta.texts) for (const [id] of delta.texts) ids.add(id);
  return ids;
}

/** Throws on values the UI must never produce. */
export function validatePatch(patch: Partial<ShapeProps>): void {
  if (patch.kind !== undefined && !SHAPE_KINDS.includes(patch.kind)) {
    throw new RangeError(`unknown shape kind "${String(patch.kind)}"`);
  }
  for (const key of ["x", "y"] as const) {
    const value = patch[key];
    if (value !== undefined && !Number.isFinite(value)) throw new RangeError(`${key} must be finite`);
  }
  for (const key of ["w", "h"] as const) {
    const value = patch[key];
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      throw new RangeError(`${key} must be a positive number`);
    }
  }
  const fill = patch.fill;
  if (fill !== undefined && !(Number.isInteger(fill) && fill >= 0 && fill <= 0xffffff)) {
    throw new RangeError("fill must be an integer 0x000000–0xFFFFFF");
  }
  const label = patch.label;
  if (label !== undefined && (typeof label !== "string" || Array.from(label).length > MAX_LABEL_CHARS)) {
    throw new RangeError(`label must be a string of at most ${MAX_LABEL_CHARS} characters`);
  }
  if (patch.rotation !== undefined && !Number.isFinite(patch.rotation)) throw new RangeError("rotation must be finite");
  if (patch.points !== undefined && (typeof patch.points !== "string" || patch.points.length > MAX_POINTS_CHARS)) {
    throw new RangeError(`points must be a string of at most ${MAX_POINTS_CHARS} characters`);
  }
  if (patch.data !== undefined && (typeof patch.data !== "string" || patch.data.length > MAX_DATA_CHARS)) {
    throw new RangeError(`data must be a string of at most ${MAX_DATA_CHARS} characters`);
  }
  for (const key of ["from", "to", "author"] as const) {
    const value = patch[key];
    if (value !== undefined && (typeof value !== "string" || value.length > MAX_REF_CHARS)) {
      throw new RangeError(`${key} must be a string of at most ${MAX_REF_CHARS} characters`);
    }
  }
}

/** Parse a `points` string ("x,y x,y"). Malformed pairs are dropped. */
export function parsePoints(points: string | undefined): Array<{ x: number; y: number }> {
  if (!points) return [];
  const out: Array<{ x: number; y: number }> = [];
  for (const pair of points.split(" ")) {
    const [a, b] = pair.split(",");
    const x = Number(a);
    const y = Number(b);
    if (a !== undefined && b !== undefined && Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y });
  }
  return out;
}

export function formatPoints(points: ReadonlyArray<{ x: number; y: number }>): string {
  return points.map((p) => `${Math.round(p.x * 10_000) / 10_000},${Math.round(p.y * 10_000) / 10_000}`).join(" ");
}

/**
 * Read a shape from its property map. Remote data is untrusted, so anything
 * incomplete or malformed is treated as "not a renderable shape" rather than a crash.
 */
function readShape(id: NodeId, props: LWWMap<PropValue>, fugue?: FugueText): ShapeView | undefined {
  const kind = props.get("kind");
  const [x, y, w, h, fill] = (["x", "y", "w", "h", "fill"] as const).map((key) => props.get(key));
  if (typeof kind !== "string" || !(SHAPE_KINDS as readonly string[]).includes(kind)) return undefined;
  const voters: string[] = [];
  const replies: { key: string; value: string }[] = [];
  for (const [key, value] of props.entries()) {
    if (key.startsWith(VOTE_PREFIX) && value === 1) voters.push(key.slice(VOTE_PREFIX.length));
    else if (key.startsWith(REPLY_PREFIX) && typeof value === "string" && value !== "" && value.length <= MAX_REPLY_VALUE) replies.push({ key: key.slice(REPLY_PREFIX.length), value });
  }
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  if (typeof w !== "number" || typeof h !== "number" || typeof fill !== "number") return undefined;
  const view: Record<string, PropValue> = { id, kind, x, y, w, h, fill };
  for (const [key, empty] of Object.entries(OPTIONAL_KEYS)) {
    if (key === "label" && fugue !== undefined) {
      const text = fugue.toString();
      if (text !== "") {
        view.label = text;
        const spans = fugue.spans();
        if (spans.some((sp) => sp.bold || sp.italic || sp.code)) {
          (view as Record<string, unknown>).spans = spans;
        }
      }
      continue;
    }
    const value = props.get(key);
    if (value !== undefined && value !== empty && typeof value === typeof empty) view[key] = value;
  }
  if (voters.length > 0) (view as Record<string, unknown>).voters = voters.sort();
  if (replies.length > 0) (view as Record<string, unknown>).replies = replies.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return view as unknown as ShapeView;
}

// --- Selective undo ----------------------------------------------------------
//
// An undo step remembers, for every value this replica wrote: the timestamp of that
// write and the value it replaced. Undoing restores a value ONLY if that write is
// still the one in effect. If anyone has written it since, theirs is newer and it stays.
// That is what "undo only affects your own edits" means precisely: you can't clobber
// a collaborator's later change by pressing Ctrl+Z.
//
// The restore is a NEW write (new timestamp) that syncs like any other edit. Undo never
// rewrites history, which is the only thing that's safe in a replicated system.

interface PropChange {
  readonly id: NodeId;
  readonly key: string;
  /** Timestamp of our write. */
  readonly ts: Timestamp;
  /** The value it replaced (undefined = the key didn't exist). */
  readonly before: PropValue | undefined;
  /** Timestamp of the write it replaced. See #retarget. */
  readonly beforeTs: Timestamp | undefined;
}

interface TreeChange {
  readonly id: NodeId;
  readonly ts: Timestamp;
  /** The placement it replaced (undefined = the node didn't exist). */
  readonly before: TreeNode | undefined;
  readonly beforeTs: Timestamp | undefined;
}

interface UndoEntry {
  readonly group: number | undefined;
  readonly props: Map<string, PropChange>;
  readonly tree: Map<NodeId, TreeChange>;
}

interface ChangeSet {
  readonly props: PropChange[];
  readonly tree: TreeChange[];
}

const newEntry = (group: number | undefined): UndoEntry => ({ group, props: new Map(), tree: new Map() });
const propKey = (id: NodeId, key: string): string => `${id}\u0000${key}`;

export class CanvasDocument {
  readonly clock: HybridLogicalClock;
  versionVector = new VersionVector();
  #tree: MoveTree;
  readonly #props = new Map<NodeId, LWWMap<PropValue>>();
  readonly #texts = new Map<NodeId, FugueText>();
  #undoStack: UndoEntry[] = [];
  #redoStack: UndoEntry[] = [];

  constructor(replica: ReplicaId, physical?: PhysicalClock) {
    this.clock = new HybridLogicalClock(replica, physical);
    this.#tree = new MoveTree(this.clock);
  }

  /** Clear all state before reloading from a fresh server snapshot on lease expiry. */
  resetEmpty(): void {
    this.#tree = new MoveTree(this.clock);
    this.#props.clear();
    this.#texts.clear();
    this.#undoStack = [];
    this.#redoStack = [];
    this.versionVector = new VersionVector();
  }

  /** Full state of all CRDTs, ready to send to a peer or persist. */
  get state(): DocDelta {
    const base: DocDelta = {
      tree: this.#tree.ops,
      props: [...this.#props].map(([id, map]) => [id, map.state] as const),
    };
    if (this.#texts.size === 0) return base;
    return {
      ...base,
      texts: [...this.#texts].map(([id, text]) => [id, text.state] as const),
    };
  }

  /**
   * The board's name. Stored in a property map that is never attached to the tree, so it
   * syncs like any property (last writer wins) but is never drawn as a shape.
   */
  get title(): string | undefined {
    const title = this.#props.get(META_ID)?.get("title");
    return typeof title === "string" && title.length > 0 ? title : undefined;
  }

  setTitle(title: string): DocDelta {
    const clean = Array.from(title.replace(/\s+/g, " ").trim()).slice(0, MAX_TITLE_CHARS).join("");
    return { tree: [], props: [[META_ID, this.#propsOf(META_ID).set("title", clean)]] };
  }

  /** Board settings (title, shared timer). */
  get meta(): BoardMeta {
    const map = this.#props.get(META_ID);
    const out: Record<string, PropValue> = {};
    if (map) for (const key of META_KEYS) {
      const value = map.get(key);
      if (value !== undefined && value !== "" ) out[key] = value;
    }
    return out as BoardMeta;
  }

  /** Change board settings. Numbers must be finite and non-negative; title goes through setTitle. */
  setMeta(patch: Omit<BoardMeta, "title">): DocDelta {
    const map = this.#propsOf(META_ID);
    const delta = new Map<string, LWWMapEntry<PropValue>>();
    for (const key of META_KEYS) {
      if (key === "title") continue;
      const value = patch[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < 0) throw new RangeError(`${key} must be a non-negative number`);
      for (const [k, entry] of map.set(key, value)) delta.set(k, entry);
    }
    return { tree: [], props: [[META_ID, delta]] };
  }

  /**
   * Dot voting. Each voter writes their OWN key on the shape (v:<voter>), so two people
   * voting at the same moment both count: there's no shared counter to fight over.
   * Not an undo step (a vote is toggled back by voting again).
   */
  vote(id: NodeId, voter: string, on: boolean): DocDelta {
    if (!this.#props.has(id) || id === META_ID) return EMPTY_DELTA;
    const clean = Array.from(voter).slice(0, 40).join("");
    if (!clean) throw new RangeError("voter must be a non-empty string");
    return { tree: [], props: [[id, this.#propsOf(id).set(`${VOTE_PREFIX}${clean}`, on ? 1 : 0)]] };
  }

  /**
   * Add, edit or (with "") remove one reply in a shape's thread. Each reply is its own
   * last-writer-wins key, so concurrent replies never overwrite each other. Like votes,
   * replies aren't part of undo: you delete a reply, you don't "undo" someone's message.
   */
  reply(id: NodeId, key: string, value: string): DocDelta {
    if (!this.#props.has(id) || id === META_ID) return EMPTY_DELTA;
    if (!key || key.length > MAX_REPLY_KEY || !/^[\w.-]+$/.test(key)) throw new RangeError("bad reply key");
    if (value.length > MAX_REPLY_VALUE) throw new RangeError("reply too long");
    return { tree: [], props: [[id, this.#propsOf(id).set(`${REPLY_PREFIX}${key}`, value)]] };
  }

  /** Only the ops a given replica authored (for re-seeding a server that lost data). */
  authoredBy(replica: ReplicaId): DocDelta {
    const props: Array<readonly [NodeId, LWWMapState<PropValue>]> = [];
    for (const [id, map] of this.#props) {
      const mine = new Map([...map.state].filter(([, entry]) => entry.ts.replica === replica));
      if (mine.size > 0) props.push([id, mine]);
    }
    return { tree: this.#tree.ops.filter((op) => op.ts.replica === replica), props };
  }

  get canUndo(): boolean {
    return this.#undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.#redoStack.length > 0;
  }

  /** Add shapes on top of everything else, in the given order. */
  createShapes(shapes: ReadonlyArray<{ readonly id: NodeId; readonly props: ShapeProps }>, options?: EditOptions): DocDelta {
    for (const shape of shapes) {
      validatePatch(shape.props);
      if (this.#tree.get(shape.id) || this.#props.has(shape.id)) {
        throw new RangeError(`shape "${shape.id}" already exists`);
      }
    }
    const changes: ChangeSet = { props: [], tree: [] };
    const positions = positionsBetween(this.#lastPosition(ROOT), null, shapes.length);
    const tree: MoveOp[] = [];
    const props: Array<readonly [NodeId, LWWMapState<PropValue>]> = [];
    shapes.forEach((shape, i) => {
      const position = positions[i];
      if (position === undefined) throw new Error("position generation mismatch");
      props.push([shape.id, this.#write(shape.id, shape.props, changes)]);
      tree.push(...this.#move(shape.id, ROOT, position, changes));
    });
    this.#record(changes, options);
    return { tree, props };
  }

  /** Change properties. Unknown ids are skipped (they may have been deleted remotely). */
  updateShapes(
    updates: ReadonlyArray<{ readonly id: NodeId; readonly patch: Partial<ShapeProps> }>,
    options?: EditOptions,
  ): DocDelta {
    const changes: ChangeSet = { props: [], tree: [] };
    const props: Array<readonly [NodeId, LWWMapState<PropValue>]> = [];
    for (const { id, patch } of updates) {
      validatePatch(patch);
      if (!this.#props.has(id)) continue;
      props.push([id, this.#write(id, patch, changes)]);
    }
    this.#record(changes, options);
    return { tree: [], props };
  }

  deleteShapes(ids: Iterable<NodeId>, options?: EditOptions): DocDelta {
    const changes: ChangeSet = { props: [], tree: [] };
    const tree: MoveOp[] = [];
    for (const id of ids) {
      if (!this.#tree.isAttached(id)) continue;
      tree.push(...this.#trash(id, changes));
    }
    this.#record(changes, options);
    return { tree, props: [] };
  }

  /** Move shapes above everything else, keeping their relative order. */
  bringToFront(ids: Iterable<NodeId>, options?: EditOptions): DocDelta {
    const wanted = new Set(ids);
    const ordered = this.#tree.children(ROOT).filter((id) => wanted.has(id));
    const positions = positionsBetween(this.#lastPosition(ROOT), null, ordered.length);
    const changes: ChangeSet = { props: [], tree: [] };
    const tree: MoveOp[] = [];
    ordered.forEach((id, i) => {
      const position = positions[i];
      if (position !== undefined) tree.push(...this.#move(id, ROOT, position, changes));
    });
    this.#record(changes, options);
    return { tree, props: [] };
  }

  /** Move shapes below everything else (frames go behind their contents), keeping their order. */
  sendToBack(ids: Iterable<NodeId>, options?: EditOptions): DocDelta {
    const wanted = new Set(ids);
    const children = this.#tree.children(ROOT);
    const ordered = children.filter((id) => wanted.has(id));
    const first = children.find((id) => !wanted.has(id));
    const firstPosition = first === undefined ? null : (this.#tree.get(first)?.position ?? null);
    const positions = positionsBetween(null, firstPosition, ordered.length);
    const changes: ChangeSet = { props: [], tree: [] };
    const tree: MoveOp[] = [];
    ordered.forEach((id, i) => {
      const position = positions[i];
      if (position !== undefined) tree.push(...this.#move(id, ROOT, position, changes));
    });
    this.#record(changes, options);
    return { tree, props: [] };
  }

  /**
   * Make the document look like `version` (e.g. a point in history): restore shapes that
   * were deleted since, revert changed properties, remove shapes added since, and restore
   * the stacking order. All of it is ONE undo step, so a restore can itself be undone.
   */
  restoreTo(version: readonly ShapeView[], options?: EditOptions): DocDelta {
    const changes: ChangeSet = { props: [], tree: [] };
    const tree: MoveOp[] = [];
    const props: Array<readonly [NodeId, LWWMapState<PropValue>]> = [];
    const wanted = new Set(version.map((shape) => shape.id));

    for (const live of this.shapes()) {
      if (!wanted.has(live.id)) tree.push(...this.#trash(live.id, changes));
    }

    const current = new Map(this.shapes().map((shape) => [shape.id, shape]));
    const order = this.shapes().map((shape) => shape.id).filter((id) => wanted.has(id));
    const sameOrder = order.length === version.length && order.every((id, i) => id === version[i]?.id);
    const positions = sameOrder ? [] : positionsBetween(null, null, version.length);

    version.forEach((shape, i) => {
      const { id, ...target } = shape;
      validatePatch(target);
      const live = current.get(id);
      const patch: Partial<Record<keyof ShapeProps, PropValue>> = {};
      for (const key of PROP_KEYS) {
        // An optional prop that didn't exist in the version is cleared (written as "empty").
        const wanted = isOptional(key) ? (target[key] ?? OPTIONAL_KEYS[key]) : target[key];
        const current = isOptional(key) ? (live?.[key] ?? OPTIONAL_KEYS[key]) : live?.[key];
        if (wanted === undefined) continue;
        if (live === undefined || current !== wanted) patch[key] = wanted;
      }
      if (Object.keys(patch).length > 0) props.push([id, this.#write(id, patch as Partial<ShapeProps>, changes)]);
      // positions is empty only when every version shape is already live in the same
      // order: then structure is untouched. Otherwise every shape gets a fresh position
      // in version order (which also re-attaches shapes deleted since).
      const position = positions[i];
      if (position !== undefined) tree.push(...this.#move(id, ROOT, position, changes));
    });

    this.#record(changes, options);
    return { tree, props };
  }

  /** Undo this replica's most recent edit step. */
  undo(): UndoResult | undefined {
    const entry = this.#undoStack.pop();
    if (!entry) return undefined;
    const { result, inverse } = this.#revert(entry);
    if (inverse) this.#redoStack.push(inverse);
    return result;
  }

  redo(): UndoResult | undefined {
    const entry = this.#redoStack.pop();
    if (!entry) return undefined;
    const { result, inverse } = this.#revert(entry);
    if (inverse) this.#undoStack.push(inverse);
    return result;
  }

  /**
   * Collaborative text edit on a shape's label using FugueText CRDT.
   * Multiple users typing simultaneously in the same sticky note/shape converge
   * without overwriting each other's characters.
   */
  editLabel(
    id: NodeId,
    edit: { readonly index: number; readonly deleteCount: number; readonly insert: string },
    options?: EditOptions,
  ): DocDelta {
    if (!this.#props.has(id) || id === META_ID) return EMPTY_DELTA;
    let fugue = this.#texts.get(id);
    const inserts = [];
    const deletes = [];

    if (!fugue) {
      fugue = new FugueText(this.clock.replica);
      this.#texts.set(id, fugue);
      const legacy = this.#props.get(id)?.get("label");
      if (typeof legacy === "string" && legacy.length > 0) {
        const seed = fugue.insert(0, legacy);
        inserts.push(...seed.inserts);
      }
    }

    const len = fugue.length;
    const index = Math.max(0, Math.min(len, edit.index));
    const deleteCount = Math.max(0, Math.min(len - index, edit.deleteCount));

    if (deleteCount > 0) {
      const del = fugue.delete(index, deleteCount);
      deletes.push(...del.deletes);
    }

    if (edit.insert.length > 0) {
      const existingChars = Array.from(fugue.toString()).length;
      const maxAdd = Math.max(0, MAX_LABEL_CHARS - existingChars);
      const textToInsert = Array.from(edit.insert).slice(0, maxAdd).join("");
      if (textToInsert.length > 0) {
        const ins = fugue.insert(index, textToInsert);
        inserts.push(...ins.inserts);
      }
    }

    void options;
    if (inserts.length === 0 && deletes.length === 0) return EMPTY_DELTA;
    return { tree: [], props: [], texts: [[id, { inserts, deletes }]] };
  }

  /**
   * Diff `nextText` against the shape's current label and apply the minimal
   * FugueText delete + insert splice.
   */
  setLabelText(id: NodeId, nextText: string, options?: EditOptions, baseText?: string): DocDelta {
    const current = this.shape(id)?.label ?? "";
    const next = Array.from(nextText).slice(0, MAX_LABEL_CHARS).join("");
    // The editor changed `baseText` into `nextText`. If others typed into the label since
    // the editor last saw it, replay only the editor's own change on top of theirs, so
    // both people's letters survive (diffing against `current` would delete theirs).
    const splices = baseText !== undefined && baseText !== current ? rebaseSplice(baseText, next, current) : [diffSplice(current, next)];
    const parts = splices.map((splice) => this.editLabel(id, splice, options)).filter((d) => d !== EMPTY_DELTA);
    if (parts.length <= 1) return parts[0] ?? EMPTY_DELTA;
    const texts = parts.flatMap((d) => d.texts ?? []).map(([, t]) => t);
    return { tree: [], props: [], texts: [[id, { inserts: texts.flatMap((t) => t.inserts), deletes: texts.flatMap((t) => t.deletes) }]] };
  }

  /** Apply a Peritext formatting mark over `[startIndex, endIndex)` on a shape's label. */
  formatLabel(id: NodeId, startIndex: number, endIndex: number, mark: MarkType, active: boolean): DocDelta {
    if (!this.#props.has(id) || id === META_ID) return EMPTY_DELTA;
    let fugue = this.#texts.get(id);
    const inserts = [];
    if (!fugue) {
      fugue = new FugueText(this.clock.replica);
      this.#texts.set(id, fugue);
      const legacy = this.#props.get(id)?.get("label");
      if (typeof legacy === "string" && legacy.length > 0) {
        const seed = fugue.insert(0, legacy);
        inserts.push(...seed.inserts);
      }
    }
    const ts = this.clock.now();
    this.versionVector.observe(ts);
    const fmt = fugue.format(startIndex, endIndex, mark, active, ts);
    const marks = fmt.marks ?? [];
    if (inserts.length === 0 && marks.length === 0) return EMPTY_DELTA;
    return { tree: [], props: [], texts: [[id, { inserts, deletes: [], marks }]] };
  }

  /** Get a stable CharId-anchored caret position for `index` in shape `id`'s label. */
  anchorAtLabel(id: NodeId, index: number): CharId | null {
    const fugue = this.#texts.get(id);
    return fugue ? fugue.anchorAt(index) : null;
  }

  /** Resolve a CharId caret anchor back to a current visible index in shape `id`'s label. */
  indexOfLabelAnchor(id: NodeId, anchor: CharId | null): number {
    const fugue = this.#texts.get(id);
    return fugue ? fugue.indexOfAnchor(anchor) : 0;
  }

  /** Apply a delta from another replica. Returns the ids whose view may have changed. */
  merge(delta: DocDelta): Set<NodeId> {
    this.#tree.merge(delta.tree);
    for (const [id, state] of delta.props) this.#propsOf(id).merge(state);
    if (delta.texts) {
      for (const [id, textDelta] of delta.texts) this.#textOf(id).merge(textDelta);
    }
    this.#observeDelta(delta);
    return touchedIds(delta);
  }

  /**
   * Garbage-collect causally stable deleted tree nodes and LWW tombstones using
   * the sync layer's causal stability horizon.
   *
   * Note on FugueText (Phase 4 vs Phase 5 invariant): character tombstones inside
   * live shapes' FugueText trees are intentionally preserved so CharId-anchored
   * carets and Peritext formatting marks never lose their anchors; a shape's
   * FugueText is only dropped once the entire shape is purged from MoveTree.
   */
  gc(horizon: VersionVector): { treeOpsCollected: number; tombstonesCollected: number; shapesPurged: number } {
    const treeOpsCollected = this.#tree.gc(horizon);
    let tombstonesCollected = 0;
    let shapesPurged = 0;

    for (const [id, map] of this.#props) {
      tombstonesCollected += map.gc(horizon);
      if (id !== META_ID && !this.#tree.get(id)) {
        const allStable = [...map.state.values()].every((entry) => horizon.hasSeen(entry.ts));
        if (allStable) {
          this.#props.delete(id);
          this.#texts.delete(id);
          shapesPurged += 1;
        }
      }
    }

    return { treeOpsCollected, tombstonesCollected, shapesPurged };
  }

  /**
   * Re-apply a client's unsent local changes onto a fresh document state after a
   * GC lease expiry reset (`RESET_REQUIRED`), avoiding resurrection of shapes that
   * were deleted and garbage-collected on the server while offline.
   */
  rebasePendingEdits(
    localShapesBeforeReset: readonly ShapeView[],
    pendingDeltas: readonly DocDelta[],
  ): DocDelta {
    const createdIds = new Set<NodeId>();
    const deletedIds = new Set<NodeId>();
    const editedProps = new Map<NodeId, Set<string>>();
    const editedTexts = new Set<NodeId>();

    for (const d of pendingDeltas) {
      for (const op of d.tree) {
        if (op.parent === "__trash__") {
          deletedIds.add(op.child);
          createdIds.delete(op.child);
        } else {
          // A create or move-back from trash
          createdIds.add(op.child);
          deletedIds.delete(op.child);
        }
      }
      for (const [id, map] of d.props) {
        let keys = editedProps.get(id);
        if (!keys) {
          keys = new Set();
          editedProps.set(id, keys);
        }
        for (const k of map.keys()) keys.add(k);
      }
      if (d.texts) {
        for (const [id] of d.texts) editedTexts.add(id);
      }
    }

    const localById = new Map(localShapesBeforeReset.map((s) => [s.id, s]));
    const toCreate: Array<{ id: NodeId; props: ShapeProps }> = [];
    const toUpdate: Array<{ id: NodeId; patch: Partial<ShapeProps> }> = [];
    const toDelete: NodeId[] = [];
    const textDeltas: Array<readonly [NodeId, TextDelta]> = [];

    for (const id of deletedIds) {
      if (this.shape(id)) toDelete.push(id);
    }

    for (const [id, local] of localById) {
      const serverShape = this.shape(id);
      if (!serverShape) {
        if (createdIds.has(id) && editedProps.get(id)?.has("kind")) {
          const { id: _id, voters: _v, replies: _r, ...props } = local;
          void _id;
          void _v;
          void _r;
          toCreate.push({ id, props: props as ShapeProps });
        }
        continue;
      }
      const touched = editedProps.get(id);
      if (touched) {
        const patch: Record<string, PropValue> = {};
        for (const key of PROP_KEYS) {
          if (!touched.has(key)) continue;
          const val = (local as unknown as Record<string, PropValue | undefined>)[key];
          if (val !== undefined) patch[key] = val;
          else if (isOptional(key)) patch[key] = OPTIONAL_KEYS[key];
        }
        if (Object.keys(patch).length > 0) toUpdate.push({ id, patch: patch as Partial<ShapeProps> });
      }
      if (editedTexts.has(id) && local.label !== undefined && local.label !== serverShape.label) {
        const td = this.setLabelText(id, local.label);
        if (td.texts) textDeltas.push(...td.texts);
      }
    }

    const tree: MoveOp[] = [];
    const props: Array<readonly [NodeId, LWWMapState<PropValue>]> = [];
    if (toCreate.length > 0) {
      const d = this.createShapes(toCreate);
      tree.push(...d.tree);
      props.push(...d.props);
    }
    if (toUpdate.length > 0) {
      const d = this.updateShapes(toUpdate);
      tree.push(...d.tree);
      props.push(...d.props);
    }
    if (toDelete.length > 0) {
      const d = this.deleteShapes(toDelete);
      tree.push(...d.tree);
    }
    return textDeltas.length > 0 ? { tree, props, texts: textDeltas } : { tree, props };
  }

  /** The shape as it should render, or undefined if deleted / not (yet) complete. */
  shape(id: NodeId): ShapeView | undefined {
    if (!this.#tree.isAttached(id)) return undefined;
    const props = this.#props.get(id);
    return props && readShape(id, props, this.#texts.get(id));
  }

  /** Every visible shape, back to front (render order). */
  shapes(): ShapeView[] {
    const out: ShapeView[] = [];
    const stack = this.#tree.children(ROOT).reverse();
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      const props = this.#props.get(id);
      const view = props && readShape(id, props, this.#texts.get(id));
      if (view) out.push(view);
      stack.push(...this.#tree.children(id).reverse());
    }
    return out;
  }

  // --- internals -----------------------------------------------------------

  /** Write properties, recording what each key held before. */
  #write(id: NodeId, patch: Partial<Record<keyof ShapeProps, PropValue>>, changes: ChangeSet): LWWMapState<PropValue> {
    const props = this.#propsOf(id);
    const delta = new Map<string, LWWMapEntry<PropValue>>();
    for (const key of PROP_KEYS) {
      const value = patch[key];
      if (value === undefined) continue;
      const before = props.get(key);
      const beforeTs = props.state.get(key)?.ts;
      for (const [k, entry] of props.set(key, value)) {
        this.versionVector.observe(entry.ts);
        delta.set(k, entry);
        changes.props.push({ id, key: k, ts: entry.ts, before, beforeTs });
      }
    }
    return delta;
  }

  /** Move a node, recording where it was before. */
  #move(id: NodeId, parent: NodeId, position: string, changes: ChangeSet): MoveOp[] {
    const before = this.#tree.get(id);
    const beforeTs = this.#tree.placedBy(id);
    const ops = [...this.#tree.move(id, parent, position)];
    for (const op of ops) {
      this.versionVector.observe(op.ts);
      changes.tree.push({ id, ts: op.ts, before, beforeTs });
    }
    return ops;
  }

  /** Delete (move to TRASH), recording where it was before. */
  #trash(id: NodeId, changes: ChangeSet): MoveOp[] {
    const before = this.#tree.get(id);
    const beforeTs = this.#tree.placedBy(id);
    const ops = [...this.#tree.delete(id)];
    for (const op of ops) {
      this.versionVector.observe(op.ts);
      changes.tree.push({ id, ts: op.ts, before, beforeTs });
    }
    return ops;
  }

  /**
   * An undo/redo just restored a value that was originally written at `from`, under a
   * new timestamp `to`. Any other undo/redo step that refers to the `from` write must
   * now refer to `to`: the restored value IS that write, back in effect.
   * Without this, "create, delete, undo, undo" fails: the second undo would see the
   * restore's new timestamp, think someone else changed the shape, and skip it.
   */
  #retarget(kind: "prop" | "tree", key: string, from: Timestamp, to: Timestamp): void {
    for (const stack of [this.#undoStack, this.#redoStack]) {
      for (const entry of stack) {
        if (kind === "prop") {
          const change = entry.props.get(key);
          if (change && compareTimestamps(change.ts, from) === 0) entry.props.set(key, { ...change, ts: to });
        } else {
          const change = entry.tree.get(key);
          if (change && compareTimestamps(change.ts, from) === 0) entry.tree.set(key, { ...change, ts: to });
        }
      }
    }
  }

  #record(changes: ChangeSet, options: EditOptions | undefined): void {
    if (changes.props.length === 0 && changes.tree.length === 0) return;
    this.#redoStack = []; // a new edit forks history: the redo branch is gone
    const group = options?.group;
    const top = this.#undoStack[this.#undoStack.length - 1];
    const entry = top && group !== undefined && top.group === group ? top : newEntry(group);
    if (entry !== top) this.#undoStack.push(entry);
    this.#absorb(entry, changes);
    if (this.#undoStack.length > MAX_UNDO) this.#undoStack.shift();
  }

  /**
   * Fold changes into an undo step. Within one step, the FIRST "before" wins (that's what
   * the step started from) and the LATEST timestamp wins (that's the write now in effect).
   */
  #absorb(entry: UndoEntry, changes: ChangeSet): void {
    for (const change of changes.props) {
      const key = propKey(change.id, change.key);
      const existing = entry.props.get(key);
      entry.props.set(key, existing ? { ...existing, ts: change.ts } : change);
    }
    for (const change of changes.tree) {
      const existing = entry.tree.get(change.id);
      entry.tree.set(change.id, existing ? { ...existing, ts: change.ts } : change);
    }
  }

  /** Revert an undo step; returns the writes made and the step that would revert them back. */
  #revert(entry: UndoEntry): { result: UndoResult; inverse: UndoEntry | undefined } {
    const changes: ChangeSet = { props: [], tree: [] };
    const tree: MoveOp[] = [];
    const propsById = new Map<NodeId, Map<string, LWWMapEntry<PropValue>>>();
    const skipped = new Set<NodeId>();

    // Structure first: an undone delete must bring the node back before its props matter.
    for (const change of entry.tree.values()) {
      const inEffect = this.#tree.placedBy(change.id);
      if (!inEffect || compareTimestamps(inEffect, change.ts) !== 0) {
        skipped.add(change.id); // someone moved/deleted it after us: leave their change alone
        continue;
      }
      try {
        const before = this.#tree.get(change.id);
        const ops = change.before
          ? this.#tree.move(change.id, change.before.parent, change.before.position)
          : this.#tree.delete(change.id);
        for (const op of ops) {
          changes.tree.push({ id: change.id, ts: op.ts, before, beforeTs: inEffect });
          tree.push(op);
          if (change.beforeTs) this.#retarget("tree", change.id, change.beforeTs, op.ts);
        }
      } catch (error) {
        if (!(error instanceof TreeCycleError)) throw error;
        skipped.add(change.id); // the old parent now sits inside this node: can't go back there
      }
    }

    for (const change of entry.props.values()) {
      const map = this.#props.get(change.id);
      const current = map?.state.get(change.key);
      if (!map || !current || compareTimestamps(current.ts, change.ts) !== 0) {
        skipped.add(change.id); // someone wrote this property after us
        continue;
      }
      const before = current.deleted ? undefined : current.value;
      const written = change.before === undefined ? map.delete(change.key) : map.set(change.key, change.before);
      const out = propsById.get(change.id) ?? new Map<string, LWWMapEntry<PropValue>>();
      for (const [key, value] of written) {
        out.set(key, value);
        changes.props.push({ id: change.id, key, ts: value.ts, before, beforeTs: current.ts });
        if (change.beforeTs) this.#retarget("prop", propKey(change.id, key), change.beforeTs, value.ts);
      }
      propsById.set(change.id, out);
    }

    const inverse = newEntry(undefined);
    this.#absorb(inverse, changes);
    const empty = inverse.props.size === 0 && inverse.tree.size === 0;
    return {
      result: { delta: { tree, props: [...propsById] }, skipped: skipped.size },
      inverse: empty ? undefined : inverse,
    };
  }

  #propsOf(id: NodeId): LWWMap<PropValue> {
    let props = this.#props.get(id);
    if (!props) {
      props = new LWWMap<PropValue>(this.clock);
      this.#props.set(id, props);
    }
    return props;
  }

  #textOf(id: NodeId): FugueText {
    let text = this.#texts.get(id);
    if (!text) {
      text = new FugueText(this.clock.replica);
      this.#texts.set(id, text);
    }
    return text;
  }

  #observeDelta(delta: DocDelta): void {
    for (const op of delta.tree) this.versionVector.observe(op.ts);
    for (const [, entries] of delta.props) {
      for (const entry of entries.values()) this.versionVector.observe(entry.ts);
    }
  }

  #lastPosition(parent: NodeId): string | null {
    const children = this.#tree.children(parent);
    const last = children[children.length - 1];
    return last === undefined ? null : (this.#tree.get(last)?.position ?? null);
  }
}
