/**
 * The demo's recordings. Run: node demo/scenes.mjs <session…>   (DEMO_OUT=… DEMO_BASE=…)
 * Each session drives the real app the way a person would, and marks where the voice lines up.
 */
import fs from "node:fs";
import path from "node:path";
import { OUT, Session, board, click, drag, glide, launch, person, press, renderFrames, sleep, synced, type } from "./rec.mjs";

/** Length of a "main feature" card, in seconds: three beats of the music (build.py lines it up). */
const CARD = 1.88;

const tool = (page, name) => page.getByRole("button", { name, exact: true });
const center = (r) => [r.x + r.width / 2, r.y + r.height / 2];
const rectOf = (page, label) => page.evaluate((l) => globalThis.__demo.shapeRect(l), label);
const spot = (page, rect, label, pad) => page.evaluate(([r, l, p]) => globalThis.__demo.spot(r, l, p), [rect, label, pad]);
const spotEl = async (page, locator, label, pad) => spot(page, await locator.boundingBox(), label, pad);
const box = (locator) => locator.boundingBox();
const unspot = (page) => page.evaluate(() => globalThis.__demo.unspot());
const labels = (page) => page.evaluate(() => globalThis.__editor.scene.ordered().map((s) => (s.label ?? "").trim()).filter(Boolean));
const ids = (page) => page.evaluate(() => globalThis.__editor.scene.ordered().map((s) => s.id));
const aiStatus = (page) => page.evaluate(() => globalThis.__ui.getState().ai.status);
const cam = (name) => path.join(OUT, "cam", `${name}.y4m`);

/** Make a sticky note at (x, y) and type into it. */
async function note(page, x, y, text, fast = false) {
  await press(page, tool(page, "Sticky note"), fast ? 120 : 420);
  await click(page, x, y, fast ? 120 : 480);
  const box = page.locator("textarea.z-20");
  await box.waitFor();
  await sleep(fast ? 50 : 140);
  if (fast) await box.fill(text);
  else await type(page, text);
  await sleep(fast ? 50 : 140);
  await page.keyboard.press("Enter");
  await box.waitFor({ state: "detached" });
}

async function connect(page, from, to) {
  await press(page, tool(page, "Connector — drag from one shape to another"), 450);
  const [ax, ay] = center(await rectOf(page, from));
  const [bx, by] = center(await rectOf(page, to));
  await glide(page, ax, ay, 450);
  await drag(page, bx, by, 650);
}

/** Screen rect around shapes chosen in the page (by ids not in `old`, or by label parts). */
const rectWhere = (page, how) =>
  page.evaluate(({ old, parts }) => {
    const e = globalThis.__editor;
    const pick = e.scene.ordered().filter((s) => (old ? !old.includes(s.id) : parts.some((p) => (s.label ?? "").includes(p))));
    if (pick.length === 0) return null;
    const canvas = [...document.querySelectorAll("canvas")].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0].getBoundingClientRect();
    const pts = pick.flatMap((s) => [e.renderer.worldToScreen({ x: s.x, y: s.y }), e.renderer.worldToScreen({ x: s.x + s.w, y: s.y + s.h })]);
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return { x: canvas.left + Math.min(...xs), y: canvas.top + Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  }, how);

async function waitFor(fn, timeout = 90_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(150);
  }
  throw new Error("timed out");
}

async function hidePanels(page) {
  for (const title of ["Hide panel", "Hide sidebar", "Hide minimap"]) {
    const b = page.getByTitle(title, { exact: true });
    if (await b.isVisible().catch(() => false)) await b.click();
  }
  await sleep(400);
}

const fit = (page) => page.keyboard.press("Shift+Digit1");
const statusBtn = (page) => page.getByRole("banner").getByRole("button", { name: /^(Synced|Offline.*|Syncing.*|Connecting.*|Reconnecting.*)$/ });
const hosted = (page) => waitFor(() => page.evaluate(() => globalThis.__ui.getState().aiModel.startsWith("hosted")), 20_000);
const HALF = { width: 960, height: 900 };

const sessions = {
  /** Scene "build": a blank board becomes three connected notes. */
  async build() {
    const browser = await launch();
    const page = await person(browser, { name: "Aditi" });
    await page.goto(board("build"));
    await synced(page);
    await page.getByRole("button", { name: "Zoom in (Ctrl +)" }).click();
    await sleep(1500);
    const s = new Session("build");
    await s.cam("main", page);
    s.mark("start");
    await sleep(500);
    await note(page, 450, 250, "Tech fest: AI for good");
    await note(page, 780, 530, "Hackathon in March");
    await note(page, 1100, 250, "Sponsors & prizes");
    await connect(page, "Tech fest", "Hackathon");
    await connect(page, "Hackathon", "Sponsors");
    await page.keyboard.press("Escape");
    await glide(page, 1000, 720, 450);
    s.fx("exit", "main", { rect: await rectOf(page, "Sponsors"), color: "#ffd166" });
    await sleep(700);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Scenes "collab" and "offline": two laptops side by side on one board. */
  async together() {
    const browser = await launch([], 1);
    const a = await person(browser, { name: "Aditi", color: 0x2f63ff, viewport: HALF, dsf: 1 });
    const r = await person(browser, { name: "Rahul", color: 0xef6b3a, viewport: HALF, dsf: 1 });
    const url = board("team");
    await a.goto(url);
    await synced(a);
    await hidePanels(a);
    await note(a, 250, 250, "Tech fest: AI for good", true);
    await note(a, 500, 470, "Hackathon in March", true);
    await note(a, 740, 250, "Sponsors & prizes", true);
    await a.keyboard.press("Escape");
    await glide(a, 600, 760, 150);
    await r.goto(url);
    await synced(r);
    await hidePanels(r);
    await waitFor(async () => (await labels(r)).length === 3);
    await sleep(1200);

    const s = new Session("together");
    await s.cam("aditi", a);
    await s.cam("rahul", r);
    s.mark("collab");
    // Rahul looks around; Aditi sees his cursor live.
    await Promise.all([glide(r, 300, 330, 900), glide(a, 640, 200, 900)]);
    await spotEl(a, a.getByLabel("2 people here"), "Rahul joined", 8);
    await Promise.all([glide(r, 520, 420, 800), sleep(900)]);
    await unspot(a);
    await note(r, 250, 640, "Live demo at 5 pm");
    await waitFor(async () => (await labels(a)).some((l) => l.includes("Live demo")));
    const live = await rectOf(a, "Live demo");
    s.fx("focus", "aditi", { rect: live, hold: 1.6 });
    await spot(a, live, "Rahul's note, live", 10);
    await sleep(1300);
    await unspot(a);
    // Both keep looking around: each sees the other's cursor move.
    await Promise.all([glide(a, 430, 560, 1300), glide(r, 720, 430, 1300)]);
    await Promise.all([glide(a, 560, 380, 900), glide(r, 600, 600, 900)]);
    s.mark("offline");
    // Rahul's Wi-Fi drops (the app's own offline switch).
    const status = await box(statusBtn(r));
    await press(r, statusBtn(r), 600);
    s.fx("offline", "rahul", { rect: status });
    s.fx("focus", "rahul", { rect: status, hold: 2.2, z: 1.25 });
    await sleep(500);
    await spotEl(r, statusBtn(r), "Rahul is offline", 6);
    await sleep(1500);
    await unspot(r);
    await Promise.all([note(a, 740, 630, "Book the auditorium"), (async () => { await sleep(300); await note(r, 500, 700, "Order T-shirts"); })()]);
    await spotEl(r, statusBtn(r), "Saved on his laptop", 6);
    await sleep(1500);
    await unspot(r);
    await press(r, statusBtn(r), 500);
    s.fx("online", "rahul", { rect: await box(statusBtn(r)) });
    s.mark("reconnect");
    const both = (l) => l.some((x) => x.includes("auditorium")) && l.some((x) => x.includes("T-shirts"));
    await waitFor(async () => both(await labels(a)) && both(await labels(r)), 60_000);
    s.mark("merged");
    s.squeeze("reconnect", "merged", 0.5);
    const parts = ["auditorium", "T-shirts"];
    s.fx("merged", "aditi", { rect: await rectWhere(a, { parts }) });
    s.fx("merged", "rahul", { rect: await rectWhere(r, { parts }) });
    await Promise.all([spot(a, await rectWhere(a, { parts }), "Merged. Nothing lost.", 12), spot(r, await rectWhere(r, { parts }), "Merged. Nothing lost.", 12)]);
    await sleep(2600);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Scene "ai": describe a plan; the AI builds it. */
  async ai() {
    const browser = await launch();
    const page = await person(browser, { name: "Aditi" });
    await page.goto(board("ai"));
    await synced(page);
    await hosted(page);
    await sleep(1200);
    const s = new Session("ai");
    await s.cam("main", page);
    s.mark("start");
    await sleep(300);
    await press(page, page.getByRole("button", { name: "AI", exact: true }).last(), 650);
    await sleep(500);
    const prompt = page.getByPlaceholder("e.g. Launch a SaaS product in 90 days");
    await spotEl(page, prompt, "Describe what you need", 6);
    await press(page, prompt, 500);
    await type(page, "Plan a college tech fest in 30 days", 24);
    await unspot(page);
    await sleep(300);
    const create = page.getByRole("button", { name: "Create plan" });
    s.fx("prompt", "main", { rect: await box(prompt) });
    const createRect = await box(create); // before the click: the button is replaced while the AI works
    await press(page, create, 500);
    s.fx("create", "main", { rect: createRect });
    s.mark("thinking");
    await waitFor(async () => (await aiStatus(page)) !== "thinking", 60_000);
    s.mark("writing");
    s.squeeze("thinking", "writing", 0.8);
    await waitFor(async () => ["done", "error", "idle", "cancelled"].includes(await aiStatus(page)), 120_000);
    s.mark("done");
    s.squeeze("writing", "done", 3.2);
    if ((await aiStatus(page)) !== "done") throw new Error(`AI ended: ${await aiStatus(page)}`);
    await glide(page, 760, 600, 500);
    await fit(page);
    await sleep(1400);
    s.fx("plan", "main", { rect: await rectOf(page, undefined), seconds: s.marks.done - s.marks.thinking });
    await spot(page, await rectOf(page, undefined), "Built by AI in seconds", 14);
    await sleep(1800);
    await unspot(page);
    const plan = await rectOf(page, undefined);
    s.fx("pagezoom", "main", { on: true });
    await page.evaluate((r) => globalThis.__demo.zoom({ x: r.x, y: r.y, width: r.width * 0.4, height: r.height * 0.45 }, 2), plan);
    await sleep(2000);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Scene "voice": say it; notes appear. */
  async voice() {
    const browser = await launch();
    const page = await person(browser, { name: "Aditi" });
    await page.goto(board("voice"));
    await synced(page);
    await page.getByRole("button", { name: "Zoom in (Ctrl +)" }).click();
    await note(page, 760, 380, "Tech fest: AI for good", true);
    await hosted(page);
    await page.keyboard.press("Escape");
    await sleep(1200);
    const words = JSON.parse(fs.readFileSync(path.join(OUT, "voice", "command.json"), "utf8"));
    const s = new Session("voice");
    await s.cam("main", page);
    s.mark("start");
    const mic = page.getByTitle(/^Voice: say a command/).first();
    await sleep(600);
    const micBox = await mic.boundingBox();
    s.fx("mic", "main", { rect: micBox });
    await glide(page, micBox.x + micBox.width / 2, micBox.y + micBox.height / 2, 900);
    await spotEl(page, mic, "Voice commands", 6);
    await s.until("start", 4.8);
    await unspot(page);
    await page.evaluate(() => globalThis.__demo.listen(true, "Listening…"));
    await s.until("start", 5.6);
    s.mark("command");
    await page.evaluate((env) => globalThis.__demo.wave(env, 30), words.env);
    for (const w of words.words) {
      await s.until("command", w.start);
      const said = words.words.filter((x) => x.start <= w.start).map((x) => x.text).join(" ");
      await page.evaluate((t) => globalThis.__demo.listen(true, `“${t}”`), said);
    }
    await s.until("command", words.duration + 0.2);
    const before = await ids(page);
    s.mark("thinking");
    await page.evaluate((t) => globalThis.__editor.ai.voiceCommand(t), words.text);
    s.mark("done");
    s.squeeze("thinking", "done", 1.0);
    await page.evaluate(() => globalThis.__demo.listen(false));
    await sleep(500);
    const fresh = await rectWhere(page, { old: before });
    if (fresh) s.fx("voiced", "main", { rect: fresh });
    if (fresh) await spot(page, fresh, "Added by voice", 12);
    await sleep(2400);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Scene "studio": a live dashboard, a slide deck, a 3D scene. */
  async studio() {
    const browser = await launch();
    const page = await person(browser, { name: "Aditi" });
    await page.goto(board("dash") + "?template=dashboard");
    await synced(page);
    await hidePanels(page);
    await fit(page);
    await sleep(2500);
    const s = new Session("studio");
    await s.cam("main", page);
    s.mark("start");
    await glide(page, 900, 450, 700);
    s.fx("pagezoom", "main", { on: true });
    await page.evaluate(() => globalThis.__demo.zoom({ x: 820, y: 150, width: 560, height: 360 }, 1.75));
    await sleep(2000);
    await page.evaluate(() => globalThis.__demo.unzoom());
    s.fx("pagezoom", "main", { on: false });
    await sleep(700);
    s.mark("cut1");
    await page.goto(board("deck") + "?template=pitch");
    await synced(page);
    await sleep(1500);
    s.mark("deck");
    s.speed("cut1", "deck", 0);
    await press(page, page.getByTitle("Present: frames become slides"), 600);
    await sleep(1600);
    await page.keyboard.press("ArrowRight");
    await sleep(1500);
    s.mark("cut2");
    await page.goto(board("space") + "?template=explainer3d");
    await synced(page);
    await hidePanels(page);
    await fit(page);
    await sleep(2500);
    s.mark("space");
    s.speed("cut2", "space", 0);
    await press(page, page.getByText("Explore in 3D").first(), 600);
    await sleep(1200);
    const vp = page.viewportSize();
    await glide(page, vp.width * 0.4, vp.height * 0.5, 300);
    await drag(page, vp.width * 0.62, vp.height * 0.45, 1600);
    await sleep(900);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Scene "call": a video call between two laptops. */
  async call() {
    const opts = (who) => ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${cam(who)}`];
    const ba = await launch(opts("aditi"), 1);
    const br = await launch(opts("rahul"), 1);
    const a = await person(ba, { name: "Aditi", color: 0x2f63ff, viewport: HALF, dsf: 1, permissions: ["camera", "microphone"] });
    const r = await person(br, { name: "Rahul", color: 0xef6b3a, viewport: HALF, dsf: 1, permissions: ["camera", "microphone"] });
    const url = board("call");
    await a.goto(url + "?template=brainstorm");
    await synced(a);
    await hidePanels(a);
    await fit(a);
    await r.goto(url);
    await synced(r);
    await hidePanels(r);
    await fit(r);
    await sleep(1500);
    const s = new Session("call");
    await s.cam("aditi", a);
    await s.cam("rahul", r);
    s.mark("start");
    const callBtn = (p) => p.getByTitle("Start or join a video call on this board");
    await press(a, callBtn(a), 700);
    await sleep(300);
    await press(r, callBtn(r), 500);
    s.mark("connecting");
    const playing = (p) => p.evaluate(() => [...document.querySelectorAll("video")].filter((v) => !v.muted && v.srcObject && v.readyState >= 2 && v.videoWidth > 0).length);
    await waitFor(async () => (await playing(a)) >= 1 && (await playing(r)) >= 1, 60_000);
    s.mark("connected");
    s.fx("connected", "aditi", {});
    s.squeeze("connecting", "connected", 0.6);
    await sleep(800);
    await Promise.all([glide(a, 480, 400, 900), glide(r, 400, 300, 900)]);
    await sleep(2600);
    s.mark("end");
    await s.stop();
    await ba.close();
    await br.close();
  },

  /** Scene "history": slide back through every change. */
  async history() {
    const browser = await launch();
    const page = await person(browser, { name: "Aditi" });
    await page.goto(board("history"));
    await synced(page);
    await page.getByRole("button", { name: "Zoom in (Ctrl +)" }).click();
    const spots = [[450, 230, "Tech fest: AI for good"], [780, 230, "Hackathon in March"], [1110, 230, "Sponsors & prizes"], [450, 520, "Book the auditorium"], [780, 520, "Order T-shirts"], [1110, 520, "Live demo at 5 pm"]];
    for (const [x, y, t] of spots) await note(page, x, y, t, true);
    await page.keyboard.press("Escape");
    await glide(page, 900, 760, 200);
    await sleep(1500);
    const s = new Session("history");
    await s.cam("main", page);
    s.mark("start");
    await press(page, page.getByRole("button", { name: "Time travel: browse and restore versions" }), 700);
    await sleep(700);
    const slider = await page.locator("input[type=range]").boundingBox();
    s.fx("slider", "main", { rect: slider });
    const y = slider.y + slider.height / 2;
    await glide(page, slider.x + slider.width - 6, y, 500);
    await page.mouse.down();
    await glide(page, slider.x + slider.width * 0.18, y, 2300);
    await sleep(300);
    await glide(page, slider.x + slider.width * 0.55, y, 900);
    await page.mouse.up();
    await sleep(600);
    const restore = page.getByRole("button", { name: "Restore this version" });
    s.fx("restore", "main", { rect: await box(restore) });
    await press(page, restore, 600);
    await sleep(500);
    s.fx("restored", "main", { rect: await rectOf(page, undefined) });
    await sleep(900);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Scene "phone": the same app on a phone. */
  async phone() {
    const browser = await launch([], 2.5);
    const page = await person(browser, { name: "Aditi", phone: true, dsf: 2.5 });
    await page.goto(board("phone"));
    await synced(page);
    await note(page, 125, 230, "Tech fest: AI for good", true);
    await note(page, 268, 370, "Hackathon in March", true);
    await page.keyboard.press("Escape");
    await click(page, 200, 700, 100);
    await sleep(1500);
    const s = new Session("phone");
    await s.cam("main", page);
    s.mark("start");
    await sleep(400);
    await press(page, tool(page, "Sticky note"), 650);
    await click(page, 135, 520, 550);
    const box = page.locator("textarea.z-20");
    await box.waitFor();
    await type(page, "Book the venue", 18);
    await page.keyboard.press("Enter");
    await sleep(500);
    await press(page, page.locator("button:visible", { hasText: /^\s*AI\s*$/ }).last(), 650);
    await sleep(1800);
    s.mark("end");
    await s.stop();
    await browser.close();
  },

  /** Intro, outro (demo/titles.html) and the "main feature" cards (demo/card.html), rendered frame by frame. */
  async titles() {
    const browser = await launch();
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.2 });
    const save = (name, { start, end }) => {
      fs.writeFileSync(path.join(OUT, "rec", name, "session.json"), JSON.stringify({ marks: { start, end }, speeds: [], cams: ["main"] }, null, 1));
    };
    const titles = fs.readFileSync(path.join(import.meta.dirname, "titles.html"), "utf8");
    for (const which of ["intro", "outro"]) {
      const page = await ctx.newPage(); // a fresh page each: setContent keeps the old window's script
      await page.setContent(titles.replace("__WHICH__", which), { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => globalThis.play());
      save(which, await renderFrames(page, path.join(OUT, "rec", which, "main"), which === "intro" ? 7.6 : 8.2));
      await page.close();
    }
    const card = fs.readFileSync(path.join(import.meta.dirname, "card.html"), "utf8");
    const { cards } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "script.json"), "utf8"));
    for (const [i, c] of cards.entries()) {
      const page = await ctx.newPage();
      await page.setContent(card, { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate((d) => globalThis.setup(d), { index: i + 1, total: cards.length, title: c.title, line: c.line });
      save(`card-${c.id}`, await renderFrames(page, path.join(OUT, "rec", `card-${c.id}`, "main"), CARD, { alpha: true }));
      await page.close();
    }
    // Kinetic type, timed to the narrator's words, and the recap montage's labels.
    const kinetic = fs.readFileSync(path.join(import.meta.dirname, "kinetic.html"), "utf8");
    const script = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "script.json"), "utf8"));
    const bare = (w) => w.toLowerCase().replace(/[^a-z0-9']/g, "");
    const jobs = script.kinetic.map((k) => {
      const { words } = JSON.parse(fs.readFileSync(path.join(OUT, "voice", `${k.scene}.json`), "utf8"));
      let from = 0;
      const hits = k.lines.map((ln) => {
        const i = words.findIndex((w, j) => j >= from && bare(w.text) === ln.at);
        if (i < 0) throw new Error(`"${ln.at}" is not in the ${k.scene} narration`);
        from = i + 1;
        return words[i].start;
      });
      const PRE = 0.12;
      const lines = k.lines.map((ln, i) => ({ text: ln.text, t: hits[i] - hits[0] + PRE }));
      const total = lines.at(-1).t + lines.at(-1).text.split(" ").length * 0.095 + 1.25;
      return { name: `kin-${k.scene}`, setup: { lines, style: k.style, total }, total, offset: hits[0] - PRE };
    });
    script.montage.forEach((label, i) => jobs.push({ name: `label-${i + 1}`, setup: { lines: [{ text: label, t: 0.02 }], style: "label", total: 0.5 }, total: 0.5, offset: 0 }));
    for (const job of jobs) {
      const page = await ctx.newPage();
      await page.setContent(kinetic, { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate((d) => globalThis.setup(d), job.setup);
      const span = await renderFrames(page, path.join(OUT, "rec", job.name, "main"), job.total, { alpha: true });
      fs.writeFileSync(path.join(OUT, "rec", job.name, "session.json"), JSON.stringify({ marks: span, speeds: [], cams: ["main"], offset: job.offset, style: job.setup.style }, null, 1));
      await page.close();
    }
    await browser.close();
  },
};

for (const name of process.argv.slice(2)) {
  const t = Date.now();
  await sessions[name]();
  console.log(`${name}: recorded in ${((Date.now() - t) / 1000).toFixed(1)}s → ${path.join(OUT, "rec", name)}`);
}
