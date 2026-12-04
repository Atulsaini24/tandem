import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatOptions, isHosted, listModels, OLLAMA_URL } from "./ai-models";
import { currentIce, DEFAULT_ICE, loadIceServers, parseIceEnv, resetIce } from "./ice";

beforeEach(() => {
  vi.stubGlobal("location", { protocol: "https:", host: "tandem.example", hostname: "tandem.example", origin: "https://tandem.example" });
  vi.stubEnv("VITE_SYNC_URL", "same-origin");
  resetIce();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ICE servers for calls", () => {
  it("uses the server's list (with TURN) once loaded, and only asks once", async () => {
    const turn = [{ urls: "turn:relay:3478", username: "u", credential: "c" }];
    const fetch = vi.fn(async (url: string | URL | Request) => (void url, Response.json({ iceServers: turn })));
    expect(currentIce()).toEqual(DEFAULT_ICE); // STUN until the answer arrives
    await Promise.all([loadIceServers(fetch), loadIceServers(fetch)]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://tandem.example/ice");
    expect(currentIce()).toEqual(turn);
  });

  it("keeps STUN when the server is unreachable or has nothing", async () => {
    await loadIceServers(async () => {
      throw new Error("offline");
    });
    expect(currentIce()).toEqual(DEFAULT_ICE);
    resetIce();
    await loadIceServers(async () => Response.json({ iceServers: [] }));
    expect(currentIce()).toEqual(DEFAULT_ICE);
  });

  it("parses a VITE_ICE_SERVERS override, ignoring junk", () => {
    expect(parseIceEnv('[{"urls":"stun:x"}]')).toEqual([{ urls: "stun:x" }]);
    expect(parseIceEnv("{oops")).toBeUndefined();
    expect(parseIceEnv('{"urls":"x"}')).toBeUndefined();
    expect(parseIceEnv(undefined)).toBeUndefined();
  });
});

describe("which AI answers", () => {
  it("prefers Ollama on this computer when it's running", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => (String(url).startsWith(OLLAMA_URL) ? Response.json({ models: [{ name: "qwen3:4b", size: 2.5e9 }] }) : Response.json({ models: [{ name: "hosted:llama", size: 0 }] })));
    expect((await listModels(fetch as typeof globalThis.fetch)).map((m) => m.name)).toEqual(["qwen3:4b"]);
  });

  it("falls back to the server's hosted AI (phones, the deployed site)", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).startsWith(OLLAMA_URL)) throw new TypeError("connection refused");
      return Response.json({ models: [{ name: "hosted:llama", size: 0 }, { name: "hosted-vision:scout", size: 0 }] });
    });
    const models = await listModels(fetch as typeof globalThis.fetch);
    expect(models.map((m) => m.name)).toEqual(["hosted:llama", "hosted-vision:scout"]);
    expect(models[0]?.blurb).toMatch(/Hosted/);
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("https://tandem.example/ai/api/tags");
  });

  it("reports no AI when neither answers", async () => {
    expect(await listModels((async () => new Response("", { status: 404 })) as typeof globalThis.fetch)).toEqual([]);
  });

  it("sends hosted models to the server and local ones to Ollama", () => {
    expect(isHosted("hosted:llama")).toBe(true);
    expect(isHosted("qwen3:4b")).toBe(false);
    expect(chatOptions("hosted:llama").url).toBe("https://tandem.example/ai");
    expect(chatOptions("qwen3:4b")).toEqual({ url: OLLAMA_URL, model: "qwen3:4b", think: false });
  });
});
