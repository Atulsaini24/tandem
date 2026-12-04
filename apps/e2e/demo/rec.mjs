/**
 * Recording kit for the demo video: a crisp frame-by-frame capture (Chrome's screencast,
 * not Playwright's low-bitrate video), smooth human-paced mouse moves and typing, in-page
 * zooms and spotlights, and logs the editor works from: time marks (to cut, speed up and
 * line up the voice), every mouse move, click and key (its cursor, camera and sounds) and
 * where things are on screen (its effects).
 */
import { chromium, devices } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

export const OUT = process.env.DEMO_OUT ?? path.resolve("demo-out");
export const BASE = process.env.DEMO_BASE ?? "https://tandem-sg.onrender.com";
export const W = 1600;
export const H = 900;
export const DSF = 1.2; // 1600×900 CSS px → 1920×1080 frames: UI large enough to read in a video

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Date.now() / 1000;

/** Chrome's screencast ignores the page's deviceScaleFactor; this flag makes frames truly 1920×1080. */
export async function launch(args = [], scale = DSF) {
  return chromium.launch({ channel: "chrome", args: [`--force-device-scale-factor=${scale}`, "--force-color-profile=srgb", "--hide-scrollbars", "--autoplay-policy=no-user-gesture-required", ...args] });
}

/** Overlay installed in every page: cursor, ripples, spotlight, zoom. Lives outside <body>, so zooming the app doesn't move it. */
const OVERLAY = () => {
  const install = () => {
    if (document.getElementById("demo-layer")) return;
    const layer = document.createElement("div");
    layer.id = "demo-layer";
    layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const style = document.createElement("style");
    style.textContent = `
      body { transition: transform 1100ms cubic-bezier(.65,0,.35,1); transform-origin: 0 0; }
      #demo-spot { position:absolute; border-radius:16px; box-shadow: 0 0 0 9999px rgba(10,12,20,.42), 0 0 0 3px rgba(255,255,255,.95), 0 0 34px 8px rgba(47,99,255,.75); opacity:0; transition: all .55s cubic-bezier(.3,.7,.2,1); }
      #demo-spot.on { opacity:1; }
      #demo-tag { position:absolute; padding:9px 16px; border-radius:999px; background:linear-gradient(135deg,#2f63ff,#7b55e7); color:#fff; font:600 17px/1.2 "Segoe UI",system-ui,sans-serif; white-space:nowrap; box-shadow:0 8px 24px rgba(47,99,255,.45); opacity:0; transform:translateY(8px); transition: all .45s cubic-bezier(.3,.7,.2,1); }
      #demo-tag.on { opacity:1; transform:none; }
      #demo-listen { position:absolute; left:50%; bottom:120px; transform:translate(-50%,20px); opacity:0; transition: all .4s cubic-bezier(.3,.7,.2,1); background:rgba(17,19,28,.92); color:#fff; border-radius:22px; padding:16px 24px; min-width:420px; max-width:760px; font:500 22px/1.35 "Segoe UI",system-ui,sans-serif; box-shadow:0 16px 40px rgba(0,0,0,.35); display:flex; gap:16px; align-items:center; }
      #demo-listen.on { opacity:1; transform:translate(-50%,0); }
      #demo-listen .mic { width:44px; height:44px; flex:none; border-radius:50%; background:#ef4444; display:grid; place-items:center; animation: demo-pulse 1.2s infinite; }
      @keyframes demo-pulse { 0%{box-shadow:0 0 0 0 rgba(239,68,68,.6)} 100%{box-shadow:0 0 0 18px rgba(239,68,68,0)} }
      #demo-listen .bars { display:flex; gap:3px; align-items:center; height:28px; }
      #demo-listen .bars i { width:4px; height:5px; border-radius:2px; background:linear-gradient(#a9c4ff,#6f95ff); }
    `;
    // The cursor and its click ripples are drawn by the editor (from the input log), not here.
    layer.innerHTML = `<div id="demo-spot"></div><div id="demo-tag"></div>
      <div id="demo-listen"><div class="mic"><svg width="22" height="22" viewBox="0 0 24 24" fill="#fff"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-2.08A7 7 0 0 0 19 12z"/></svg></div><div class="bars">${Array.from({ length: 9 }, () => "<i></i>").join("")}</div><div class="said" style="opacity:.95">Listening…</div></div>`;
    document.documentElement.append(style, layer);
  };
  // Hide developer readouts (the FPS badge and its panel): not something a viewer needs.
  setInterval(() => {
    for (const el of document.querySelectorAll("body button, body div.w-64")) {
      if (/\d+ fps|Avg fps/.test(el.textContent ?? "") && el.style.visibility !== "hidden") el.style.visibility = "hidden";
    }
  }, 200);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install);
  else install();

  window.__demo = {
    zoom(rect, scale) {
      const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
      const tx = Math.min(0, Math.max(innerWidth - innerWidth * scale, innerWidth / 2 - cx * scale));
      const ty = Math.min(0, Math.max(innerHeight - innerHeight * scale, innerHeight / 2 - cy * scale));
      document.body.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`;
    },
    unzoom() { document.body.style.transform = ""; },
    spot(rect, label, pad = 10) {
      const s = document.getElementById("demo-spot"), t = document.getElementById("demo-tag");
      Object.assign(s.style, { left: `${rect.x - pad}px`, top: `${rect.y - pad}px`, width: `${rect.width + pad * 2}px`, height: `${rect.height + pad * 2}px` });
      s.classList.add("on");
      if (label) {
        t.textContent = label;
        const below = rect.y + rect.height + pad + 64 < innerHeight;
        const x = Math.min(innerWidth - 20 - label.length * 10, Math.max(20, rect.x + rect.width / 2 - label.length * 4.6));
        Object.assign(t.style, { left: `${x}px`, top: below ? `${rect.y + rect.height + pad + 14}px` : `${rect.y - pad - 54}px` });
        t.classList.add("on");
      }
    },
    unspot() { document.getElementById("demo-spot").classList.remove("on"); document.getElementById("demo-tag").classList.remove("on"); },
    listen(on, text) {
      const l = document.getElementById("demo-listen");
      l.classList.toggle("on", on);
      if (text !== undefined) l.querySelector(".said").textContent = text;
      if (!on) this.wave(null);
    },
    /** Drive the listening bars from the spoken command's loudness (`env`, `rate` values a second). */
    wave(env, rate = 30) {
      cancelAnimationFrame(this.waving);
      const bars = [...document.querySelectorAll("#demo-listen .bars i")];
      if (!env) return bars.forEach((b) => (b.style.height = "5px"));
      const start = performance.now();
      const tick = () => {
        const t = (performance.now() - start) / 1000;
        bars.forEach((b, i) => {
          const v = env[Math.min(env.length - 1, Math.floor((t - i * 0.025) * rate))] ?? 0;
          const shape = 0.55 + 0.45 * Math.sin(i * 1.7 + t * 9);
          b.style.height = `${5 + Math.min(1, v * 1.25) * 26 * shape}px`;
        });
        this.waving = requestAnimationFrame(tick);
      };
      tick();
    },
    /** Screen rect of the first shape whose label contains `text` (or all shapes). */
    shapeRect(text) {
      const e = globalThis.__editor;
      const shapes = e.scene.ordered().filter((s) => text === undefined || (s.label ?? "").includes(text));
      if (shapes.length === 0) return null;
      const canvas = [...document.querySelectorAll("canvas")].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
      const c = canvas.getBoundingClientRect();
      const xs = [], ys = [];
      for (const s of text === undefined ? shapes : shapes.slice(0, 1)) {
        const a = e.renderer.worldToScreen({ x: s.x, y: s.y }), b = e.renderer.worldToScreen({ x: s.x + s.w, y: s.y + s.h });
        xs.push(a.x, b.x); ys.push(a.y, b.y);
      }
      return { x: c.left + Math.min(...xs), y: c.top + Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    },
  };
};

/** A person: their own browser context with a name and color others see. */
export async function person(browser, { name = "Aditi", color = 0x2f63ff, phone = false, permissions, viewport = { width: W, height: H }, dsf = DSF } = {}) {
  const { defaultBrowserType: _ignored, ...iPhone } = devices["iPhone 14"];
  void _ignored;
  const ctx = await browser.newContext(
    phone
      ? { ...iPhone, deviceScaleFactor: dsf, colorScheme: "light", permissions }
      : { viewport, deviceScaleFactor: dsf, colorScheme: "light", permissions },
  );
  await ctx.addInitScript(([n, c]) => {
    localStorage.setItem("canvas:tour-done", "1");
    if (!localStorage.getItem("canvas:identity")) localStorage.setItem("canvas:identity", JSON.stringify({ id: `${n.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}`, name: n, color: c }));
  }, [name, color]);
  await ctx.addInitScript(OVERLAY);
  const page = await ctx.newPage();
  pos.set(page, phone ? [200, 500] : [viewport.width * 0.55, viewport.height * 0.6]);
  logInput(page);
  return page;
}

const pos = new WeakMap();

/** Every mouse move, button and key of a page, timed on the same clock as the frames and marks (CSS px). */
export const inputs = new WeakMap();
function logInput(page) {
  const log = [];
  inputs.set(page, log);
  const m = page.mouse, k = page.keyboard;
  let at = [0, 0];
  const wrap = (obj, name, entry) => {
    const real = obj[name].bind(obj);
    obj[name] = async (...args) => {
      log.push({ t: now(), ...entry(...args) });
      return real(...args);
    };
  };
  wrap(m, "move", (x, y) => ((at = [x, y]), { k: "move", x, y }));
  wrap(m, "down", () => ({ k: "down", x: at[0], y: at[1] }));
  wrap(m, "up", () => ({ k: "up", x: at[0], y: at[1] }));
  wrap(k, "type", (text) => ({ k: "key", key: text }));
  wrap(k, "press", (key) => ({ k: "key", key }));
}

/** Move the mouse like a person: eased, and on the real clock (capture load can't stretch it). */
export async function glide(page, x, y, ms = 650) {
  const [x0, y0] = pos.get(page) ?? [W / 2, H / 2];
  const start = Date.now();
  for (;;) {
    const t = Math.min(1, (Date.now() - start) / ms);
    const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    await page.mouse.move(x0 + (x - x0) * e, y0 + (y - y0) * e);
    if (t >= 1) break;
    await sleep(10);
  }
  pos.set(page, [x, y]);
}

export async function click(page, x, y, ms = 650) {
  await glide(page, x, y, ms);
  await sleep(90);
  await page.mouse.down();
  await sleep(70);
  await page.mouse.up();
}

/** Glide to a locator's center and click it. */
export async function press(page, locator, ms = 650) {
  const b = await locator.boundingBox();
  if (!b) throw new Error(`not visible: ${locator}`);
  await click(page, b.x + b.width / 2, b.y + b.height / 2, ms);
}

export async function drag(page, x, y, ms = 800) {
  await page.mouse.down();
  await glide(page, x, y, ms);
  await sleep(80);
  await page.mouse.up();
}

/** Type at a person's pace, on the real clock: `cps` characters a second, slightly uneven. */
export async function type(page, text, cps = 22) {
  const start = Date.now();
  let due = 0;
  for (const ch of text) {
    await page.keyboard.type(ch);
    due += (1000 / cps) * (0.6 + Math.random() * 0.8) + (ch === " " ? 25 : 0);
    const wait = start + due - Date.now();
    if (wait > 0) await sleep(wait);
  }
}

/**
 * Frame capture of one page, with marks. Frames are JPEGs named by order; times are epoch seconds.
 * Each frame is acknowledged before it is saved (and saved in the background), so Chrome can paint
 * the next one at once: a slow save must never become a stutter in the video.
 */
export async function record(page, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  const writes = [];
  let n = 0;
  cdp.on("Page.screencastFrame", (f) => {
    cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
    const file = `${String(n++).padStart(6, "0")}.jpg`;
    frames.push({ file, t: f.metadata.timestamp ?? now() });
    writes.push(fs.promises.writeFile(path.join(dir, file), Buffer.from(f.data, "base64")));
  });
  const vp = page.viewportSize();
  const scale = (await page.evaluate(() => devicePixelRatio)) || 1;
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 88, maxWidth: Math.round(vp.width * scale), maxHeight: Math.round(vp.height * scale), everyNthFrame: 1 });
  // Nudge a repaint so the first frame arrives at once.
  await page.evaluate(() => document.documentElement.style.setProperty("--demo-tick", String(Math.random())));
  return {
    async stop() {
      await cdp.send("Page.stopScreencast").catch(() => {});
      await Promise.all(writes);
      fs.writeFileSync(path.join(dir, "frames.json"), JSON.stringify({ frames, end: now() }));
    },
  };
}

/**
 * Frame-perfect capture of a page animated with the Web Animations API (the title cards): every
 * animation is paused and stepped to each frame's time, then screenshotted. Nothing can stutter.
 * With `alpha`, frames are transparent PNGs for the editor to lay over the video.
 */
export async function renderFrames(page, dir, seconds, { fps = 30, alpha = false } = {}) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await page.evaluate(() => document.getAnimations().forEach((a) => a.pause()));
  const T0 = 1_000_000; // a made-up clock: the editor only needs times relative to the marks
  const frames = [];
  const count = Math.round(seconds * fps);
  for (let i = 0; i <= count; i++) {
    await page.evaluate(
      (ms) =>
        new Promise((done) => {
          for (const a of document.getAnimations()) a.currentTime = ms;
          requestAnimationFrame(() => requestAnimationFrame(done));
        }),
      (i / fps) * 1000,
    );
    const file = `${String(i).padStart(6, "0")}.${alpha ? "png" : "jpg"}`;
    await page.screenshot({ path: path.join(dir, file), type: alpha ? "png" : "jpeg", ...(alpha ? { omitBackground: true } : { quality: 92 }) });
    frames.push({ file, t: T0 + i / fps });
  }
  fs.writeFileSync(path.join(dir, "frames.json"), JSON.stringify({ frames, end: T0 + seconds }));
  return { start: T0, end: T0 + seconds };
}

/** A recording session: several cameras (pages), shared marks and speed changes. */
export class Session {
  constructor(name) {
    this.name = name;
    this.dir = path.join(OUT, "rec", name);
    this.cams = {};
    this.pages = {};
    this.marks = {};
    this.speeds = [];
    this.effects = [];
  }
  async cam(id, page) {
    this.pages[id] = { page, from: (inputs.get(page) ?? []).length, view: page.viewportSize(), dpr: await page.evaluate(() => devicePixelRatio) };
    this.cams[id] = await record(page, path.join(this.dir, id));
  }
  /** Something the editor should know about: where it is on screen (CSS px) and when. */
  fx(name, cam, data = {}) {
    this.effects.push({ t: now(), name, cam, ...data });
  }
  mark(label) {
    this.marks[label] = now();
  }
  /** Play the time between two marks `factor`× faster (0 cuts it out). */
  speed(from, to, factor) {
    this.speeds.push({ from, to, factor });
  }
  /** Squeeze the time between two marks into `seconds` (a wait for the AI, a reconnect…). */
  squeeze(from, to, seconds) {
    this.speeds.push({ from, to, seconds });
  }
  /** Wait until `seconds` after a mark (to line actions up with the voice). */
  async until(label, seconds) {
    const wait = (this.marks[label] + seconds - now()) * 1000;
    if (wait > 0) await sleep(wait);
  }
  async stop() {
    for (const c of Object.values(this.cams)) await c.stop();
    const input = {}, view = {};
    for (const [id, { page, from, view: v, dpr }] of Object.entries(this.pages)) {
      input[id] = (inputs.get(page) ?? []).slice(from);
      view[id] = { ...v, dpr };
    }
    fs.writeFileSync(path.join(this.dir, "session.json"), JSON.stringify({ marks: this.marks, speeds: this.speeds, cams: Object.keys(this.cams), effects: this.effects, view, input }));
  }
}

/** Wait for the board to be connected. */
export async function synced(page) {
  await page.waitForFunction(() => globalThis.__ui?.getState().sync.status === "online", null, { timeout: 60_000 });
}

export const board = (tag) => `${BASE}/b/demo-${tag}-${Date.now().toString(36)}`;
