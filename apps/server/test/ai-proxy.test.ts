import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { streamChat } from "@canvas/ai";
import { createAiProxy, deltaText, pickModel, toOpenAiMessages } from "../src/ai-proxy.js";
import { createIceRoute, STUN } from "../src/ice.js";

/** An OpenAI-style streaming reply, the way Groq sends it. */
function sse(parts: readonly string[]): Response {
  const body = parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function serve(handle: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => boolean): Promise<string> {
  server = createServer((req, res) => {
    if (!handle(req, res)) res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server?.listen(0, resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

describe("hosted AI proxy", () => {
  it("translates Ollama messages and schemas to OpenAI ones", () => {
    const out = toOpenAiMessages([{ role: "user", content: "hi", images: ["AAAA"] }], { type: "object" });
    expect(out[0]).toMatchObject({ role: "system" });
    expect((out[0] as { content: string }).content).toContain('"type":"object"');
    expect(out[1]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } }] });
    expect(deltaText('{"choices":[{"delta":{"content":"x"}}]}')).toBe("x");
    expect(deltaText("garbage")).toBeUndefined();
  });

  it("streams a provider reply back as Ollama NDJSON that the app's client reads", async () => {
    let sent: { model?: string; messages?: unknown[]; response_format?: unknown } | undefined;
    let auth: string | null = null;
    const fake: typeof fetch = async (_url, init) => {
      sent = JSON.parse(String(init?.body)) as typeof sent;
      auth = new Headers(init?.headers).get("authorization");
      return sse(['{"notes":', '["a","b"]}']);
    };
    const base = await serve(createAiProxy({ apiKey: "secret", model: "llama-test", fetch: fake }));

    const tags = (await (await fetch(`${base}/ai/api/tags`)).json()) as { models: Array<{ name: string }> };
    expect(tags.models.map((m) => m.name)).toEqual(["hosted:llama-test"]);

    let text = "";
    let done = false;
    for await (const chunk of streamChat({ url: `${base}/ai`, model: "hosted:llama-test", messages: [{ role: "user", content: "two notes" }], format: { type: "object" } })) {
      text += chunk.content;
      done ||= chunk.done;
    }
    expect(JSON.parse(text)).toEqual({ notes: ["a", "b"] });
    expect(done).toBe(true);
    expect(sent?.model).toBe("llama-test"); // the server's model, whatever the browser asked
    expect(sent?.response_format).toEqual({ type: "json_object" });
    expect(auth).toBe("Bearer secret"); // the key is added by the server, never sent by the browser
  });

  it("rate limits each visitor and explains why", async () => {
    const base = await serve(createAiProxy({ apiKey: "k", perMinute: 2, fetch: async () => sse(["ok"]) }));
    const ask = () => fetch(`${base}/ai/api/chat`, { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }) });
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(200);
    const third = await ask();
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: string }).error).toMatch(/wait a minute/);
  });

  it("refuses photos when no vision model is set, and reports provider failures clearly", async () => {
    const base = await serve(createAiProxy({ apiKey: "k", fetch: async () => new Response("nope", { status: 500 }) }));
    const photo = await fetch(`${base}/ai/api/chat`, { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "x", images: ["AA"] }] }) });
    expect(photo.status).toBe(400);
    await expect(async () => {
      for await (const _ of streamChat({ url: `${base}/ai`, model: "hosted:x", messages: [{ role: "user", content: "x" }] })) void _;
    }).rejects.toThrow(/^Hosted AI: The hosted AI failed/);
  });
});

describe("retired models", () => {
  it("picks the best known replacement, or any chat model", () => {
    expect(pickModel(["whisper-large-v3", "openai/gpt-oss-20b", "openai/gpt-oss-120b"], false, "old")).toBe("openai/gpt-oss-120b");
    expect(pickModel(["whisper-large-v3", "brand-new-chat"], false, "old")).toBe("brand-new-chat");
    expect(pickModel(["openai/gpt-oss-120b"], true, "old")).toBeUndefined();
    expect(pickModel(["qwen/qwen3.8-27b"], true, "old")).toBe("qwen/qwen3.8-27b");
  });

  it("switches to a live model when the provider says the configured one is gone", async () => {
    const asked: string[] = [];
    const fake: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "whisper-large-v3" }, { id: "openai/gpt-oss-120b" }] });
      const name = (JSON.parse(String(init?.body)) as { model: string }).model;
      asked.push(name);
      return name === "retired-model" ? Response.json({ error: { code: "model_not_found" } }, { status: 404 }) : sse(["hello"]);
    };
    const base = await serve(createAiProxy({ apiKey: "k", model: "retired-model", fetch: fake }));
    let text = "";
    for await (const chunk of streamChat({ url: `${base}/ai`, model: "hosted:x", messages: [{ role: "user", content: "hi" }] })) text += chunk.content;
    expect(text).toBe("hello");
    expect(asked).toEqual(["retired-model", "openai/gpt-oss-120b"]);
    const tags = (await (await fetch(`${base}/ai/api/tags`)).json()) as { models: Array<{ name: string }> };
    expect(tags.models[0]?.name).toBe("hosted:openai/gpt-oss-120b"); // remembered
  });
});

describe("ICE servers", () => {
  it("returns STUN only when no TURN is configured", async () => {
    const base = await serve(createIceRoute({}));
    const body = (await (await fetch(`${base}/ice`)).json()) as { iceServers: unknown[]; relay: boolean };
    expect(body).toEqual({ iceServers: STUN, relay: false });
  });

  it("adds a fixed TURN server from the environment", async () => {
    const route = createIceRoute({ TURN_URLS: "turn:a:3478, turns:a:443", TURN_USERNAME: "u", TURN_CREDENTIAL: "p" });
    expect(await route.iceServers()).toEqual([...STUN, { urls: ["turn:a:3478", "turns:a:443"], username: "u", credential: "p" }]);
  });

  it("generates Cloudflare TURN logins, caches them, and falls back to STUN on failure", async () => {
    let calls = 0;
    let t = 0;
    const cf: typeof fetch = async (url) => {
      calls += 1;
      expect(String(url)).toContain("/turn/keys/KEY/credentials/generate-ice-servers");
      return Response.json({ iceServers: [{ urls: ["turn:turn.cloudflare.com:3478"], username: "x", credential: "y" }] });
    };
    const route = createIceRoute({ TURN_CF_KEY_ID: "KEY", TURN_CF_API_TOKEN: "TOKEN" }, cf, () => t);
    expect((await route.iceServers()).length).toBe(STUN.length + 1);
    await route.iceServers();
    expect(calls).toBe(1); // cached
    t += 2 * 3600_000;
    await route.iceServers();
    expect(calls).toBe(2); // refreshed

    const broken = createIceRoute({ TURN_CF_KEY_ID: "KEY", TURN_CF_API_TOKEN: "T" }, async () => new Response("", { status: 500 }));
    expect(await broken.iceServers()).toEqual(STUN);
  });
});
