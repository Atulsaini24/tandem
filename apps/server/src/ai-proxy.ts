import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Hosted AI for people without Ollama (phones, the deployed site). The browser speaks the
 * same Ollama protocol it always does (/api/tags, streaming /api/chat) to this server, which
 * forwards to any OpenAI-compatible provider (Groq's free tier by default) and turns the
 * reply back into Ollama's NDJSON. The provider key never leaves the server, and each
 * visitor is rate limited so one person can't spend the free quota.
 *
 *   AI_API_KEY        provider key (required; without it /ai answers 404 and the app says so)
 *   AI_BASE_URL       OpenAI-compatible base URL (https://api.groq.com/openai/v1)
 *   AI_MODEL          text model (openai/gpt-oss-120b)
 *   AI_VISION_MODEL   optional model that reads photos (photo → board)
 *
 * Providers retire models often. When the configured one is gone, the proxy asks the
 * provider which models it has and switches to the best one it knows, so the AI keeps
 * working without anyone editing settings.
 */
export interface AiProxyOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly visionModel?: string;
  /** Requests per visitor per minute, and per day. */
  readonly perMinute?: number;
  readonly perDay?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

/** Model names the browser sees: prefixed, so they can't be mistaken for local ones. */
export const HOSTED = "hosted:";
export const HOSTED_VISION = "hosted-vision:";

interface OllamaMessage {
  role: string;
  content: string;
  images?: string[];
}

interface ChatBody {
  model?: string;
  messages?: OllamaMessage[];
  format?: unknown;
  options?: { temperature?: number };
}

const MAX_BODY = 6 * 1024 * 1024; // a phone photo, base64

/** Replacements to try, best first, when the configured model has been retired. */
export const TEXT_MODELS = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile", "gpt-4o-mini"];
export const VISION_MODELS = ["qwen/qwen3.8-27b", "meta-llama/llama-4-scout-17b-16e-instruct", "gpt-4o-mini"];

/** Picks a replacement from the provider's model list (undefined if none fits). */
export function pickModel(available: readonly string[], vision: boolean, avoid: string): string | undefined {
  const ok = available.filter((id) => id !== avoid);
  const known = (vision ? VISION_MODELS : TEXT_MODELS).find((id) => ok.includes(id));
  if (known || vision) return known;
  // Not a model we know: any chat model (skip speech, safety and embedding ones).
  return ok.find((id) => !/whisper|tts|guard|embed|moderation|playai|orpheus/i.test(id));
}

/** Ollama messages → OpenAI ones (images become content parts). */
export function toOpenAiMessages(messages: readonly OllamaMessage[], format: unknown): unknown[] {
  const out: unknown[] = messages.map((m) =>
    m.images && m.images.length > 0
      ? {
          role: m.role,
          content: [{ type: "text", text: m.content }, ...m.images.map((b64) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } }))],
        }
      : { role: m.role, content: m.content },
  );
  if (format && typeof format === "object") {
    // Every provider supports JSON mode; not all support schemas. Ask for the shape in words.
    out.unshift({ role: "system", content: `Reply with only a JSON object that matches this JSON schema:\n${JSON.stringify(format)}` });
  } else if (format === "json") {
    out.unshift({ role: "system", content: "Reply with only a JSON object." });
  }
  return out;
}

/** One OpenAI SSE `data:` payload → the text it adds (or undefined). */
export function deltaText(data: string): string | undefined {
  try {
    const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null } }> };
    return parsed.choices?.[0]?.delta?.content ?? undefined;
  } catch {
    return undefined;
  }
}

export function createAiProxy(options: AiProxyOptions) {
  const baseUrl = (options.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
  let model = options.model ?? "openai/gpt-oss-120b";
  let visionModel = options.visionModel;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const perMinute = options.perMinute ?? 20;
  const perDay = options.perDay ?? 300;
  const usage = new Map<string, { minute: number; minuteCount: number; day: number; dayCount: number }>();

  /** Count a request; false when this visitor is over a limit. */
  function allow(visitor: string): boolean {
    const t = now();
    const minute = Math.floor(t / 60_000);
    const day = Math.floor(t / 86_400_000);
    const u = usage.get(visitor) ?? { minute, minuteCount: 0, day, dayCount: 0 };
    if (u.minute !== minute) Object.assign(u, { minute, minuteCount: 0 });
    if (u.day !== day) Object.assign(u, { day, dayCount: 0 });
    if (u.minuteCount >= perMinute || u.dayCount >= perDay) return false;
    u.minuteCount += 1;
    u.dayCount += 1;
    usage.set(visitor, u);
    if (usage.size > 50_000) usage.clear(); // bounded memory; worst case, limits reset
    return true;
  }

  const visitorOf = (req: IncomingMessage): string => {
    // Behind Render/Cloudflare the client address is the first X-Forwarded-For entry.
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    return first || req.socket.remoteAddress || "unknown";
  };

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  async function readBody(req: IncomingMessage): Promise<string | undefined> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) return undefined;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /** True when the provider says the model doesn't exist (or was decommissioned). */
  async function retired(response: Response): Promise<boolean> {
    if (response.status === 404) return true;
    if (response.status !== 400) return false;
    const text = await response.clone().text().catch(() => "");
    return /decommission|model_not_found|does not exist|not found/i.test(text);
  }

  /** The provider's best current model, from its /models list. */
  async function replacement(vision: boolean, avoid: string): Promise<string | undefined> {
    const response = await fetchImpl(`${baseUrl}/models`, { headers: { authorization: `Bearer ${options.apiKey}` } });
    if (!response.ok) return undefined;
    const list = (await response.json()) as { data?: Array<{ id?: string }> };
    return pickModel((list.data ?? []).flatMap((m) => (m.id ? [m.id] : [])), vision, avoid);
  }

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allow(visitorOf(req))) return json(res, 429, { error: "The free AI is busy for you right now: wait a minute and try again." });
    const raw = await readBody(req);
    if (raw === undefined) return json(res, 413, { error: "That request is too large." });
    let body: ChatBody;
    try {
      body = JSON.parse(raw) as ChatBody;
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) return json(res, 400, { error: "no messages" });
    const wantsVision = messages.some((m) => (m.images?.length ?? 0) > 0);
    if (wantsVision && !visionModel) return json(res, 400, { error: "Photo → board isn't available on the hosted AI here." });
    const controller = new AbortController();
    res.on("close", () => controller.abort()); // the browser stopped: stop paying for tokens
    const send = (name: string) =>
      fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify({
          model: name,
          messages: toOpenAiMessages(messages, body.format),
          stream: true,
          temperature: body.options?.temperature ?? 0.3,
          ...(body.format ? { response_format: { type: "json_object" } } : {}),
        }),
        signal: controller.signal,
      });
    let upstream: Response;
    try {
      const current = wantsVision ? (visionModel as string) : model;
      upstream = await send(current);
      if (await retired(upstream)) {
        const next = await replacement(wantsVision, current);
        if (next) {
          console.warn(`ai: model ${current} is gone; switching to ${next}`);
          if (wantsVision) visionModel = next;
          else model = next;
          upstream = await send(next);
        }
      }
    } catch {
      return json(res, 502, { error: "The hosted AI couldn't be reached." });
    }
    if (!upstream.ok || !upstream.body) {
      const status = upstream.status === 429 ? 429 : 502;
      return json(res, status, { error: status === 429 ? "The free AI quota is used up for now: try again later." : `The hosted AI failed (HTTP ${upstream.status}).` });
    }

    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    const started = now();
    let tokens = 0;
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = done ? "" : (lines.pop() ?? "");
        for (const line of lines) {
          const data = line.startsWith("data:") ? line.slice(5).trim() : "";
          if (!data || data === "[DONE]") continue;
          const text = deltaText(data);
          if (!text) continue;
          tokens += 1;
          res.write(`${JSON.stringify({ message: { role: "assistant", content: text }, done: false })}\n`);
        }
        if (done) break;
      }
    } catch {
      // the browser left, or the provider dropped: end what we have
    }
    const seconds = Math.max(0.001, (now() - started) / 1000);
    res.end(`${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, eval_count: tokens, eval_duration: Math.round(seconds * 1e9) })}\n`);
  }

  /** Handles /ai/*; returns false for other paths. */
  return function handle(req: IncomingMessage, res: ServerResponse): boolean {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/ai/api/tags" && req.method === "GET") {
      json(res, 200, {
        models: [{ name: `${HOSTED}${model}`, size: 0 }, ...(visionModel ? [{ name: `${HOSTED_VISION}${visionModel}`, size: 0 }] : [])],
      });
      return true;
    }
    if (path === "/ai/api/chat" && req.method === "POST") {
      void chat(req, res).catch(() => {
        if (!res.headersSent) json(res, 500, { error: "AI proxy failed" });
        else res.end();
      });
      return true;
    }
    if (path?.startsWith("/ai/")) {
      json(res, 404, { error: "not found" });
      return true;
    }
    return false;
  };
}
