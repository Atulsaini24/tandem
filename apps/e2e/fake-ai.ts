import { createServer, type Server } from "node:http";

/**
 * A stand-in for the hosted AI provider (OpenAI-compatible, like Groq), for the browser
 * tests: the real server's /ai proxy talks to this, so the whole "AI without Ollama" path
 * runs without a key or the internet. It answers voice commands with two notes.
 */
export const FAKE_AI_PORT = 8898;

export default async function globalSetup(): Promise<() => Promise<void>> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
      const reply = body.includes("spoken command") ? { action: "notes", prompt: "launch", notes: ["Hosted note one", "Hosted note two"] } : { notes: [] };
      const text = JSON.stringify(reply);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < text.length; i += 8) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 8) } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(FAKE_AI_PORT, "127.0.0.1", resolve));
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}
