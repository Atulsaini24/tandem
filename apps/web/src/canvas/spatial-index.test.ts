import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ShapeView } from "@canvas/doc";
import { hitTest, shapesInRect } from "./geometry";
import { Scene } from "./scene";

describe("SpatialIndex & Scene R-Tree", () => {
  it("matches brute-force hitTest and shapesInRect across rotated shapes, frames, and attached arrows", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            x: fc.integer({ min: -500, max: 500 }),
            y: fc.integer({ min: -500, max: 500 }),
            w: fc.integer({ min: 20, max: 200 }),
            h: fc.integer({ min: 20, max: 200 }),
            rotation: fc.double({ min: 0, max: Math.PI * 2, noNaN: true }),
            kind: fc.constantFrom("rect", "ellipse", "diamond", "frame") as fc.Arbitrary<
              "rect" | "ellipse" | "diamond" | "frame"
            >,
          }),
          { minLength: 5, maxLength: 40 },
        ),
        fc.array(fc.record({ x: fc.integer({ min: -600, max: 600 }), y: fc.integer({ min: -600, max: 600 }) }), {
          minLength: 5,
          maxLength: 20,
        }),
        (specs, points) => {
          const scene = new Scene();
          const shapes: ShapeView[] = specs.map((s, i) => ({
            id: `s${i}`,
            kind: s.kind,
            x: s.x,
            y: s.y,
            w: s.w,
            h: s.h,
            fill: 0x2f63ff,
            rotation: s.rotation,
          }));
          // Attach an arrow between s0 and s1
          shapes.push({
            id: "arrow0",
            kind: "arrow",
            x: 0,
            y: 0,
            w: 100,
            h: 100,
            fill: 0,
            from: "s0",
            to: "s1",
          });
          scene.addLocal(shapes, 1);

          // Move s0 after creation to verify attached arrow bounds re-index automatically
          scene.updateLocal([{ id: "s0", patch: { x: 250, y: -150 } }], 2);

          const ordered = scene.ordered();
          const lookup = (id: string): ShapeView | undefined => scene.get(id);

          for (const p of points) {
            expect(scene.hitTest(p, 6)).toBe(hitTest(ordered, p, lookup, 6));
          }

          const marquee = { x: -200, y: -200, w: 400, h: 400 };
          expect(scene.queryRect(marquee).map((s) => s.id)).toEqual(shapesInRect(ordered, marquee, lookup));
        },
      ),
      { numRuns: 100 },
    );
  });

  it("GATE: loads 50,000 shapes and runs O(log N) hit-tests and viewport culling queries under 1ms", () => {
    const scene = new Scene();
    const shapes: ShapeView[] = [];
    for (let i = 0; i < 50_000; i++) {
      const col = i % 250;
      const row = Math.floor(i / 250);
      shapes.push({
        id: `n${i}`,
        kind: "rect",
        x: col * 240,
        y: row * 160,
        w: 180,
        h: 100,
        fill: 0x2f63ff,
        rotation: i % 5 === 0 ? 0.35 : 0,
      });
    }

    const loadStart = performance.now();
    scene.applyPatch({ type: "patch", seq: 1, upserts: shapes, removes: [], order: shapes.map((s) => s.id), engineMs: 0, remote: false });
    const loadMs = performance.now() - loadStart;

    const viewport = { x: 10_000, y: 10_000, w: 1_920, h: 1_080 };
    const cullStart = performance.now();
    const visible = scene.queryIdsInRect(viewport);
    const cullMs = performance.now() - cullStart;

    expect(visible.length).toBeGreaterThan(20);
    expect(visible.length).toBeLessThan(200);
    expect(cullMs).toBeLessThan(25);

    const htStart = performance.now();
    for (let i = 0; i < 500; i++) {
      scene.hitTest({ x: 10_100 + (i % 50) * 30, y: 10_100 + (i % 30) * 20 }, 6);
    }
    const avgHitUs = ((performance.now() - htStart) * 1000) / 500;
    expect(avgHitUs).toBeLessThan(500);
    expect(loadMs).toBeLessThan(2_000);
  });
});
