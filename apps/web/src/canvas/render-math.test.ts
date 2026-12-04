import { describe, expect, it } from "vitest";
import type { ShapeView } from "@canvas/doc";
import { GLIDE_MS, cullPad, cullRectFor, easeOutCubic, gridAlpha, needsRecull, parsePath, poseOf, samePose, springPop, stepTween, type Pose, type Tween, textResolution } from "./render-math";

const pose = (x: number, y = 0, alpha = 1): Pose => ({ x, y, w: 100, h: 50, rotation: 0, alpha });
const tween = (from: Pose, to: Pose, ms: number): Tween => ({ from, to, elapsed: 0, dispose: false, ms });

describe("easing", () => {
  it("easeOutCubic runs 0→1, monotonic, front-loaded", () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    let prev = -1;
    for (let t = 0; t <= 1; t += 0.05) {
      expect(easeOutCubic(t)).toBeGreaterThanOrEqual(prev);
      prev = easeOutCubic(t);
    }
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5);
  });

  it("springPop overshoots, then settles at 1", () => {
    const samples = Array.from({ length: 60 }, (_, i) => springPop(i / 20));
    expect(Math.max(...samples)).toBeGreaterThan(1);
    expect(springPop(3)).toBeCloseTo(1, 3);
  });
});

describe("poses", () => {
  it("poseOf reads a shape's geometry, defaulting rotation to 0", () => {
    const view = { id: "a", kind: "rect", x: 5, y: 6, w: 7, h: 8, fill: 0 } as ShapeView;
    expect(poseOf(view)).toEqual({ x: 5, y: 6, w: 7, h: 8, rotation: 0, alpha: 1 });
    expect(poseOf({ ...view, rotation: 0.5 }, 0).rotation).toBe(0.5);
  });

  it("samePose compares geometry, not opacity", () => {
    expect(samePose(pose(1), pose(1, 0, 0))).toBe(true);
    expect(samePose(pose(1), pose(2))).toBe(false);
    expect(samePose(pose(1), { ...pose(1), rotation: 0.1 })).toBe(false);
  });
});

describe("tweens", () => {
  it("move from start to end over their duration and report done", () => {
    const t = tween(pose(0), pose(100), 100);
    const a = stepTween(t, 50);
    expect(a.done).toBe(false);
    expect(a.pose.x).toBeGreaterThan(50); // ease-out: past halfway at half time
    expect(a.pose.x).toBeLessThan(100);
    const b = stepTween(t, 60);
    expect(b.done).toBe(true);
    expect(b.pose.x).toBe(100);
  });

  it("never overshoot the target, even with a long frame", () => {
    const t = tween(pose(0), pose(100), 100);
    expect(stepTween(t, 5_000).pose.x).toBe(100);
  });

  it("a zero-length tween lands immediately", () => {
    expect(stepTween(tween(pose(0), pose(9), 0), 0)).toEqual({ pose: pose(9), done: true });
  });

  it("fade alpha along with geometry", () => {
    const t = tween(pose(0, 0, 0), pose(0, 0, 1), 100);
    expect(stepTween(t, 100).pose.alpha).toBe(1);
  });

  it("a remote drag streamed in bursts reads as continuous motion (glide restarts from where it is)", () => {
    // Updates every 50 ms, but delivered two at a time every 100 ms (network bunching).
    let current = pose(0);
    const xs: number[] = [];
    for (let burst = 1; burst <= 5; burst++) {
      const t = tween(current, pose(burst * 20), GLIDE_MS);
      for (let frame = 0; frame < 6; frame++) {
        current = stepTween(t, 1000 / 60).pose;
        xs.push(current.x);
      }
    }
    // Monotonic, no frame jumps more than a burst's distance, ends near the last target.
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i]).toBeGreaterThanOrEqual(xs[i - 1] ?? 0);
      expect((xs[i] ?? 0) - (xs[i - 1] ?? 0)).toBeLessThan(20);
    }
    expect(xs.at(-1)).toBeGreaterThan(90);
  });
});

describe("culling", () => {
  const view = { x: 0, y: 0, w: 1000, h: 800 };

  it("pads the view, more when zoomed out", () => {
    expect(cullPad(1)).toBe(250);
    expect(cullPad(0.1)).toBe(2000);
    expect(cullRectFor(view, 1)).toEqual({ x: -250, y: -250, w: 1500, h: 1300 });
  });

  it("recomputes only when needed", () => {
    const last = cullRectFor(view, 1);
    expect(needsRecull(view, 1, undefined, 1)).toBe(true); // nothing culled yet
    expect(needsRecull(view, 1, last, 1)).toBe(false); // same view
    expect(needsRecull({ ...view, x: 50 }, 1, last, 1)).toBe(false); // small pan stays inside
    expect(needsRecull({ ...view, x: 200 }, 1, last, 1)).toBe(true); // near the edge
    expect(needsRecull(view, 1.3, last, 1)).toBe(true); // zoom changed >25%
    expect(needsRecull(view, 1.2, last, 1)).toBe(false);
  });
});

describe("grid and paths", () => {
  it("the grid fades out between zoom 0.7 and 0.3", () => {
    expect(gridAlpha(1)).toBe(1);
    expect(gridAlpha(0.7)).toBeCloseTo(1);
    expect(gridAlpha(0.5)).toBeCloseTo(0.5);
    expect(gridAlpha(0.2)).toBe(0);
  });

  it("parses pen points into the box's centered frame and skips junk", () => {
    expect(parsePath("0,0 1,1 0.5,0.5", 100, 50)).toEqual([
      { x: -50, y: -25 },
      { x: 50, y: 25 },
      { x: 0, y: 0 },
    ]);
    expect(parsePath("bad 0.5,x ,1 0.5,0.5", 10, 10)).toEqual([{ x: 0, y: 0 }]);
    expect(parsePath(undefined, 10, 10)).toEqual([]);
  });
});

describe("textResolution", () => {
  it("draws text at least as sharp as the screen shows it, in a few steps", () => {
    expect(textResolution(0.3)).toBe(2);
    expect(textResolution(2)).toBe(2);
    expect(textResolution(2.5)).toBe(3);
    expect(textResolution(5)).toBe(6);
    expect(textResolution(32)).toBe(12);
  });
});
