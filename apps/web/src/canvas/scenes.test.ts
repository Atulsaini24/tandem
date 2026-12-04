import { describe, expect, it } from "vitest";
import { SCENE_PRESETS } from "./scene-presets";
import { parseScene, sceneRadius } from "./scenes";

const scene = (object: Record<string, unknown>) => parseScene(JSON.stringify({ title: "t", objects: [{ label: "it", ...object }] }));
/** The object we made (the composer may add a ground or lights around it). */
const one = (object: Record<string, unknown>) => {
  const spec = scene(object);
  return spec && { ...spec, objects: spec.objects.filter((o) => o.label === "it") };
};

describe("3D scene specs", () => {
  it("rejects anything that isn't a scene", () => {
    for (const bad of [undefined, "", "not json", "42", "null", JSON.stringify({ objects: [] }), JSON.stringify({ objects: "x" })]) expect(parseScene(bad)).toBeUndefined();
  });

  it("fills in defaults and clamps sizes and speeds to sane ranges", () => {
    const o = one({ shape: "teapot", size: [999, -5, "x"], speed: 1e6, orbitRadius: -3 })?.objects[0];
    expect(o?.shape).toBe("box"); // unknown shapes become boxes
    // Sizes are clamped, then the scene is scaled to a viewable size (proportions kept).
    expect(o?.size.every((n) => Number.isFinite(n) && n > 0 && n <= 20)).toBe(true);
    expect(o?.speed).toBeLessThanOrEqual(5);
    expect(o?.orbitRadius).toBeGreaterThanOrEqual(0);
    expect(o?.material).toBe("matte");
  });

  it("normalizes colors: hex, short hex and names", () => {
    expect(one({ color: "#ABC" })?.objects[0]?.color).toBe("#aabbcc");
    expect(one({ color: "red" })?.objects[0]?.color).toBe("#ff5a5a");
    expect(one({ color: "javascript:alert(1)" })?.objects[0]?.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("only loads 3D models from https .glb/.gltf links", () => {
    expect(one({ shape: "model", url: "http://x.com/a.glb" })?.objects ?? []).toEqual([]);
    expect(one({ shape: "box", url: "https://x.com/a.glb\" onload=\"x" })?.objects[0]?.url).toBe("");
    expect(one({ shape: "model", url: "https://x.com/a.glb" })?.objects[0]?.url).toBe("https://x.com/a.glb");
  });

  it("a glowing light source spins instead of orbiting", () => {
    expect(one({ shape: "sphere", glow: true, motion: "orbit" })?.objects[0]?.motion).toBe("spin");
  });

  it("caps the number of objects and trims labels", () => {
    const objects = Array.from({ length: 500 }, (_, i) => ({ shape: "box", label: "x".repeat(200), position: [i, 0, 0] }));
    const spec = parseScene(JSON.stringify({ objects }));
    expect(spec && spec.objects.length).toBeLessThan(500);
    expect(spec?.objects[0]?.label.length).toBeLessThanOrEqual(40);
  });

  it("every built-in scene parses, with finite numbers and a usable camera distance", () => {
    expect(SCENE_PRESETS.length).toBeGreaterThan(0);
    for (const preset of SCENE_PRESETS) {
      const spec = parseScene(JSON.stringify(preset.spec));
      expect(spec, preset.id).toBeDefined();
      if (!spec) continue;
      const numbers = spec.objects.flatMap((o) => [...o.position, ...o.size, ...o.rotation, o.speed, o.orbitRadius]);
      expect(numbers.every(Number.isFinite), preset.id).toBe(true);
      const r = sceneRadius(spec);
      expect(r > 0 && r < 1000, preset.id).toBe(true);
    }
  });
});
