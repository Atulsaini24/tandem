import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { staticHandler } from "../src/static.js";

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function serve(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "static-"));
  writeFileSync(join(root, "index.html"), "<h1>app</h1>");
  mkdirSync(join(root, "demo"));
  writeFileSync(join(root, "demo", "clip.mp4"), Buffer.from("0123456789"));
  writeFileSync(join(root, "demo", "clip.webm"), Buffer.from("0123456789"));
  writeFileSync(join(root, "demo", "clip.hi.vtt"), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nनमस्ते\n");
  const handle = staticHandler(root);
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server?.listen(0, resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

describe("static files", () => {
  it("serves the app shell for client routes", async () => {
    const base = await serve();
    const res = await fetch(`${base}/b/some-board`);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toBe("<h1>app</h1>");
  });

  it("streams video in byte ranges (seeking, and Safari)", async () => {
    const base = await serve();
    const whole = await fetch(`${base}/demo/clip.mp4`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(await whole.text()).toBe("0123456789");

    const part = await fetch(`${base}/demo/clip.mp4`, { headers: { range: "bytes=2-5" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await part.text()).toBe("2345");

    const open = await fetch(`${base}/demo/clip.mp4`, { headers: { range: "bytes=7-" } });
    expect(await open.text()).toBe("789");
    const tail = await fetch(`${base}/demo/clip.mp4`, { headers: { range: "bytes=-3" } });
    expect(await tail.text()).toBe("789");
    const bad = await fetch(`${base}/demo/clip.mp4`, { headers: { range: "bytes=20-30" } });
    expect(bad.status).toBe(416);
  });

  it("serves the WebM copy and subtitle tracks with their types", async () => {
    const base = await serve();
    const webm = await fetch(`${base}/demo/clip.webm`, { headers: { range: "bytes=0-1" } });
    expect(webm.status).toBe(206);
    expect(webm.headers.get("content-type")).toBe("video/webm");
    const vtt = await fetch(`${base}/demo/clip.hi.vtt`);
    expect(vtt.headers.get("content-type")).toBe("text/vtt; charset=utf-8");
    expect(await vtt.text()).toContain("WEBVTT");
  });
});
