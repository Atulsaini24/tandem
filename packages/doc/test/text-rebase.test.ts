import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { CanvasDocument, diffSplice, mergeText, rebaseSplice, type ShapeProps } from "../src/index.js";

const note: ShapeProps = { kind: "rect", x: 0, y: 0, w: 200, h: 120, fill: 0xffd84d, label: "Launch plan" };

describe("typing into the same note", () => {
  it("keeps both changes when they are apart", () => {
    expect(mergeText("Launch plan", "Launch plan v2", "Our Launch plan")).toBe("Our Launch plan v2");
    expect(mergeText("abc", "abXc", "aYbc")).toBe("aYbXc");
  });

  it("never deletes the other person's new text, even inside my selection", () => {
    // I delete "plan"; meanwhile they typed "big " inside it.
    expect(mergeText("Launch plan", "Launch ", "Launch pl big an")).toBe("Launch  big ");
    // I delete "two "; they change "three" to "3". The diff would call my change "wo t",
    // which overlaps theirs: it slides to the equivalent "two " instead.
    expect(mergeText("one two three", "one three", "one two 3")).toBe("one 3");
    expect(rebaseSplice("one two three", "one three", "one two 3")).toEqual([{ index: 4, deleteCount: 4, insert: "" }]);
    // We both delete the same word: it goes once, nothing else does.
    expect(mergeText("a big cat", "a cat", "a cat")).toBe("a cat");
  });

  it("counts emoji as one letter", () => {
    expect(mergeText("🎉 go", "🎉 go now", "🎉🎉 go")).toBe("🎉🎉 go now");
  });

  it("two editors typing from the same base end up with both edits on every replica", () => {
    const ann = new CanvasDocument("ann");
    const bob = new CanvasDocument("bob");
    ann.createShapes([{ id: "n", props: note }]);
    bob.merge(ann.state);

    // Bob types first and Ann receives it; Ann's box still shows the old text.
    ann.merge(bob.setLabelText("n", "Our Launch plan", undefined, "Launch plan"));
    // Ann's change, made against what her box showed, lands on top of Bob's.
    const delta = ann.setLabelText("n", "Launch plan v2", undefined, "Launch plan");
    bob.merge(delta);

    expect(ann.shape("n")?.label).toBe("Our Launch plan v2");
    expect(bob.shape("n")?.label).toBe("Our Launch plan v2");
  });

  it("without a base, the whole text wins (the old behaviour, still used to revert)", () => {
    const doc = new CanvasDocument("a");
    doc.createShapes([{ id: "n", props: note }]);
    doc.setLabelText("n", "Reverted");
    expect(doc.shape("n")?.label).toBe("Reverted");
  });
});

describe("mergeText, for any edits", () => {
  const text = fc.string({ unit: fc.constantFrom("a", "b", " ", "é", "🎉"), maxLength: 12 });
  it("keeps their inserted text, and is a no-op when either side changed nothing", () => {
    fc.assert(
      fc.property(text, text, text, (base, mine, theirs) => {
        expect(mergeText(base, base, theirs)).toBe(theirs);
        expect(mergeText(base, mine, base)).toBe(mine);
        expect(mergeText(base, mine, theirs)).toContain(diffSplice(base, theirs).insert);
      }),
      { numRuns: 2000 },
    );
  });
});
