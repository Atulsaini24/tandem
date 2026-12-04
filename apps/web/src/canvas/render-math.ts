import type { ShapeView } from "@canvas/doc";
import type { Rect } from "./geometry";
import type { Point } from "./viewport";

/**
 * The renderer's pure logic: poses and animation, culling bounds, grid fade and pen paths.
 * Kept free of PixiJS so it runs (and is tested) without a GPU.
 */

/** Geometry a node is drawn with right now (it may be mid-animation). */
export interface Pose {
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  alpha: number;
}

export interface Tween {
  readonly from: Pose;
  readonly to: Pose;
  elapsed: number;
  /** Destroy the node when the tween ends (it faded out of existence). */
  readonly dispose: boolean;
  /** How long it runs (ms). */
  readonly ms: number;
}

/**
 * A remote move glides this long: about one burst of someone else's drag (their client
 * sends every ~50 ms, the network bunches them), so a stream of updates reads as motion.
 */
export const GLIDE_MS = 120;

export const easeOutCubic = (t: number): number => 1 - (1 - t) ** 3;
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
/** A springy 0→1 (overshoots, then settles) for pop-in effects. */
export const springPop = (t: number): number => 1 - Math.exp(-7 * t) * Math.cos(11 * t);

export const poseOf = (v: ShapeView, alpha = 1): Pose => ({ x: v.x, y: v.y, w: v.w, h: v.h, rotation: v.rotation ?? 0, alpha });

/** Same geometry (alpha aside: fades don't count as moves). */
export const samePose = (a: Pose, b: Pose): boolean => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.rotation === b.rotation;

/** Advance a tween by dtMs: the pose to draw now, and whether it has finished. */
export function stepTween(tween: Tween, dtMs: number): { pose: Pose; done: boolean } {
  tween.elapsed += dtMs;
  const t = easeOutCubic(Math.min(1, tween.ms > 0 ? tween.elapsed / tween.ms : 1));
  const { from, to } = tween;
  return {
    pose: {
      x: lerp(from.x, to.x, t),
      y: lerp(from.y, to.y, t),
      w: lerp(from.w, to.w, t),
      h: lerp(from.h, to.h, t),
      rotation: lerp(from.rotation, to.rotation, t),
      alpha: lerp(from.alpha, to.alpha, t),
    },
    done: tween.elapsed >= tween.ms,
  };
}

/** How far past the visible world the renderer keeps shapes mounted (world units). */
export const cullPad = (zoom: number): number => Math.max(250, 200 / zoom);

/** The padded world rect whose shapes are mounted. */
export function cullRectFor(visible: Rect, zoom: number): Rect {
  const pad = cullPad(zoom);
  return { x: visible.x - pad, y: visible.y - pad, w: visible.w + pad * 2, h: visible.h + pad * 2 };
}

/**
 * Whether the mounted set must be recomputed: nothing culled yet, zoom changed by more
 * than 25%, or the view came within a quarter pad of the culled rect's edge.
 */
export function needsRecull(visible: Rect, zoom: number, last: Rect | undefined, lastZoom: number): boolean {
  if (!last || lastZoom <= 0) return true;
  if (Math.abs(zoom - lastZoom) / lastZoom > 0.25) return true;
  const margin = cullPad(zoom) * 0.25;
  return visible.x < last.x + margin || visible.y < last.y + margin || visible.x + visible.w > last.x + last.w - margin || visible.y + visible.h > last.y + last.h - margin;
}

/** The dot grid fades out when zoomed far out, before it turns into noise. */
export const gridAlpha = (zoom: number): number => Math.min(1, Math.max(0, (zoom - 0.3) / 0.4));

/** Pen points ("x,y x,y" in 0..1 of the box) in the holder's local frame, centered on the box. */
export function parsePath(points: string | undefined, w: number, h: number): Point[] {
  if (!points) return [];
  const out: Point[] = [];
  for (const pair of points.split(" ")) {
    const comma = pair.indexOf(",");
    const x = Number(pair.slice(0, comma));
    const y = Number(pair.slice(comma + 1));
    if (comma > 0 && Number.isFinite(x) && Number.isFinite(y)) out.push({ x: (x - 0.5) * w, y: (y - 0.5) * h });
  }
  return out;
}

/**
 * The resolution to draw shape text at, for this many screen pixels per world unit: the
 * first step at or above it (so text is never magnified), never below 2 (the default).
 */
const TEXT_STEPS = [2, 3, 4, 6, 8, 12] as const;
export const textResolution = (pixelsPerUnit: number): number => TEXT_STEPS.find((step) => step >= pixelsPerUnit - 0.05) ?? 12;
