import type { NodeId, ShapeProps, ShapeView } from "@canvas/doc";
import type { PatchEvent } from "../engine/protocol";
import { containsPoint, intersects, visualBounds, type Rect } from "./geometry";
import { SpatialIndex } from "./spatial-index";
import type { Point } from "./viewport";

interface Layer {
  readonly shapes: Map<NodeId, ShapeView>;
  order: NodeId[];
  readonly zIndex: Map<NodeId, number>;
  readonly index: SpatialIndex;
  readonly attachedArrows: Map<NodeId, Set<NodeId>>;
}

function createLayer(): Layer {
  return {
    shapes: new Map(),
    order: [],
    zIndex: new Map(),
    index: new SpatialIndex(),
    attachedArrows: new Map(),
  };
}

function rebuildZIndex(layer: Layer): void {
  layer.zIndex.clear();
  for (let i = 0; i < layer.order.length; i++) {
    const id = layer.order[i];
    if (id !== undefined) layer.zIndex.set(id, i);
  }
}

function registerArrowLinks(layer: Layer, shape: ShapeView): void {
  if (shape.kind !== "arrow") return;
  for (const target of [shape.from, shape.to]) {
    if (!target) continue;
    let set = layer.attachedArrows.get(target);
    if (!set) {
      set = new Set();
      layer.attachedArrows.set(target, set);
    }
    set.add(shape.id);
  }
}

function unregisterArrowLinks(layer: Layer, shape: ShapeView): void {
  if (shape.kind !== "arrow") return;
  for (const target of [shape.from, shape.to]) {
    if (!target) continue;
    const set = layer.attachedArrows.get(target);
    if (set) {
      set.delete(shape.id);
      if (set.size === 0) layer.attachedArrows.delete(target);
    }
  }
}

/**
 * The UI thread's view of the document: plain shape objects in render order,
 * backed by an R-Tree spatial index for O(log N) hit-testing, snapping, marquee
 * selection, and viewport culling across 50,000+ shapes.
 */
export class Scene {
  readonly #live: Layer = createLayer();
  #preview: Layer | undefined;
  readonly #localSeq = new Map<NodeId, number>();
  readonly dirty = new Set<NodeId>();
  /**
   * Shapes someone else just moved or resized. Their edits arrive in network-sized bursts,
   * so the renderer glides these to the new pose instead of jumping.
   */
  readonly glide = new Set<NodeId>();
  orderDirty = false;
  animate = false;
  /** Bumped on every visible change: panels poll it to know when to re-read. */
  version = 0;
  /** Timing diagnostics for separating worker, scene/index, and render costs. */
  lastWorkerMs = 0;
  lastSceneMs = 0;

  get previewing(): boolean {
    return this.#preview !== undefined;
  }

  get size(): number {
    return this.#visible.shapes.size;
  }

  get(id: NodeId): ShapeView | undefined {
    return this.#visible.shapes.get(id);
  }

  ids(): readonly NodeId[] {
    return this.#visible.order;
  }

  zOrderOf(id: NodeId): number {
    return this.#visible.zIndex.get(id) ?? -1;
  }

  /** Shapes back to front. */
  ordered(): ShapeView[] {
    const layer = this.#visible;
    const out: ShapeView[] = [];
    for (const id of layer.order) {
      const shape = layer.shapes.get(id);
      if (shape) out.push(shape);
    }
    return out;
  }

  /** Candidate shapes intersecting `rect`, returned back to front (z-order). */
  queryRect(rect: Rect): ShapeView[] {
    const layer = this.#visible;
    const lookup = (id: NodeId): ShapeView | undefined => layer.shapes.get(id);
    const candidates = layer.index.query(rect);
    const out: ShapeView[] = [];
    for (const id of candidates) {
      const shape = layer.shapes.get(id);
      if (shape && intersects(visualBounds(shape, lookup), rect)) out.push(shape);
    }
    out.sort((a, b) => (layer.zIndex.get(a.id) ?? 0) - (layer.zIndex.get(b.id) ?? 0));
    return out;
  }

  /** Candidate shape IDs intersecting `rect`, sorted back to front (for viewport culling). */
  queryIdsInRect(rect: Rect): NodeId[] {
    const layer = this.#visible;
    const candidates = layer.index.query(rect);
    candidates.sort((a, b) => (layer.zIndex.get(a) ?? 0) - (layer.zIndex.get(b) ?? 0));
    return candidates;
  }

  /** Topmost shape under `p` via R-Tree candidate search + exact z-ordered hit check. */
  hitTest(p: Point, tolerance = 6, filter?: (s: ShapeView) => boolean): NodeId | undefined {
    const layer = this.#visible;
    const lookup = (id: NodeId): ShapeView | undefined => layer.shapes.get(id);
    const candidates = layer.index.queryPoint(p, tolerance + 4);
    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => (layer.zIndex.get(b) ?? 0) - (layer.zIndex.get(a) ?? 0));
    for (const id of candidates) {
      const shape = layer.shapes.get(id);
      if (!shape) continue;
      if (filter && !filter(shape)) continue;
      if (containsPoint(shape, p, lookup, tolerance)) return id;
    }
    return undefined;
  }

  /** Show a past version instead of the live document (null = back to live). Animated. */
  setPreview(shapes: readonly ShapeView[] | null): void {
    const before = this.#visible;
    if (shapes) {
      const preview = createLayer();
      for (let i = 0; i < shapes.length; i++) {
        const s = shapes[i];
        if (!s) continue;
        preview.shapes.set(s.id, s);
        preview.order.push(s.id);
        preview.zIndex.set(s.id, i);
        registerArrowLinks(preview, s);
      }
      const lookup = (id: NodeId): ShapeView | undefined => preview.shapes.get(id);
      preview.index.bulkLoad(shapes.map((s) => ({ id: s.id, rect: visualBounds(s, lookup) })));
      this.#preview = preview;
    } else {
      this.#preview = undefined;
    }
    const after = this.#visible;
    for (const id of before.shapes.keys()) if (before.shapes.get(id) !== after.shapes.get(id)) this.dirty.add(id);
    for (const id of after.shapes.keys()) if (before.shapes.get(id) !== after.shapes.get(id)) this.dirty.add(id);
    this.orderDirty = true;
    this.animate = true;
    this.version += 1;
  }

  addLocal(shapes: readonly ShapeView[], seq: number): void {
    const t0 = performance.now();
    const bulkInit = this.#live.shapes.size === 0 && shapes.length >= 250;
    for (const shape of shapes) {
      if (!this.#live.shapes.has(shape.id)) {
        this.#live.zIndex.set(shape.id, this.#live.order.length);
        this.#live.order.push(shape.id);
        this.#markOrder();
      }
      this.#set(shape, seq, !bulkInit);
    }
    if (bulkInit) {
      const lookup = (id: NodeId): ShapeView | undefined => this.#live.shapes.get(id);
      this.#live.index.bulkLoad(shapes.map((s) => ({ id: s.id, rect: visualBounds(s, lookup) })));
    }
    this.lastSceneMs = performance.now() - t0;
  }

  updateLocal(updates: ReadonlyArray<{ id: NodeId; patch: Partial<ShapeProps> }>, seq: number): void {
    const t0 = performance.now();
    for (const { id, patch } of updates) {
      const current = this.#live.shapes.get(id);
      if (current) this.#set({ ...current, ...patch }, seq, true);
    }
    this.lastSceneMs = performance.now() - t0;
  }

  removeLocal(ids: readonly NodeId[]): void {
    const t0 = performance.now();
    const removed = new Set(ids);
    for (const id of ids) {
      const prev = this.#live.shapes.get(id);
      if (prev) unregisterArrowLinks(this.#live, prev);
      this.#live.shapes.delete(id);
      this.#live.index.remove(id);
      this.#markDirty(id);
    }
    this.#live.order = this.#live.order.filter((id) => !removed.has(id));
    rebuildZIndex(this.#live);
    this.#markOrder();
    this.lastSceneMs = performance.now() - t0;
  }

  applyPatch(patch: PatchEvent): void {
    const t0 = performance.now();
    this.lastWorkerMs = patch.engineMs;
    const live = this.#live;
    const bulkInit = live.shapes.size === 0 && patch.upserts.length >= 250;
    const changedShapes: ShapeView[] = [];

    for (const shape of patch.upserts) {
      if ((this.#localSeq.get(shape.id) ?? 0) > patch.seq) continue; // stale: a newer local edit is showing
      const prev = live.shapes.get(shape.id);
      if (prev) unregisterArrowLinks(live, prev);
      if (patch.remote && prev && !bulkInit) this.glide.add(shape.id);
      live.shapes.set(shape.id, shape);
      registerArrowLinks(live, shape);
      if (!bulkInit) changedShapes.push(shape);
      this.#markDirty(shape.id);
    }

    if (!bulkInit) {
      for (const shape of changedShapes) {
        this.#indexShapeAndArrows(live, shape);
      }
    }

    if (patch.removes.length > 0) {
      const removed = new Set(patch.removes);
      for (const id of removed) {
        const prev = live.shapes.get(id);
        if (prev) unregisterArrowLinks(live, prev);
        live.shapes.delete(id);
        live.index.remove(id);
        this.#markDirty(id);
      }
      live.order = live.order.filter((id) => !removed.has(id));
      rebuildZIndex(live);
      this.#markOrder();
    }

    if (patch.order) {
      // A remote patch can carry an order computed before the worker saw our newest
      // optimistic creates. Keep those at the end until their own patch arrives.
      const inOrder = new Set(patch.order);
      const localOnly = live.order.filter(
        (id) => !inOrder.has(id) && live.shapes.has(id) && (this.#localSeq.get(id) ?? 0) > patch.seq,
      );
      live.order = [...patch.order, ...localOnly];
      rebuildZIndex(live);
      this.#markOrder();
    }

    if (bulkInit) {
      const lookup = (id: NodeId): ShapeView | undefined => live.shapes.get(id);
      const items: Array<{ id: NodeId; rect: Rect }> = [];
      for (const s of live.shapes.values()) items.push({ id: s.id, rect: visualBounds(s, lookup) });
      live.index.bulkLoad(items);
    }
    this.lastSceneMs = performance.now() - t0;
  }

  get #visible(): Layer {
    return this.#preview ?? this.#live;
  }

  #set(shape: ShapeView, seq: number, updateIndex: boolean): void {
    const prev = this.#live.shapes.get(shape.id);
    if (prev) unregisterArrowLinks(this.#live, prev);
    this.#live.shapes.set(shape.id, shape);
    registerArrowLinks(this.#live, shape);
    this.#localSeq.set(shape.id, seq);
    if (updateIndex) this.#indexShapeAndArrows(this.#live, shape);
    this.#markDirty(shape.id);
  }

  #indexShapeAndArrows(layer: Layer, shape: ShapeView): void {
    const lookup = (id: NodeId): ShapeView | undefined => layer.shapes.get(id);
    layer.index.upsert(shape.id, visualBounds(shape, lookup));
    const arrows = layer.attachedArrows.get(shape.id);
    if (arrows) {
      for (const arrowId of arrows) {
        const arrow = layer.shapes.get(arrowId);
        if (arrow) {
          layer.index.upsert(arrowId, visualBounds(arrow, lookup));
          if (layer === this.#live && !this.#preview) this.dirty.add(arrowId);
        }
      }
    }
  }

  // While previewing, live changes aren't visible, so they don't need a redraw.
  #markDirty(id: NodeId): void {
    if (!this.#preview) this.dirty.add(id);
    this.version += 1;
  }

  #markOrder(): void {
    if (!this.#preview) this.orderDirty = true;
    this.version += 1;
  }
}
