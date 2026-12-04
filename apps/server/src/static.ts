import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".vtt": "text/vtt; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Serve the built web app from the same origin as sync (one service, one URL). Unknown
 * paths fall back to index.html so client-side routes work; paths can't escape `root`.
 * Media (the demo video) streams with HTTP ranges, which browsers need to seek and
 * Safari needs to play at all.
 */
export function staticHandler(rootDir: string) {
  const root = resolve(rootDir);
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    let file = normalize(join(root, path));
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) file = join(root, "index.html");
    const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    if (info?.isFile() && type.startsWith("video/")) return streamMedia(req, res, file, type, info.size);
    try {
      const body = await readFile(file);
      const hashed = file.includes(`${sep}assets${sep}`);
      res.writeHead(200, {
        "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404).end();
    }
  };
}

/** Send a media file whole or as the byte range asked for (206), streamed from disk. */
function streamMedia(req: IncomingMessage, res: ServerResponse, file: string, type: string, size: number): void {
  const headers = { "content-type": type, "accept-ranges": "bytes", "cache-control": "public, max-age=86400" };
  const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (!match || (!match[1] && !match[2])) {
    res.writeHead(200, { ...headers, "content-length": size });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).pipe(res);
    return;
  }
  // "bytes=a-b", "bytes=a-" or the last n bytes "bytes=-n"
  let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  let end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || start > end) {
    res.writeHead(416, { "content-range": `bytes */${size}` }).end();
    return;
  }
  start = Math.max(0, start);
  end = Math.max(start, end);
  res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
  if (req.method === "HEAD") res.end();
  else createReadStream(file, { start, end }).pipe(res);
}
