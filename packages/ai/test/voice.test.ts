import { describe, expect, it } from "vitest";
import { runMeeting, runVoiceCommand, VOICE_ACTIONS } from "../src/index.js";

/** A fake model: streams `reply` as Ollama NDJSON in small pieces, and records the request. */
function model(reply: string) {
  const seen: { body?: { messages: Array<{ role: string; content: string }>; format?: unknown } } = {};
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    seen.body = JSON.parse(String(init?.body)) as NonNullable<typeof seen.body>;
    const lines = [];
    for (let i = 0; i < reply.length; i += 5) lines.push(JSON.stringify({ message: { content: reply.slice(i, i + 5) }, done: false }));
    lines.push(JSON.stringify({ message: { content: "" }, done: true }));
    return new Response(lines.join("\n") + "\n", { status: 200 });
  };
  return { options: { url: "http://ai", model: "m", fetch }, seen };
}

describe("voice commands", () => {
  it("turns a spoken request into an action with notes", async () => {
    const { options, seen } = model(JSON.stringify({ action: "notes", prompt: "launch risks", notes: ["Budget", "  Timeline  ", ""] }));
    const result = await runVoiceCommand("add notes about launch risks: budget and timeline", options);
    expect(result).toEqual({ action: "notes", prompt: "launch risks", notes: ["Budget", "Timeline"] });
    // The model is told the allowed actions and given a schema to fill.
    expect(seen.body?.messages[0]?.content).toContain("flowchart");
    expect(seen.body?.format).toMatchObject({ properties: { action: { enum: VOICE_ACTIONS } } });
  });

  it("an unknown action does nothing, and a missing prompt falls back to what was said", async () => {
    const { options } = model(JSON.stringify({ action: "launch-rockets", notes: [] }));
    expect(await runVoiceCommand("launch the rockets", options)).toEqual({ action: "none", prompt: "launch the rockets", notes: [] });
  });

  it("a garbled reply fails with a clear message (the app shows \"Couldn't understand that\")", async () => {
    const { options } = model("{not json at all");
    await expect(runVoiceCommand("hmm", options)).rejects.toThrow(/wasn't valid JSON/);
  });

  it("caps how much one command can add", async () => {
    const notes = Array.from({ length: 40 }, (_, i) => `note ${i}`);
    const { options } = model(JSON.stringify({ action: "notes", prompt: "p", notes }));
    expect((await runVoiceCommand("lots", options)).notes).toHaveLength(12);
  });

  it("every action the model may pick is one the app handles", () => {
    expect(new Set(VOICE_ACTIONS).size).toBe(VOICE_ACTIONS.length);
    expect(VOICE_ACTIONS).toContain("none");
  });
});

describe("meeting notes", () => {
  it("extracts notes, decisions and actions, and tells the model what's already taken", async () => {
    const { options, seen } = model(
      JSON.stringify({
        notes: ["Pricing is too high", "Beta in March"],
        decisions: ["Ship the beta"],
        actions: [{ task: "Draft pricing", owner: "Ava", due: "Friday" }, { task: "" }, "junk"],
      }),
    );
    const update = await runMeeting("we think pricing is too high... ava will draft pricing by friday", ["Old point"], options);
    expect(update).toEqual({ notes: ["Pricing is too high", "Beta in March"], decisions: ["Ship the beta"], actions: [{ task: "Draft pricing", owner: "Ava", due: "Friday" }] });
    expect(JSON.stringify(seen.body?.messages)).toContain("Old point");
  });

  it("limits each list so one excerpt can't flood the frame", async () => {
    const many = Array.from({ length: 20 }, (_, i) => `item ${i}`);
    const { options } = model(JSON.stringify({ notes: many, decisions: many, actions: many.map((task) => ({ task })) }));
    const update = await runMeeting("long meeting", [], options);
    expect([update.notes.length, update.decisions.length, update.actions.length]).toEqual([4, 3, 5]);
  });
});
