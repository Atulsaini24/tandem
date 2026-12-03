import type { NodeId } from "@canvas/doc";
import type { Point } from "./viewport";
import type { Rect } from "./geometry";

interface Entry {
  readonly id: NodeId;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface RTreeNode {
  leaf: boolean;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  children: Array<RTreeNode | Entry>;
}

const MAX_ENTRIES = 16;
const MIN_ENTRIES = 6;

function createNode(leaf: boolean): RTreeNode {
  return { leaf, minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, children: [] };
}

function calcBBox(node: RTreeNode): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of node.children) {
    if (c.minX < minX) minX = c.minX;
    if (c.minY < minY) minY = c.minY;
    if (c.maxX > maxX) maxX = c.maxX;
    if (c.maxY > maxY) maxY = c.maxY;
  }
  node.minX = minX;
  node.minY = minY;
  node.maxX = maxX;
  node.maxY = maxY;
}

function area(minX: number, minY: number, maxX: number, maxY: number): number {
  return Math.max(0, maxX - minX) * Math.max(0, maxY - minY);
}

function enlargement(node: RTreeNode, entry: Entry): number {
  const nextArea = area(
    Math.min(node.minX, entry.minX),
    Math.min(node.minY, entry.minY),
    Math.max(node.maxX, entry.maxX),
    Math.max(node.maxY, entry.maxY),
  );
  return nextArea - area(node.minX, node.minY, node.maxX, node.maxY);
}

function intersectsBox(
  aMinX: number,
  aMinY: number,
  aMaxX: number,
  aMaxY: number,
  bMinX: number,
  bMinY: number,
  bMaxX: number,
  bMaxY: number,
): boolean {
  return aMinX <= bMaxX && aMaxX >= bMinX && aMinY <= bMaxY && aMaxY >= bMinY;
}

/**
 * 2D R-Tree spatial index for O(log N) hit-testing, marquee queries, snapping,
 * and viewport culling across 50,000+ canvas shapes.
 *
 * Tracks entries by `NodeId` for O(1) lookup on update/remove and supports
 * Sort-Tile-Recursive (STR) bulk loading for large initial loads.
 */
export class SpatialIndex {
  #root: RTreeNode = createNode(true);
  readonly #byId = new Map<NodeId, Entry>();

  get size(): number {
    return this.#byId.size;
  }

  clear(): void {
    this.#root = createNode(true);
    this.#byId.clear();
  }

  getBounds(id: NodeId): Rect | undefined {
    const e = this.#byId.get(id);
    if (!e) return undefined;
    return { x: e.minX, y: e.minY, w: e.maxX - e.minX, h: e.maxY - e.minY };
  }

  upsert(id: NodeId, rect: Rect): void {
    const existing = this.#byId.get(id);
    const minX = rect.x;
    const minY = rect.y;
    const maxX = rect.x + rect.w;
    const maxY = rect.y + rect.h;
    if (existing) {
      if (existing.minX === minX && existing.minY === minY && existing.maxX === maxX && existing.maxY === maxY) {
        return;
      }
      this.#removeEntry(existing);
      existing.minX = minX;
      existing.minY = minY;
      existing.maxX = maxX;
      existing.maxY = maxY;
      this.#insertEntry(existing);
      return;
    }
    const entry: Entry = { id, minX, minY, maxX, maxY };
    this.#byId.set(id, entry);
    this.#insertEntry(entry);
  }

  remove(id: NodeId): void {
    const existing = this.#byId.get(id);
    if (!existing) return;
    this.#byId.delete(id);
    this.#removeEntry(existing);
  }

  /** Bulk load via Sort-Tile-Recursive (STR), replacing any existing entries. */
  bulkLoad(items: ReadonlyArray<{ readonly id: NodeId; readonly rect: Rect }>): void {
    this.clear();
    if (items.length === 0) return;
    const entries: Entry[] = [];
    for (const item of items) {
      const entry: Entry = {
        id: item.id,
        minX: item.rect.x,
        minY: item.rect.y,
        maxX: item.rect.x + item.rect.w,
        maxY: item.rect.y + item.rect.h,
      };
      this.#byId.set(item.id, entry);
      entries.push(entry);
    }
    this.#root = this.#buildSTR(entries);
  }

  /** Return all candidate NodeIds whose indexed bounds intersect `rect`. */
  query(rect: Rect): NodeId[] {
    const minX = rect.x;
    const minY = rect.y;
    const maxX = rect.x + rect.w;
    const maxY = rect.y + rect.h;
    const out: NodeId[] = [];
    if (this.#root.children.length === 0) return out;
    if (!intersectsBox(this.#root.minX, this.#root.minY, this.#root.maxX, this.#root.maxY, minX, minY, maxX, maxY)) {
      return out;
    }

    const stack: RTreeNode[] = [this.#root];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      if (node.leaf) {
        for (const c of node.children) {
          const entry = c as Entry;
          if (intersectsBox(entry.minX, entry.minY, entry.maxX, entry.maxY, minX, minY, maxX, maxY)) {
            out.push(entry.id);
          }
        }
      } else {
        for (const c of node.children) {
          const child = c as RTreeNode;
          if (intersectsBox(child.minX, child.minY, child.maxX, child.maxY, minX, minY, maxX, maxY)) {
            stack.push(child);
          }
        }
      }
    }
    return out;
  }

  /** Return all candidate NodeIds within `margin` of world point `p`. */
  queryPoint(p: Point, margin = 0): NodeId[] {
    return this.query({ x: p.x - margin, y: p.y - margin, w: margin * 2, h: margin * 2 });
  }

  // --- R-Tree internals ----------------------------------------------------

  #buildSTR(items: Entry[]): RTreeNode {
    if (items.length <= MAX_ENTRIES) {
      const leaf = createNode(true);
      leaf.children = items;
      calcBBox(leaf);
      return leaf;
    }

    const leafCount = Math.ceil(items.length / MAX_ENTRIES);
    const slices = Math.ceil(Math.sqrt(leafCount));
    const perSlice = Math.ceil(items.length / slices);

    items.sort((a, b) => a.minX + a.maxX - (b.minX + b.maxX));
    const leafNodes: RTreeNode[] = [];
    for (let i = 0; i < items.length; i += perSlice) {
      const slice = items.slice(i, i + perSlice);
      slice.sort((a, b) => a.minY + a.maxY - (b.minY + b.maxY));
      for (let j = 0; j < slice.length; j += MAX_ENTRIES) {
        const leaf = createNode(true);
        leaf.children = slice.slice(j, j + MAX_ENTRIES);
        calcBBox(leaf);
        leafNodes.push(leaf);
      }
    }

    let level: RTreeNode[] = leafNodes;
    while (level.length > 1) {
      const parents: RTreeNode[] = [];
      for (let i = 0; i < level.length; i += MAX_ENTRIES) {
        const parent = createNode(false);
        parent.children = level.slice(i, i + MAX_ENTRIES);
        calcBBox(parent);
        parents.push(parent);
      }
      level = parents;
    }
    return level[0] ?? createNode(true);
  }

  #insertEntry(entry: Entry): void {
    const path: RTreeNode[] = [];
    let node = this.#root;

    while (!node.leaf) {
      path.push(node);
      let bestChild: RTreeNode | undefined;
      let minEnlarge = Infinity;
      let minArea = Infinity;

      for (const c of node.children) {
        const child = c as RTreeNode;
        const e = enlargement(child, entry);
        const a = area(child.minX, child.minY, child.maxX, child.maxY);
        if (e < minEnlarge || (e === minEnlarge && a < minArea)) {
          minEnlarge = e;
          minArea = a;
          bestChild = child;
        }
      }
      if (!bestChild) break;
      node = bestChild;
    }

    node.children.push(entry);
    this.#expandBBox(node, entry);

    let splitNode: RTreeNode | undefined = node.children.length > MAX_ENTRIES ? this.#split(node) : undefined;

    for (let i = path.length - 1; i >= 0; i--) {
      const parent = path[i];
      if (!parent) continue;
      if (splitNode) {
        parent.children.push(splitNode);
        calcBBox(parent);
        splitNode = parent.children.length > MAX_ENTRIES ? this.#split(parent) : undefined;
      } else {
        this.#expandBBox(parent, entry);
      }
    }

    if (splitNode) {
      const newRoot = createNode(false);
      newRoot.children = [this.#root, splitNode];
      calcBBox(newRoot);
      this.#root = newRoot;
    }
  }

  #removeEntry(entry: Entry): void {
    const path: Array<{ node: RTreeNode; index: number }> = [];
    if (!this.#findPath(this.#root, entry, path)) return;

    const leafStep = path.pop();
    if (!leafStep) return;
    leafStep.node.children.splice(leafStep.index, 1);

    const reinsert: Entry[] = [];
    let current = leafStep.node;

    for (let i = path.length - 1; i >= 0; i--) {
      const step = path[i];
      if (!step) continue;
      if (current.children.length < MIN_ENTRIES) {
        step.node.children.splice(step.index, 1);
        this.#collectEntries(current, reinsert);
      } else {
        calcBBox(current);
      }
      current = step.node;
    }

    if (this.#root.children.length === 0) {
      this.#root = createNode(true);
    } else if (!this.#root.leaf && this.#root.children.length === 1) {
      this.#root = (this.#root.children[0] as RTreeNode | undefined) ?? createNode(true);
    } else {
      calcBBox(this.#root);
    }

    for (const orphan of reinsert) this.#insertEntry(orphan);
  }

  #findPath(node: RTreeNode, target: Entry, path: Array<{ node: RTreeNode; index: number }>): boolean {
    if (!intersectsBox(node.minX, node.minY, node.maxX, node.maxY, target.minX, target.minY, target.maxX, target.maxY)) {
      return false;
    }
    if (node.leaf) {
      const idx = node.children.indexOf(target);
      if (idx !== -1) {
        path.push({ node, index: idx });
        return true;
      }
      return false;
    }
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i] as RTreeNode | undefined;
      if (!child) continue;
      path.push({ node, index: i });
      if (this.#findPath(child, target, path)) return true;
      path.pop();
    }
    return false;
  }

  #collectEntries(node: RTreeNode, out: Entry[]): void {
    if (node.leaf) {
      for (const c of node.children) out.push(c as Entry);
    } else {
      for (const c of node.children) this.#collectEntries(c as RTreeNode, out);
    }
  }

  #expandBBox(node: RTreeNode, entry: Entry): void {
    if (entry.minX < node.minX) node.minX = entry.minX;
    if (entry.minY < node.minY) node.minY = entry.minY;
    if (entry.maxX > node.maxX) node.maxX = entry.maxX;
    if (entry.maxY > node.maxY) node.maxY = entry.maxY;
  }

  #split(node: RTreeNode): RTreeNode {
    const items = node.children;
    // Choose split axis (x or y) with smallest total perimeter across sorted splits
    let bestAxis: "x" | "y" = "x";
    let bestIndex = Math.floor(items.length / 2);
    let bestCost = Infinity;

    for (const axis of ["x", "y"] as const) {
      items.sort((a, b) => (axis === "x" ? a.minX - b.minX || a.maxX - b.maxX : a.minY - b.minY || a.maxY - b.maxY));
      for (let k = MIN_ENTRIES; k <= items.length - MIN_ENTRIES; k++) {
        const left = bboxRange(items, 0, k);
        const right = bboxRange(items, k, items.length);
        const cost = left.perim + right.perim;
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestIndex = k;
        }
      }
    }

    items.sort((a, b) =>
      bestAxis === "x" ? a.minX - b.minX || a.maxX - b.maxX : a.minY - b.minY || a.maxY - b.maxY,
    );
    const rightNode = createNode(node.leaf);
    rightNode.children = items.splice(bestIndex);
    calcBBox(node);
    calcBBox(rightNode);
    return rightNode;
  }
}

function bboxRange(items: ReadonlyArray<{ minX: number; minY: number; maxX: number; maxY: number }>, start: number, end: number): { perim: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = start; i < end; i++) {
    const it = items[i];
    if (!it) continue;
    if (it.minX < minX) minX = it.minX;
    if (it.minY < minY) minY = it.minY;
    if (it.maxX > maxX) maxX = it.maxX;
    if (it.maxY > maxY) maxY = it.maxY;
  }
  return { perim: (maxX - minX) + (maxY - minY) };
}
